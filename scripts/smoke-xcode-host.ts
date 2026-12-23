#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-console -- a plain Node script that
// esbuild bundles for the release verify job, which has no install.
/**
 * Proves a built xcode-host works on the machine that runs it: the child-mode WebSocket
 * handshake over stdio, the monitor hello, and a PTY that runs a shell and reports its exit.
 *
 *   node scripts/smoke-xcode-host.ts --binary native/xcode-host/target/release/xcode-host
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeUtil from "node:util";

import WebSocket from "ws";

const TIMEOUT_MS = 30_000;
const OUTPUT_FRAME = 2;
const FRAME_HEADER_BYTES = 13;

const { values: flags } = NodeUtil.parseArgs({
  options: {
    binary: { type: "string" },
    shell: { type: "string" },
    "shell-arg": { type: "string", multiple: true },
    cwd: { type: "string" },
    "expect-arch": { type: "string" },
  },
});
if (flags.binary === undefined) {
  throw new Error(
    "Usage: smoke-xcode-host.ts --binary <xcode-host> [--shell <path> --shell-arg=<arg>...] [--cwd <dir>] [--expect-arch <arch>]",
  );
}

// oxlint-disable-next-line xcode/no-global-process-runtime -- standalone script outside any Effect runtime.
const isWindows = process.platform === "win32";
const spawnRequest = {
  type: "spawn",
  requestId: "s",
  shell: flags.shell ?? (isWindows ? "cmd.exe" : "/bin/sh"),
  args: flags["shell-arg"] ?? (isWindows ? ["/c", "echo ok"] : ["-c", "echo ok"]),
  cwd: flags.cwd ?? (isWindows ? "C:\\" : "/"),
  cols: 80,
  rows: 24,
  env: isWindows
    ? { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32" }
    : { PATH: "/usr/bin:/bin" },
};

const token = NodeCrypto.randomBytes(32).toString("hex");
const host = NodeChildProcess.spawn(flags.binary, [], {
  env: { ...process.env, XCODEAPP_HOST_TOKEN: token },
  stdio: ["pipe", "pipe", "inherit"],
});
const hostExited = new Promise<number | null>((resolve) => host.once("exit", resolve));
host.once("error", (error: Error) => fail(`could not start ${flags.binary}: ${error.message}`));

const socket = new WebSocket("ws://xcode-host/", {
  headers: { Authorization: `Bearer ${token}` },
  perMessageDeflate: false,
  // ws hands this to http.request, which accepts any Duplex as the connection.
  createConnection: (() =>
    NodeStream.Duplex.from({
      readable: host.stdout,
      writable: host.stdin,
    })) as unknown as typeof NodeNet.createConnection,
});

type HostMessage = { readonly type: string } & Record<string, unknown>;
const received: Array<HostMessage> = [];
const output = new Map<number, Array<Buffer>>();
let notify = () => {};

socket.on("message", (data: Buffer, isBinary: boolean) => {
  if (isBinary) {
    if (data.length >= FRAME_HEADER_BYTES && data.readUInt8(0) === OUTPUT_FRAME) {
      const sessionId = data.readUInt32BE(1);
      output.set(sessionId, [...(output.get(sessionId) ?? []), data.subarray(FRAME_HEADER_BYTES)]);
    }
  } else {
    received.push(JSON.parse(data.toString("utf8")) as HostMessage);
  }
  notify();
});
socket.on("error", (error: Error) => fail(`WebSocket error: ${error.message}`));
socket.on("close", () => notify());

const timer = setTimeout(() => fail(`timed out after ${TIMEOUT_MS} ms`), TIMEOUT_MS);

function fail(reason: string): never {
  console.error(`xcode-host smoke test failed: ${reason}`);
  console.error(`Messages: ${JSON.stringify(received)}`);
  host.kill();
  process.exit(1);
}

/** Waits for the first message after `from` that matches, failing on a requestFailed. */
async function next(label: string, matches: (message: HostMessage) => boolean, from = 0) {
  for (;;) {
    for (const message of received.slice(from)) {
      if (message.type === "requestFailed") fail(`${label}: ${JSON.stringify(message)}`);
      if (matches(message)) return message;
    }
    if (socket.readyState === WebSocket.CLOSED) fail(`connection closed before ${label}`);
    await new Promise<void>((resolve) => (notify = resolve));
  }
}

await new Promise<void>((resolve) => socket.once("open", resolve));
socket.send(JSON.stringify({ type: "hello", protocolVersions: [1], homeKey: "smoke" }));

const welcome = await next("welcome", (message) => message.type === "welcome");
const monitorHello = await next("monitor hello", (message) => message.type === "hello");
if (flags["expect-arch"] !== undefined && monitorHello.arch !== flags["expect-arch"]) {
  fail(`monitor reports arch ${String(monitorHello.arch)}, expected ${flags["expect-arch"]}`);
}

socket.send(JSON.stringify(spawnRequest));
const spawned = await next("spawned", (message) => message.type === "spawned");
const sessionId = spawned.sessionId;
const exit = await next(
  "exit",
  (message) => message.type === "exit" && message.sessionId === sessionId,
);
const text = Buffer.concat(output.get(Number(sessionId)) ?? []).toString("utf8");
if (!text.includes("ok")) fail(`terminal output did not contain "ok": ${JSON.stringify(text)}`);
if (exit.exitCode !== 0) fail(`shell exited with ${JSON.stringify(exit)}`);

clearTimeout(timer);
socket.close();
host.stdin.end();
const hostExitCode = await hostExited;
console.log(
  `xcode-host ${String(welcome.helperVersion)} (${String(welcome.platform)}/${String(welcome.arch)}) ran ${spawnRequest.shell}; output ${JSON.stringify(text.trim())}; host exited ${String(hostExitCode)}.`,
);
