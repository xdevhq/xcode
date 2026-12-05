//! One server connection: the WebSocket handshake, then requests, input and the monitor.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{
    ErrorResponse, Request as HttpRequest, Response,
};
use tokio_tungstenite::tungstenite::http::StatusCode;

use crate::monitor;
use crate::protocol::{self, Event, FailureCode, Incoming, Request};
use crate::pty;
use crate::session::{Outbox, Outgoing, Registry, send_event};

fn reject(status: StatusCode) -> ErrorResponse {
    let mut response = ErrorResponse::new(None);
    *response.status_mut() = status;
    response
}

/// Browsers always send `Origin`; the helper serves only the X Code server, never a page.
pub fn check_upgrade(request: &HttpRequest, token: &str) -> Result<(), StatusCode> {
    if request.headers().contains_key("origin") {
        return Err(StatusCode::FORBIDDEN);
    }
    let expected = format!("Bearer {token}");
    let presented = request
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !constant_time_eq(presented.as_bytes(), expected.as_bytes()) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(())
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}

fn failed(
    outbox: &Outbox,
    request_id: Option<String>,
    code: FailureCode,
    message: impl Into<String>,
) {
    send_event(
        outbox,
        &Event::RequestFailed {
            request_id,
            code,
            message: message.into(),
        },
    );
}

pub async fn serve<S>(stream: S, registry: Arc<Registry>, token: &str)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let accepted =
        tokio_tungstenite::accept_hdr_async(stream, |request: &HttpRequest, response: Response| {
            match check_upgrade(request, token) {
                Ok(()) => Ok(response),
                Err(status) => Err(reject(status)),
            }
        })
        .await;
    let Ok(socket) = accepted else { return };
    let (mut sink, mut incoming) = socket.split();
    let (outbox, mut outgoing) = unbounded_channel::<Outgoing>();

    let writer = tokio::spawn(async move {
        let mut held = None;
        let mut last_output = None;
        loop {
            let message = match held.take() {
                Some(message) => message,
                None => match outgoing.recv().await {
                    Some(message) => message,
                    None => break,
                },
            };
            let message =
                coalesce_output(message, &mut outgoing, &mut held, &mut last_output).await;
            let sent = match message {
                Outgoing::Text(text) => sink.send(Message::text(text)).await,
                Outgoing::Binary(bytes) => sink.send(Message::binary(bytes)).await,
                Outgoing::Close => {
                    let _ = sink.close().await;
                    break;
                }
            };
            if sent.is_err() {
                break;
            }
        }
    });

    let home_key = loop {
        match incoming.next().await {
            Some(Ok(Message::Text(text))) => match protocol::decode_incoming(&text) {
                Ok(Incoming::Request(Request::Hello {
                    protocol_versions,
                    home_key,
                })) => {
                    let Some(version) = protocol::PROTOCOL_VERSIONS
                        .iter()
                        .rev()
                        .find(|version| protocol_versions.contains(version))
                    else {
                        failed(
                            &outbox,
                            None,
                            FailureCode::ProtocolMismatch,
                            format!(
                                "xcode-host speaks protocol {:?}; the server offered {protocol_versions:?}",
                                protocol::PROTOCOL_VERSIONS
                            ),
                        );
                        let _ = outbox.send(Outgoing::Close);
                        let _ = writer.await;
                        return;
                    };
                    send_event(
                        &outbox,
                        &Event::Welcome {
                            protocol_version: *version,
                            instance_id: registry.instance_id.clone(),
                            helper_version: env!("CARGO_PKG_VERSION").into(),
                            helper_pid: std::process::id(),
                            platform: std::env::consts::OS.into(),
                            arch: std::env::consts::ARCH.into(),
                        },
                    );
                    break home_key;
                }
                _ => {
                    failed(
                        &outbox,
                        None,
                        FailureCode::InvalidRequest,
                        "hello must come first",
                    );
                    let _ = outbox.send(Outgoing::Close);
                    let _ = writer.await;
                    return;
                }
            },
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            _ => {
                let _ = outbox.send(Outgoing::Close);
                let _ = writer.await;
                return;
            }
        }
    };

    let connection = registry.connect(&home_key, &outbox);
    let (monitor_commands, monitor_inbox) = mpsc::channel::<monitor::Command>();
    {
        let outbox = outbox.clone();
        let registry = registry.clone();
        let home_key = home_key.clone();
        thread::spawn(move || {
            let emit = |json: String| outbox.send(Outgoing::Text(json)).is_ok();
            let roots = || {
                registry
                    .for_home(&home_key)
                    .iter()
                    .filter(|session| !session.exited())
                    .map(|session| session.pid)
                    .collect()
            };
            monitor::run(monitor_inbox, &emit, &roots);
        });
    }
    let cancelled = Arc::new(Mutex::new(HashSet::<String>::new()));
    let context = Context {
        registry: registry.clone(),
        home_key: home_key.clone(),
        connection,
        outbox: outbox.clone(),
        cancelled,
    };

    while let Some(message) = incoming.next().await {
        match message {
            Ok(Message::Text(text)) => match protocol::decode_incoming(&text) {
                Ok(Incoming::Monitor(command)) => {
                    let _ = monitor_commands.send(command);
                }
                Ok(Incoming::Request(request)) => context.handle(request),
                Err(message) => failed(&outbox, None, FailureCode::InvalidRequest, message),
            },
            Ok(Message::Binary(bytes)) => match protocol::decode_frame(&bytes) {
                Some(frame) if frame.kind == protocol::FRAME_INPUT => {
                    let written = registry
                        .get(&home_key, frame.session_id)
                        .is_some_and(|session| session.write(frame.data.to_vec()));
                    if !written {
                        failed(
                            &outbox,
                            None,
                            FailureCode::UnknownSession,
                            format!("session {} is not running", frame.session_id),
                        );
                    }
                }
                _ => failed(
                    &outbox,
                    None,
                    FailureCode::InvalidRequest,
                    "unknown binary frame",
                ),
            },
            Ok(Message::Close(_)) | Err(_) => break,
            Ok(_) => {}
        }
    }
    drop(monitor_commands);
    registry.disconnect(&home_key, connection);
    let _ = outbox.send(Outgoing::Close);
    let _ = writer.await;
}

