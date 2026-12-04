// The xcode-host protocol as files the Rust crate reads: JSON Schema and encoded samples.
import {
  type ResourceMonitorEvent,
  XcodeHostIncoming,
  type XcodeHostOutgoing,
  XcodeHostOutgoing as XcodeHostOutgoingSchema,
} from "@xcode/contracts";
import * as Schema from "effect/Schema";

/** One message of every kind the server sends. */
const OUTGOING: ReadonlyArray<XcodeHostOutgoing> = [
  { type: "hello", protocolVersions: [1], homeKey: "home-a" },
  {
    type: "spawn",
    requestId: "spawn-1",
    shell: "/bin/zsh",
    args: ["-o", "nopromptsp"],
    cwd: "/home/morgan/northwind",
    cols: 120,
    rows: 40,
    env: { PATH: "/usr/bin:/bin", TERM_PROGRAM: "xcode" },
  },
  { type: "cancelSpawn", requestId: "spawn-1" },
  { type: "resize", sessionId: 3, cols: 100, rows: 30 },
  { type: "signal", sessionId: 3, signal: "SIGTERM" },
  { type: "signalOwned", requestId: "drain-1", sessionId: 3, signal: "SIGHUP" },
  { type: "awaitOwnedExit", requestId: "drain-2", sessionId: 3 },
  { type: "attach", requestId: "attach-1", sessionId: 3, fromOffset: 4096 },
  { type: "ack", sessionId: 3, offset: 8192 },
  { type: "release", sessionId: 3 },
  { type: "list", requestId: "list-1" },
  { type: "inspect", requestId: "inspect-1", sessionId: 3 },
  {
    type: "configure",
    rootPid: 42,
    sampleIntervalMs: 1000,
    externalProcesses: [{ pid: 7, startTimeMs: 1_700_000_000_000 }],
  },
  { type: "setExternalProcesses", processes: [{ pid: 7 }] },
  { type: "setSampleInterval", sampleIntervalMs: 0 },
  { type: "setStreaming", enabled: true },
  { type: "sampleNow", requestId: "sample-1" },
  { type: "processTable", requestId: "table-1", identities: true },
  { type: "readHistory", requestId: "history-1", windowMs: 60_000 },
  { type: "memoryPressure", requestId: "pressure-1" },
  { type: "shutdown" },
];

/** One message of every protocol event the helper sends; monitor events come from Rust. */
const INCOMING: ReadonlyArray<Exclude<XcodeHostIncoming, ResourceMonitorEvent>> = [
  {
    type: "welcome",
    protocolVersion: 1,
    instanceId: "0123456789abcdef",
    helperVersion: "0.1.0",
    helperPid: 4321,
    platform: "linux",
    arch: "x86_64",
  },
  { type: "spawned", requestId: "spawn-1", sessionId: 3, pid: 4400 },
  { type: "attached", requestId: "attach-1", sessionId: 3, pid: 4400, offset: 9000 },
  { type: "truncated", sessionId: 3, lostBytes: 512 },
  { type: "exit", sessionId: 3, exitCode: 0, signal: 9 },
  {
    type: "sessions",
    requestId: "list-1",
    sessions: [{ sessionId: 3, pid: 4400, offset: 9000, exited: false }],
  },
  { type: "inspected", requestId: "inspect-1", foregroundPgid: null },
  { type: "ownedResult", requestId: "drain-1", error: "unsupported" },
  { type: "ownedResult", requestId: "drain-2", error: null },
  { type: "requestFailed", requestId: null, code: "unknown-session", message: "no session 9" },
];

const encodeOutgoing = Schema.encodeSync(Schema.Array(XcodeHostOutgoingSchema));
const encodeIncoming = Schema.encodeSync(Schema.Array(XcodeHostIncoming));

const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Files under native/xcode-host, by path relative to it. */
export function xcodeHostProtocolFiles(): Record<string, string> {
  const outgoing = encodeOutgoing(OUTGOING);
  const incoming = encodeIncoming(INCOMING);
  const schema = (top: Schema.Top) => {
    const document = Schema.toJsonSchemaDocument(top);
    return { ...document.schema, $defs: document.definitions };
  };
  return {
    "schema/protocol.json": pretty({
      $comment: "Generated from packages/contracts/src/xcodeHost.ts by vp run generate:xcode-host.",
      outgoing: schema(XcodeHostOutgoingSchema),
      incoming: schema(XcodeHostIncoming),
    }),
    "tests/fixtures/outgoing.json": pretty(outgoing),
    "tests/fixtures/incoming.json": pretty(incoming),
  };
}
