//! Terminal sessions: one PTY each, its recent output, and the connection it streams to.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use tokio::sync::mpsc::UnboundedSender;

use crate::protocol::{self, Event, Signal};

/// Output kept per session so a reconnecting server can resume from its last byte.
pub const RING_BYTES: usize = 4 * 1024 * 1024;
/// Output sent but not acknowledged before the helper stops reading the PTY.
pub const CREDIT_BYTES: u64 = 1024 * 1024;
const READ_CHUNK: usize = 64 * 1024;
/// How long an exit waits for the PTY to deliver output still in flight.
const EXIT_FLUSH: Duration = Duration::from_millis(100);

pub enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
    Close,
}

pub type Outbox = UnboundedSender<Outgoing>;

pub fn send_event(outbox: &Outbox, event: &Event) -> bool {
    outbox.send(Outgoing::Text(event.to_json())).is_ok()
}

struct Ring {
    bytes: VecDeque<u8>,
    start: u64,
}

impl Ring {
    fn end(&self) -> u64 {
        self.start + self.bytes.len() as u64
    }

    fn push(&mut self, data: &[u8]) {
        self.bytes.extend(data);
        let excess = self.bytes.len().saturating_sub(RING_BYTES);
        if excess > 0 {
            self.bytes.drain(..excess);
            self.start += excess as u64;
        }
    }

    fn from(&self, offset: u64) -> Vec<u8> {
        let skip = offset
            .saturating_sub(self.start)
            .min(self.bytes.len() as u64) as usize;
        self.bytes.range(skip..).copied().collect()
    }
}

struct Attachment {
    connection: u64,
    outbox: Outbox,
    acked: u64,
}

struct State {
    ring: Ring,
    attached: Option<Attachment>,
    exit: Option<(i32, Option<i32>)>,
    eof: bool,
    exit_sent: bool,
}

/// What the session needs from its platform's PTY after spawning.
pub trait PtyControl: Send + Sync {
    fn resize(&self, cols: u16, rows: u16) -> std::io::Result<()>;
    fn signal(&self, signal: Signal) -> std::io::Result<()>;
    fn foreground_pgid(&self) -> Option<u32>;
    /// Called once the shell exited and its output had time to arrive; Windows closes ConPTY here.
    fn exited(&self) {}
}

pub struct Session {
    pub id: u32,
    pub home_key: String,
    pub pid: u32,
    state: Mutex<State>,
    changed: Condvar,
    input: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    pub control: Box<dyn PtyControl>,
    #[cfg(target_os = "linux")]
    pub leader: Option<crate::owned::Identity>,
}

pub struct Started {
    pub pid: u32,
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    pub control: Box<dyn PtyControl>,
    /// Blocks until the shell exits.
    pub wait: Box<dyn FnOnce() -> (i32, Option<i32>) + Send>,
}

impl Session {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn offset(&self) -> u64 {
        self.lock().ring.end()
    }

    pub fn exited(&self) -> bool {
        self.lock().exit_sent
    }

    pub fn write(&self, data: Vec<u8>) -> bool {
        let input = self
            .input
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        input
            .as_ref()
            .is_some_and(|sender| sender.send(data).is_ok())
    }

    /// Streams output from `from_offset` to `outbox`, replacing any earlier attachment.
    pub fn attach(&self, connection: u64, outbox: &Outbox, request_id: String, from_offset: u64) {
        let mut state = self.lock();
        let end = state.ring.end();
        let from = from_offset.min(end);
        send_event(
            outbox,
            &Event::Attached {
                request_id,
                session_id: self.id,
                pid: self.pid,
                offset: end,
            },
        );
        if from < state.ring.start {
            send_event(
                outbox,
                &Event::Truncated {
                    session_id: self.id,
                    lost_bytes: state.ring.start - from,
                },
            );
        }
        let replay_from = from.max(state.ring.start);
        let replay = state.ring.from(replay_from);
        for (index, chunk) in replay.chunks(READ_CHUNK).enumerate() {
            let offset = replay_from + (index * READ_CHUNK) as u64;
            let _ = outbox.send(Outgoing::Binary(protocol::encode_frame(
                protocol::FRAME_OUTPUT,
                self.id,
                offset,
                chunk,
            )));
        }
        if state.exit_sent {
            if let Some((exit_code, signal)) = state.exit {
                send_event(
                    outbox,
                    &Event::Exit {
                        session_id: self.id,
                        exit_code,
                        signal,
                    },
                );
            }
        }
        state.attached = Some(Attachment {
            connection,
            outbox: outbox.clone(),
            acked: replay_from,
        });
        self.changed.notify_all();
    }