struct Context {
    registry: Arc<Registry>,
    home_key: String,
    connection: u64,
    outbox: Outbox,
    cancelled: Arc<Mutex<HashSet<String>>>,
}

impl Context {
    fn session(
        &self,
        request_id: Option<&str>,
        session_id: u32,
    ) -> Option<Arc<crate::session::Session>> {
        let session = self.registry.get(&self.home_key, session_id);
        if session.is_none() {
            failed(
                &self.outbox,
                request_id.map(str::to_owned),
                FailureCode::UnknownSession,
                format!("no session {session_id}"),
            );
        }
        session
    }

    fn handle(&self, request: Request) {
        match request {
            Request::Hello { .. } => failed(
                &self.outbox,
                None,
                FailureCode::InvalidRequest,
                "hello was already sent",
            ),
            Request::Spawn {
                request_id,
                shell,
                args,
                cwd,
                cols,
                rows,
                env,
            } => {
                let registry = self.registry.clone();
                let home_key = self.home_key.clone();
                let connection = self.connection;
                let outbox = self.outbox.clone();
                let cancelled = self.cancelled.clone();
                // Forking can take milliseconds; input and other requests keep flowing meanwhile.
                thread::spawn(move || {
                    let started = pty::spawn(pty::SpawnOptions {
                        shell: &shell,
                        args: &args,
                        cwd: &cwd,
                        cols,
                        rows,
                        env: &env,
                    });
                    let was_cancelled = cancelled
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .remove(&request_id);
                    match started {
                        Err(error) => failed(
                            &outbox,
                            Some(request_id),
                            FailureCode::SpawnFailed,
                            error.to_string(),
                        ),
                        Ok(started) if was_cancelled => {
                            let _ = started.control.signal(protocol::Signal::Kill);
                            failed(
                                &outbox,
                                Some(request_id),
                                FailureCode::SpawnCancelled,
                                "the spawn was cancelled",
                            );
                        }
                        Ok(started) => {
                            let pid = started.pid;
                            registry.start(&home_key, connection, &outbox, started, |session_id| {
                                send_event(
                                    &outbox,
                                    &Event::Spawned {
                                        request_id,
                                        session_id,
                                        pid,
                                    },
                                );
                            });
                        }
                    }
                });
            }
            Request::CancelSpawn { request_id } => {
                self.cancelled
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .insert(request_id);
            }
            Request::Resize {
                session_id,
                cols,
                rows,
            } => {
                if let Some(session) = self.session(None, session_id) {
                    let _ = session.control.resize(cols, rows);
                }
            }
            Request::Signal { session_id, signal } => {
                if let Some(session) = self.session(None, session_id) {
                    let _ = session.control.signal(signal);
                }
            }
            Request::SignalOwned {
                request_id,
                session_id,
                signal,
            } => {
                if let Some(session) = self.session(Some(&request_id), session_id) {
                    let outbox = self.outbox.clone();
                    thread::spawn(move || {
                        let error = owned_signal(&session, signal).err();
                        send_event(&outbox, &Event::OwnedResult { request_id, error });
                    });
                }
            }
            Request::AwaitOwnedExit {
                request_id,
                session_id,
            } => {
                if let Some(session) = self.session(Some(&request_id), session_id) {
                    let outbox = self.outbox.clone();
                    thread::spawn(move || {
                        let error = owned_await(&session).err();
                        send_event(&outbox, &Event::OwnedResult { request_id, error });
                    });
                }
            }
            Request::Attach {
                request_id,
                session_id,
                from_offset,
            } => {
                if let Some(session) = self.session(Some(&request_id), session_id) {
                    session.attach(self.connection, &self.outbox, request_id, from_offset);
                }
            }
            Request::Ack { session_id, offset } => {
                if let Some(session) = self.registry.get(&self.home_key, session_id) {
                    session.ack(self.connection, offset);
                }
            }
            Request::Release { session_id } => {
                self.registry.release(&self.home_key, session_id);
            }
            Request::List { request_id } => {
                let sessions = self
                    .registry
                    .for_home(&self.home_key)
                    .iter()
                    .map(|session| protocol::SessionInfo {
                        session_id: session.id,
                        pid: session.pid,
                        offset: session.offset(),
                        exited: session.exited(),
                    })
                    .collect();
                send_event(
                    &self.outbox,
                    &Event::Sessions {
                        request_id,
                        sessions,
                    },
                );
            }
            Request::Inspect {
                request_id,
                session_id,
            } => {
                if let Some(session) = self.session(Some(&request_id), session_id) {
                    send_event(
                        &self.outbox,
                        &Event::Inspected {
                            request_id,
                            foreground_pgid: session.control.foreground_pgid(),
                        },
                    );
                }
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn owned_signal(
    session: &crate::session::Session,
    signal: protocol::Signal,
) -> Result<(), protocol::OwnedError> {
    let leader = session
        .leader
        .as_ref()
        .ok_or(protocol::OwnedError::Unsupported)?;
    crate::owned::Drain {
        proc_root: std::path::Path::new("/proc"),
        leader,
    }
    .signal(signal, &crate::owned::kill_group)
}

#[cfg(target_os = "linux")]
fn owned_await(session: &crate::session::Session) -> Result<(), protocol::OwnedError> {
    let leader = session
        .leader
        .as_ref()
        .ok_or(protocol::OwnedError::Unsupported)?;
    crate::owned::Drain {
        proc_root: std::path::Path::new("/proc"),
        leader,
    }
    .await_exit()
}

#[cfg(not(target_os = "linux"))]
fn owned_signal(
    _session: &crate::session::Session,
    _signal: protocol::Signal,
) -> Result<(), protocol::OwnedError> {
    Err(protocol::OwnedError::Unsupported)
}

#[cfg(not(target_os = "linux"))]
fn owned_await(_session: &crate::session::Session) -> Result<(), protocol::OwnedError> {
    Err(protocol::OwnedError::Unsupported)
}

/// Largest frame built by joining queued output; bounds the server's per-event work.
const COALESCE_BYTES: usize = 256 * 1024;
/// Output sent this recently means the session is streaming rather than echoing keystrokes.
const STREAMING_GAP: Duration = Duration::from_millis(2);
/// How long a streaming session's frame waits for more output to join it.
const STREAMING_BATCH: Duration = Duration::from_millis(1);

/// Joins output frames queued behind `first` for the same session into one frame.
/// A PTY read returns whatever the shell wrote so far, often a few hundred bytes, so a fast
/// writer would otherwise cost one frame per read. Only a session that is already streaming
/// waits for more; the first output after a pause, such as an echoed keystroke, goes out at once.
async fn coalesce_output(
    first: Outgoing,
    outgoing: &mut UnboundedReceiver<Outgoing>,
    held: &mut Option<Outgoing>,
    last_output: &mut Option<Instant>,
) -> Outgoing {
    let Outgoing::Binary(mut frame) = first else {
        return first;
    };
    let Some(head) =
        protocol::decode_frame(&frame).filter(|head| head.kind == protocol::FRAME_OUTPUT)
    else {
        return Outgoing::Binary(frame);
    };
    let session_id = head.session_id;
    let mut end = head.offset + head.data.len() as u64;
    let mut waited = !last_output.is_some_and(|sent| sent.elapsed() < STREAMING_GAP);
    while frame.len() < COALESCE_BYTES {
        let next = match outgoing.try_recv() {
            Ok(next) => next,
            Err(_) if !waited => {
                waited = true;
                tokio::time::sleep(STREAMING_BATCH).await;
                continue;
            }
            Err(_) => break,
        };
        let joinable = match &next {
            Outgoing::Binary(bytes) => protocol::decode_frame(bytes).is_some_and(|other| {
                other.kind == protocol::FRAME_OUTPUT
                    && other.session_id == session_id
                    && other.offset == end
            }),
            _ => false,
        };
        match next {
            Outgoing::Binary(bytes) if joinable => {
                let data = &bytes[protocol::FRAME_HEADER_BYTES..];
                end += data.len() as u64;
                frame.extend_from_slice(data);
            }
            other => {
                *held = Some(other);
                break;
            }
        }
    }
    *last_output = Some(Instant::now());
    Outgoing::Binary(frame)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(session: u32, offset: u64, data: &[u8]) -> Outgoing {
        Outgoing::Binary(protocol::encode_frame(
            protocol::FRAME_OUTPUT,
            session,
            offset,
            data,
        ))
    }

    fn decoded(message: Outgoing) -> (u32, u64, Vec<u8>) {
        let Outgoing::Binary(bytes) = message else {
            panic!("expected a binary frame")
        };
        let frame = protocol::decode_frame(&bytes).expect("frame");
        (frame.session_id, frame.offset, frame.data.to_vec())
    }

    #[tokio::test]
    async fn joins_contiguous_output_and_holds_the_rest() {
        let (outbox, mut outgoing) = unbounded_channel();
        outbox.send(output(1, 3, b"def")).unwrap();
        outbox.send(output(2, 0, b"other")).unwrap();
        let mut held = None;
        let mut last_output = None;
        let joined = coalesce_output(
            output(1, 0, b"abc"),
            &mut outgoing,
            &mut held,
            &mut last_output,
        )
        .await;
        assert_eq!(decoded(joined), (1, 0, b"abcdef".to_vec()));
        assert_eq!(
            decoded(held.take().expect("held")),
            (2, 0, b"other".to_vec())
        );
    }
}
