//! Drives the built `xcode-host` binary the way the server does.
#![cfg(unix)]

use std::process::Stdio;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::process::{Child, Command};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const BINARY: &str = env!("CARGO_BIN_EXE_xcode-host");
const TOKEN: &str = "test-token";

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

struct Client {
    socket: WebSocketStream<Box<dyn Stream>>,
}

enum Received {
    Event(Value),
    Output {
        session: u32,
        offset: u64,
        data: Vec<u8>,
    },
}

async fn upgrade(
    stream: Box<dyn Stream>,
    token: &str,
    origin: Option<&str>,
) -> Result<Client, tokio_tungstenite::tungstenite::Error> {
    let mut request = "ws://xcode-host/".into_client_request().unwrap();
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    if let Some(origin) = origin {
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
    }
    let (socket, _) = tokio_tungstenite::client_async(request, stream).await?;
    Ok(Client { socket })
}

impl Client {
    async fn send(&mut self, message: Value) {
        self.socket
            .send(Message::text(message.to_string()))
            .await
            .unwrap();
    }

    async fn input(&mut self, session: u32, data: &[u8]) {
        let mut frame = vec![1u8];
        frame.extend_from_slice(&session.to_be_bytes());
        frame.extend_from_slice(&0u64.to_be_bytes());
        frame.extend_from_slice(data);
        self.socket.send(Message::binary(frame)).await.unwrap();
    }

    async fn next(&mut self) -> Option<Received> {
        loop {
            let message = tokio::time::timeout(Duration::from_secs(10), self.socket.next())
                .await
                .ok()??
                .ok()?;
            return Some(match message {
                Message::Text(text) => Received::Event(serde_json::from_str(&text).unwrap()),
                Message::Binary(bytes) => Received::Output {
                    session: u32::from_be_bytes(bytes[1..5].try_into().unwrap()),
                    offset: u64::from_be_bytes(bytes[5..13].try_into().unwrap()),
                    data: bytes[13..].to_vec(),
                },
                _ => continue,
            });
        }
    }

    async fn event(&mut self, kind: &str) -> Value {
        loop {
            match self.next().await {
                Some(Received::Event(event)) if event["type"] == kind => return event,
                Some(_) => continue,
                None => panic!("connection ended before a {kind} event"),
            }
        }
    }

    async fn hello(&mut self, home: &str) -> Value {
        self.send(json!({"type": "hello", "protocolVersions": [1], "homeKey": home}))
            .await;
        self.event("welcome").await
    }

    async fn spawn(&mut self, request: &str, args: &[&str]) -> u32 {
        self.send(json!({
            "type": "spawn",
            "requestId": request,
            "shell": "/bin/sh",
            "args": args,
            "cwd": "/",
            "cols": 80,
            "rows": 24,
            "env": {"PATH": "/usr/bin:/bin"},
        }))
        .await;
        let spawned = self.event("spawned").await;
        assert_eq!(spawned["requestId"], request);
        spawned["sessionId"].as_u64().unwrap() as u32
    }

    /// Output until `marker`, acking as it arrives; returns the text and the last offset.
    async fn output_until(&mut self, session: u32, marker: &str) -> (String, u64) {
        let mut text = Vec::new();
        let mut end = 0;
        while !String::from_utf8_lossy(&text).contains(marker) {
            match self.next().await {
                Some(Received::Output {
                    session: from,
                    offset,
                    data,
                }) if from == session => {
                    end = offset + data.len() as u64;
                    text.extend_from_slice(&data);
                    self.send(json!({"type": "ack", "sessionId": session, "offset": end}))
                        .await;
                }
                Some(_) => {}
                None => panic!("no {marker} in output: {}", String::from_utf8_lossy(&text)),
            }
        }
        (String::from_utf8_lossy(&text).into_owned(), end)
    }
}