    pub fn detach(&self, connection: u64) {
        let mut state = self.lock();
        if state
            .attached
            .as_ref()
            .is_some_and(|attachment| attachment.connection == connection)
        {
            state.attached = None;
            self.changed.notify_all();
        }
    }

    pub fn ack(&self, connection: u64, offset: u64) {
        let mut state = self.lock();
        if let Some(attachment) = state
            .attached
            .as_mut()
            .filter(|attachment| attachment.connection == connection)
        {
            attachment.acked = attachment.acked.max(offset);
            self.changed.notify_all();
        }
    }

    fn read_output(self: &Arc<Self>, mut reader: Box<dyn Read + Send>) {
        let mut buffer = vec![0u8; READ_CHUNK];
        loop {
            let read = match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            let data = &buffer[..read];
            let mut state = self.lock();
            let offset = state.ring.end();
            state.ring.push(data);
            if let Some(attachment) = state.attached.as_ref() {
                let _ = attachment
                    .outbox
                    .send(Outgoing::Binary(protocol::encode_frame(
                        protocol::FRAME_OUTPUT,
                        self.id,
                        offset,
                        data,
                    )));
            }
            // Detached output keeps flowing into the ring, so a shell never blocks on a gone server.
            let end = state.ring.end();
            while state
                .attached
                .as_ref()
                .is_some_and(|attachment| end.saturating_sub(attachment.acked) >= CREDIT_BYTES)
            {
                state = self
                    .changed
                    .wait(state)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        }
        let mut state = self.lock();
        state.eof = true;
        self.changed.notify_all();
    }

    fn finish(self: &Arc<Self>, exit: (i32, Option<i32>)) {
        let mut state = self.lock();
        state.exit = Some(exit);
        let deadline = Instant::now() + EXIT_FLUSH;
        while !state.eof {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            state = self
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        drop(state);
        self.control.exited();
        *self
            .input
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        let mut state = self.lock();
        state.exit_sent = true;
        if let Some(attachment) = state.attached.as_ref() {
            send_event(
                &attachment.outbox,
                &Event::Exit {
                    session_id: self.id,
                    exit_code: exit.0,
                    signal: exit.1,
                },
            );
        }
    }
}

pub struct Registry {
    pub instance_id: String,
    next_session: AtomicU32,
    next_connection: AtomicU64,
    sessions: Mutex<HashMap<u32, Arc<Session>>>,
    connections: Mutex<HashMap<String, (u64, Outbox)>>,
}

impl Registry {
    pub fn new(instance_id: String) -> Self {
        Self {
            instance_id,
            next_session: AtomicU32::new(1),
            next_connection: AtomicU64::new(1),
            sessions: Mutex::new(HashMap::new()),
            connections: Mutex::new(HashMap::new()),
        }
    }

    fn sessions(&self) -> MutexGuard<'_, HashMap<u32, Arc<Session>>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Makes `outbox` the one connection for `home_key`; an earlier one is closed.
    pub fn connect(&self, home_key: &str, outbox: &Outbox) -> u64 {
        let id = self.next_connection.fetch_add(1, Ordering::Relaxed);
        let mut connections = self
            .connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, previous)) = connections.insert(home_key.to_owned(), (id, outbox.clone())) {
            let _ = previous.send(Outgoing::Close);
        }
        id
    }

