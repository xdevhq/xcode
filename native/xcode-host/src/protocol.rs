//! Messages between an X Code server and `xcode-host`. The schemas live in
//! `packages/contracts/src/xcodeHost.ts`; `tests/fixtures` holds messages encoded there.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const PROTOCOL_VERSIONS: &[u32] = &[1];

/// Binary frame: kind, session id (u32 BE), byte offset (u64 BE), then the bytes.
pub const FRAME_HEADER_BYTES: usize = 13;
pub const FRAME_INPUT: u8 = 1;
pub const FRAME_OUTPUT: u8 = 2;

pub struct Frame<'a> {
    pub kind: u8,
    pub session_id: u32,
    /// Output position; input frames send 0.
    #[allow(dead_code)]
    pub offset: u64,
    pub data: &'a [u8],
}

pub fn encode_frame(kind: u8, session_id: u32, offset: u64, data: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + data.len());
    frame.push(kind);
    frame.extend_from_slice(&session_id.to_be_bytes());
    frame.extend_from_slice(&offset.to_be_bytes());
    frame.extend_from_slice(data);
    frame
}

pub fn decode_frame(frame: &[u8]) -> Option<Frame<'_>> {
    let header = frame.get(..FRAME_HEADER_BYTES)?;
    Some(Frame {
        kind: header[0],
        session_id: u32::from_be_bytes(header[1..5].try_into().ok()?),
        offset: u64::from_be_bytes(header[5..13].try_into().ok()?),
        data: &frame[FRAME_HEADER_BYTES..],
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Signal {
    #[serde(rename = "SIGHUP")]
    Hup,
    #[serde(rename = "SIGINT")]
    Int,
    #[serde(rename = "SIGTERM")]
    Term,
    #[serde(rename = "SIGKILL")]
    Kill,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Request {
    Hello {
        protocol_versions: Vec<u32>,
        /// Separates the sessions of servers with different X Code homes.
        home_key: String,
    },
    Spawn {
        request_id: String,
        shell: String,
        args: Vec<String>,
        cwd: String,
        cols: u16,
        rows: u16,
        /// The child's whole environment; the helper's own is never inherited.
        env: BTreeMap<String, String>,
    },
    CancelSpawn {
        request_id: String,
    },
    Resize {
        session_id: u32,
        cols: u16,
        rows: u16,
    },
    Signal {
        session_id: u32,
        signal: Signal,
    },
    /// Every process in the session's terminal session, groups led last (Linux only).
    SignalOwned {
        request_id: String,
        session_id: u32,
        signal: Signal,
    },
    AwaitOwnedExit {
        request_id: String,
        session_id: u32,
    },
    Attach {
        request_id: String,
        session_id: u32,
        from_offset: u64,
    },
    Ack {
        session_id: u32,
        offset: u64,
    },
    /// Forgets an exited session.
    Release {
        session_id: u32,
    },
    List {
        request_id: String,
    },
    Inspect {
        request_id: String,
        session_id: u32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OwnedError {
    Unsupported,
    OwnershipChanged,
    InspectionFailed,
    SignalFailed,
    Deadline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FailureCode {
    SpawnFailed,
    SpawnCancelled,
    UnknownSession,
    InvalidRequest,
    ProtocolMismatch,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: u32,
    pub pid: u32,
    pub offset: u64,
    pub exited: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Welcome {
        protocol_version: u32,
        /// New each time the helper starts; a server resumes only sessions of the same instance.
        instance_id: String,
        helper_version: String,
        helper_pid: u32,
        platform: String,
        arch: String,
    },
    Spawned {
        request_id: String,
        session_id: u32,
        pid: u32,
    },
    /// Output from `fromOffset` (or the oldest retained byte) follows as binary frames.
    Attached {
        request_id: String,
        session_id: u32,
        pid: u32,
        offset: u64,
    },
    Truncated {
        session_id: u32,
        lost_bytes: u64,
    },
    /// Sent after the session's last output frame.
    Exit {
        session_id: u32,
        exit_code: i32,
        signal: Option<i32>,
    },
    Sessions {
        request_id: String,
        sessions: Vec<SessionInfo>,
    },
    Inspected {
        request_id: String,
        foreground_pgid: Option<u32>,
    },
    OwnedResult {
        request_id: String,
        error: Option<OwnedError>,
    },
    RequestFailed {
        request_id: Option<String>,
        code: FailureCode,
        message: String,
    },
}

impl Event {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("protocol events serialize")
    }
}

pub const MONITOR_COMMANDS: &[&str] = &[
    "configure",
    "setExternalProcesses",
    "setSampleInterval",
    "setStreaming",
    "sampleNow",
    "processTable",
    "readHistory",
    "memoryPressure",
    "shutdown",
];

pub enum Incoming {
    Request(Request),
    Monitor(crate::monitor::Command),
}

pub fn decode_incoming(text: &str) -> Result<Incoming, String> {
    #[derive(Deserialize)]
    struct Tag<'a> {
        #[serde(borrow, rename = "type")]
        kind: std::borrow::Cow<'a, str>,
    }
    let tag: Tag =
        serde_json::from_str(text).map_err(|error| format!("invalid message: {error}"))?;
    if MONITOR_COMMANDS.contains(&tag.kind.as_ref()) {
        return crate::monitor::decode_command(text).map(Incoming::Monitor);
    }
    serde_json::from_str::<Request>(text)
        .map(Incoming::Request)
        .map_err(|error| format!("invalid message: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let frame = encode_frame(FRAME_OUTPUT, 7, 1 << 40, b"hi");
        let decoded = decode_frame(&frame).unwrap();
        assert_eq!(decoded.kind, FRAME_OUTPUT);
        assert_eq!(decoded.session_id, 7);
        assert_eq!(decoded.offset, 1 << 40);
        assert_eq!(decoded.data, b"hi");
        assert!(decode_frame(&frame[..12]).is_none());
    }

    #[test]
    fn routes_monitor_commands_and_requests() {
        assert!(matches!(
            decode_incoming(r#"{"type":"sampleNow","requestId":"a"}"#),
            Ok(Incoming::Monitor(_))
        ));
        assert!(matches!(
            decode_incoming(r#"{"type":"list","requestId":"a"}"#),
            Ok(Incoming::Request(Request::List { .. }))
        ));
        assert!(decode_incoming(r#"{"type":"nope"}"#).is_err());
    }

    fn messages(json: &str) -> Vec<serde_json::Value> {
        serde_json::from_str(json).unwrap()
    }

    /// TypeScript encoded these (`vp run generate:xcode-host`); Rust must read them and,
    /// for its own messages, write exactly the same JSON back.
    #[test]
    fn reads_and_rewrites_typescript_encoded_messages() {
        for message in messages(include_str!("../tests/fixtures/outgoing.json")) {
            match decode_incoming(&message.to_string()) {
                Ok(Incoming::Request(request)) => {
                    assert_eq!(serde_json::to_value(&request).unwrap(), message)
                }
                Ok(Incoming::Monitor(_)) => {}
                Err(error) => panic!("{message}: {error}"),
            }
        }
        for message in messages(include_str!("../tests/fixtures/incoming.json")) {
            let event: Event = serde_json::from_value(message.clone())
                .unwrap_or_else(|error| panic!("{message}: {error}"));
            assert_eq!(serde_json::to_value(&event).unwrap(), message);
        }
    }
}