fn child_host() -> Child {
    Command::new(BINARY)
        .env("XCODEAPP_HOST_TOKEN", TOKEN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

fn stdio(child: &mut Child) -> Box<dyn Stream> {
    Box::new(tokio::io::join(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
    ))
}

#[tokio::test]
async fn child_mode_runs_a_shell_and_reports_its_exit_after_its_output() {
    let mut host = child_host();
    let mut client = upgrade(stdio(&mut host), TOKEN, None).await.unwrap();
    let welcome = client.hello("home-a").await;
    assert_eq!(welcome["protocolVersion"], 1);
    assert_eq!(
        client.event("hello").await["sidecarPid"],
        welcome["helperPid"]
    );

    let session = client.spawn("s1", &["-c", "printf done; exit 3"]).await;
    let (text, _) = client.output_until(session, "done").await;
    assert!(text.contains("done"));
    let exit = client.event("exit").await;
    assert_eq!(exit["exitCode"], 3);
    assert_eq!(exit["signal"], Value::Null);
}

#[tokio::test]
async fn child_mode_ends_its_shells_when_the_server_goes() {
    let mut host = child_host();
    let mut client = upgrade(stdio(&mut host), TOKEN, None).await.unwrap();
    client.hello("home-a").await;
    let session = client.spawn("s1", &[]).await;
    client.input(session, b"echo $$; echo ready\n").await;
    client.output_until(session, "ready").await;
    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(5), host.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
}

#[tokio::test]
async fn refuses_a_wrong_token_and_any_origin() {
    let mut host = child_host();
    assert!(upgrade(stdio(&mut host), "wrong", None).await.is_err());
    let mut host = child_host();
    assert!(
        upgrade(stdio(&mut host), TOKEN, Some("http://localhost"))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn refuses_protocols_it_does_not_speak() {
    let mut host = child_host();
    let mut client = upgrade(stdio(&mut host), TOKEN, None).await.unwrap();
    client
        .send(json!({"type": "hello", "protocolVersions": [99], "homeKey": "a"}))
        .await;
    let failed = client.event("requestFailed").await;
    assert_eq!(failed["code"], "protocol-mismatch");
}

#[tokio::test]
async fn holds_back_output_nobody_acknowledges() {
    let mut host = child_host();
    let mut client = upgrade(stdio(&mut host), TOKEN, None).await.unwrap();
    client.hello("home-a").await;
    let session = client
        .spawn("s1", &["-c", "head -c 20000000 /dev/zero | tr '\\0' x"])
        .await;
    let mut received = 0u64;
    while let Ok(Some(Received::Output {
        session: from,
        data,
        ..
    })) = tokio::time::timeout(Duration::from_millis(500), client.next()).await
    {
        if from == session {
            received += data.len() as u64;
        }
    }
    // One credit window plus at most one read in flight.
    assert!(received >= 1024 * 1024, "received {received}");
    assert!(received <= 1024 * 1024 + 64 * 1024, "received {received}");
}

#[tokio::test]
async fn external_mode_keeps_shells_across_reconnects_and_separates_homes() {
    use std::os::unix::fs::PermissionsExt;
    let folder = std::env::temp_dir().join(format!("xcode-host-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&folder);
    std::fs::create_dir(&folder).unwrap();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    let socket = folder.join("host.sock");
    let mut host = Command::new(BINARY)
        .args([
            "serve",
            "--listen",
            &format!("ws+unix://{}", socket.display()),
        ])
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut ready = String::new();
    tokio::io::AsyncBufReadExt::read_line(
        &mut tokio::io::BufReader::new(host.stdout.take().unwrap()),
        &mut ready,
    )
    .await
    .unwrap();
    assert!(ready.starts_with("listening ws+unix://"), "{ready}");
    let token_file = folder.join("host.sock.token");
    let mode = std::fs::metadata(&socket).unwrap().permissions().mode();
    assert_eq!(mode & 0o077, 0, "socket mode {mode:o}");
    let token = std::fs::read_to_string(&token_file).unwrap();
    let connect = || async {
        let stream = tokio::net::UnixStream::connect(&socket).await.unwrap();
        upgrade(Box::new(stream), &token, None).await.unwrap()
    };

    let mut first = connect().await;
    let instance = first.hello("home-a").await["instanceId"].clone();
    let session = first.spawn("s1", &[]).await;
    // Split markers: the shell echoes what is typed, only the output joins them.
    first.input(session, b"echo O\"\"NE\n").await;
    let (_, delivered) = first.output_until(session, "ONE").await;
    drop(first);

    // Output while no server is connected stays in the helper.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut second = connect().await;
    assert_eq!(second.hello("home-a").await["instanceId"], instance);
    second
        .send(json!({"type": "attach", "requestId": "a1", "sessionId": session, "fromOffset": delivered}))
        .await;
    let attached = second.event("attached").await;
    assert_eq!(attached["offset"].as_u64().unwrap() >= delivered, true);
    second.input(session, b"echo T\"\"WO\n").await;
    let (text, _) = second.output_until(session, "TWO").await;
    assert!(!text.contains("ONE"), "repeated output: {text}");

    let mut other = connect().await;
    other.hello("home-b").await;
    other
        .send(json!({"type": "attach", "requestId": "a2", "sessionId": session, "fromOffset": 0}))
        .await;
    assert_eq!(
        other.event("requestFailed").await["code"],
        "unknown-session"
    );
    other.send(json!({"type": "list", "requestId": "l1"})).await;
    assert_eq!(other.event("sessions").await["sessions"], json!([]));

    // SAFETY: kill has no memory effects.
    unsafe { libc::kill(host.id().unwrap() as i32, libc::SIGTERM) };
    host.wait().await.unwrap();
    assert!(!socket.exists() && !token_file.exists());
    std::fs::remove_dir_all(&folder).unwrap();
}
