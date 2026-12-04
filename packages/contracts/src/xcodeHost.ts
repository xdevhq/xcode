import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ResourceMonitorCommand, ResourceMonitorEvent } from "./resourceTelemetry.ts";

/**
 * Protocol between an X Code server and `xcode-host` (native/xcode-host/src/protocol.rs).
 * Control messages are JSON text frames; terminal bytes travel in binary frames.
 */
export const XCODE_HOST_PROTOCOL_VERSIONS = [1] as const;

/** Binary frame: kind (u8), session id (u32 BE), byte offset (u64 BE), then the bytes. */
const XCODE_HOST_FRAME_HEADER_BYTES = 13;
export const XCODE_HOST_FRAME_INPUT = 1;
export const XCODE_HOST_FRAME_OUTPUT = 2;

const SessionId = PositiveInt;
const RequestId = TrimmedNonEmptyString;
const TerminalSize = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

export const XcodeHostSignal = Schema.Literals(["SIGHUP", "SIGINT", "SIGTERM", "SIGKILL"]);
export type XcodeHostSignal = typeof XcodeHostSignal.Type;

export const XcodeHostHello = Schema.Struct({
  type: Schema.Literal("hello"),
  protocolVersions: Schema.Array(PositiveInt),
  /** Separates the sessions of servers with different X Code homes. */
  homeKey: TrimmedNonEmptyString,
});

export const XcodeHostSpawn = Schema.Struct({
  type: Schema.Literal("spawn"),
  requestId: RequestId,
  shell: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  cwd: TrimmedNonEmptyString,
  cols: TerminalSize,
  rows: TerminalSize,
  /** The child's whole environment; the helper's own is never inherited. */
  env: Schema.Record(Schema.String, Schema.String),
});

const RequestOnly = <T extends string>(type: T) =>
  Schema.Struct({ type: Schema.Literal(type), requestId: RequestId });
const SessionRequest = <T extends string>(type: T) =>
  Schema.Struct({ type: Schema.Literal(type), requestId: RequestId, sessionId: SessionId });

export const XcodeHostRequest = Schema.Union([
  XcodeHostHello,
  XcodeHostSpawn,
  RequestOnly("cancelSpawn"),
  Schema.Struct({
    type: Schema.Literal("resize"),
    sessionId: SessionId,
    cols: TerminalSize,
    rows: TerminalSize,
  }),
  Schema.Struct({ type: Schema.Literal("signal"), sessionId: SessionId, signal: XcodeHostSignal }),
  Schema.Struct({
    type: Schema.Literal("signalOwned"),
    requestId: RequestId,
    sessionId: SessionId,
    signal: XcodeHostSignal,
  }),
  SessionRequest("awaitOwnedExit"),
  Schema.Struct({
    type: Schema.Literal("attach"),
    requestId: RequestId,
    sessionId: SessionId,
    fromOffset: NonNegativeInt,
  }),
  Schema.Struct({ type: Schema.Literal("ack"), sessionId: SessionId, offset: NonNegativeInt }),
  Schema.Struct({ type: Schema.Literal("release"), sessionId: SessionId }),
  RequestOnly("list"),
  SessionRequest("inspect"),
]);
export type XcodeHostRequest = typeof XcodeHostRequest.Type;

/** Every text frame a server sends. */
export const XcodeHostOutgoing = Schema.Union([XcodeHostRequest, ResourceMonitorCommand]);
export type XcodeHostOutgoing = typeof XcodeHostOutgoing.Type;

export const XcodeHostOwnedError = Schema.Literals([
  "unsupported",
  "ownership-changed",
  "inspection-failed",
  "signal-failed",
  "deadline",
]);
export type XcodeHostOwnedError = typeof XcodeHostOwnedError.Type;

export const XcodeHostFailureCode = Schema.Literals([
  "spawn-failed",
  "spawn-cancelled",
  "unknown-session",
  "invalid-request",
  "protocol-mismatch",
]);
export type XcodeHostFailureCode = typeof XcodeHostFailureCode.Type;

export const XcodeHostWelcome = Schema.Struct({
  type: Schema.Literal("welcome"),
  protocolVersion: PositiveInt,
  /** New each time the helper starts; a server resumes only sessions of the same instance. */
  instanceId: TrimmedNonEmptyString,
  helperVersion: TrimmedNonEmptyString,
  helperPid: PositiveInt,
  platform: TrimmedNonEmptyString,
  arch: TrimmedNonEmptyString,
});
export type XcodeHostWelcome = typeof XcodeHostWelcome.Type;

export const XcodeHostSessionInfo = Schema.Struct({
  sessionId: SessionId,
  pid: PositiveInt,
  offset: NonNegativeInt,
  exited: Schema.Boolean,
});

export const XcodeHostEvent = Schema.Union([
  XcodeHostWelcome,
  Schema.Struct({
    type: Schema.Literal("spawned"),
    requestId: RequestId,
    sessionId: SessionId,
    pid: PositiveInt,
  }),
  /** Output from `fromOffset` (or the oldest retained byte) follows as binary frames. */
  Schema.Struct({
    type: Schema.Literal("attached"),
    requestId: RequestId,
    sessionId: SessionId,
    pid: PositiveInt,
    offset: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("truncated"),
    sessionId: SessionId,
    lostBytes: PositiveInt,
  }),
  /** Sent after the session's last output frame. */
  Schema.Struct({
    type: Schema.Literal("exit"),
    sessionId: SessionId,
    exitCode: Schema.Int,
    signal: Schema.NullOr(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("sessions"),
    requestId: RequestId,
    sessions: Schema.Array(XcodeHostSessionInfo),
  }),
  Schema.Struct({
    type: Schema.Literal("inspected"),
    requestId: RequestId,
    foregroundPgid: Schema.NullOr(PositiveInt),
  }),
  Schema.Struct({
    type: Schema.Literal("ownedResult"),
    requestId: RequestId,
    error: Schema.NullOr(XcodeHostOwnedError),
  }),
  Schema.Struct({
    type: Schema.Literal("requestFailed"),
    requestId: Schema.NullOr(RequestId),
    code: XcodeHostFailureCode,
    message: Schema.String,
  }),
]);
export type XcodeHostEvent = typeof XcodeHostEvent.Type;

/** Every text frame the helper sends. */
export const XcodeHostIncoming = Schema.Union([XcodeHostEvent, ResourceMonitorEvent]);
export type XcodeHostIncoming = typeof XcodeHostIncoming.Type;

export interface XcodeHostFrame {
  readonly kind: number;
  readonly sessionId: number;
  readonly offset: number;
  readonly data: Uint8Array;
}

export function encodeXcodeHostFrame(frame: XcodeHostFrame): Uint8Array {
  const bytes = new Uint8Array(XCODE_HOST_FRAME_HEADER_BYTES + frame.data.length);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, frame.kind);
  view.setUint32(1, frame.sessionId);
  view.setBigUint64(5, BigInt(frame.offset));
  bytes.set(frame.data, XCODE_HOST_FRAME_HEADER_BYTES);
  return bytes;
}

export function decodeXcodeHostFrame(bytes: Uint8Array): XcodeHostFrame | undefined {
  if (bytes.length < XCODE_HOST_FRAME_HEADER_BYTES) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    kind: view.getUint8(0),
    sessionId: view.getUint32(1),
    // Offsets past 2^53 would take 9 PB of output from one terminal.
    offset: Number(view.getBigUint64(5)),
    data: bytes.subarray(XCODE_HOST_FRAME_HEADER_BYTES),
  };
}