    pub fn disconnect(&self, home_key: &str, connection: u64) {
        let mut connections = self
            .connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if connections
            .get(home_key)
            .is_some_and(|(current, _)| *current == connection)
        {
            connections.remove(home_key);
        }
        drop(connections);
        for session in self.sessions().values() {
            session.detach(connection);
        }
    }

    pub fn get(&self, home_key: &str, session_id: u32) -> Option<Arc<Session>> {
        self.sessions()
            .get(&session_id)
            .filter(|session| session.home_key == home_key)
            .cloned()
    }

    pub fn for_home(&self, home_key: &str) -> Vec<Arc<Session>> {
        let mut sessions = self
            .sessions()
            .values()
            .filter(|session| session.home_key == home_key)
            .cloned()
            .collect::<Vec<_>>();
        sessions.sort_by_key(|session| session.id);
        sessions
    }

    pub fn all(&self) -> Vec<Arc<Session>> {
        self.sessions().values().cloned().collect()
    }

    pub fn release(&self, home_key: &str, session_id: u32) -> bool {
        let mut sessions = self.sessions();
        if sessions
            .get(&session_id)
            .is_some_and(|session| session.home_key == home_key && session.exited())
        {
            sessions.remove(&session_id);
            return true;
        }
        false
    }

    /// Registers a spawned PTY, attached to `outbox`, after `announce` has been sent there.
    pub fn start(
        &self,
        home_key: &str,
        connection: u64,
        outbox: &Outbox,
        started: Started,
        announce: impl FnOnce(u32),
    ) -> Arc<Session> {
        let id = self.next_session.fetch_add(1, Ordering::Relaxed);
        let (input, inputs) = mpsc::channel::<Vec<u8>>();
        let session = Arc::new(Session {
            id,
            home_key: home_key.to_owned(),
            pid: started.pid,
            state: Mutex::new(State {
                ring: Ring {
                    bytes: VecDeque::new(),
                    start: 0,
                },
                attached: Some(Attachment {
                    connection,
                    outbox: outbox.clone(),
                    acked: 0,
                }),
                exit: None,
                eof: false,
                exit_sent: false,
            }),
            changed: Condvar::new(),
            input: Mutex::new(Some(input)),
            control: started.control,
            #[cfg(target_os = "linux")]
            leader: crate::owned::capture(started.pid),
        });
        self.sessions().insert(id, session.clone());
        announce(id);

        let mut writer = started.writer;
        thread::spawn(move || {
            for data in inputs {
                if writer
                    .write_all(&data)
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });
        let reading = session.clone();
        let reader = started.reader;
        thread::spawn(move || reading.read_output(reader));
        let finishing = session.clone();
        let wait = started.wait;
        thread::spawn(move || {
            let exit = wait();
            finishing.finish(exit);
        });
        session
    }

    /// Ends every session: a hangup first, then a kill for whatever is left after a second.
    pub fn end_all(&self) {
        let sessions = self.all();
        for session in &sessions {
            let _ = session.control.signal(Signal::Hup);
        }
        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline && sessions.iter().any(|session| !session.exited()) {
            thread::sleep(Duration::from_millis(20));
        }
        for session in sessions.iter().filter(|session| !session.exited()) {
            let _ = session.control.signal(Signal::Kill);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_keeps_the_newest_bytes_by_absolute_offset() {
        let mut ring = Ring {
            bytes: VecDeque::new(),
            start: 0,
        };
        ring.push(&vec![1u8; RING_BYTES]);
        ring.push(&[2, 3]);
        assert_eq!(ring.start, 2);
        assert_eq!(ring.end(), RING_BYTES as u64 + 2);
        assert_eq!(ring.from(ring.end() - 2), vec![2, 3]);
        assert_eq!(ring.from(0).len(), RING_BYTES);
    }
}
