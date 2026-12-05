import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as PtyAdapter from "@xcode/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { parseHostAddress, type HostAddress } from "../host/HostAddress.ts";
import * as HostConnection from "../host/HostConnection.ts";
import { hostBinary, hostPtyLayer, serveHelper } from "../host/hostTestLayers.ts";
import * as HostPtyAdapter from "./HostPtyAdapter.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const shell = (args: ReadonlyArray<string>) => ({
  shell: "/bin/sh",
  args: [...args],
  cwd: "/",
  cols: 80,
  rows: 24,
  env: { PATH: "/usr/bin:/bin" },
});

/** Resolves with all output once `marker` appears. */
function outputUntil(pty: PtyAdapter.PtyProcess, marker: string) {
  return Effect.callback<string>((resume) => {
    let text = "";
    const off = pty.onData((data) => {
      text += data;
      if (text.includes(marker)) resume(Effect.succeed(text));
    });
    return Effect.sync(off);
  });
}

function exitOf(pty: PtyAdapter.PtyProcess) {
  return Effect.callback<PtyAdapter.PtyExitEvent>((resume) => {
    const off = pty.onExit((event) => resume(Effect.succeed(event)));
    return Effect.sync(off);
  });
}

describe.skipIf(windowsHost)("HostPtyAdapter", () => {
  it.effect("runs a shell, delivers its output before its exit, and replays the exit", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-pty-" });
      yield* Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const pty = yield* adapter.spawn(shell(["-c", "printf 'caf\\303\\251 done'; exit 4"]));
        assert.isAbove(pty.pid, 0);
        let output = "";
        pty.onData((data) => {
          output += data;
        });
        const exit = yield* exitOf(pty);
        assert.equal(output, "café done");
        assert.deepEqual(exit, { exitCode: 4, signal: null });
        assert.deepEqual(yield* exitOf(pty), exit);
      }).pipe(Effect.provide(hostPtyLayer(baseDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a missing shell with the retryable spawn wording", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-pty-" });
      const error = yield* Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        return yield* Effect.flip(adapter.spawn({ ...shell([]), shell: "/nonexistent/shell" }));
      }).pipe(Effect.provide(hostPtyLayer(baseDir)));
      assert.include(error.message, "Failed to spawn PTY process '/nonexistent/shell'");
      assert.match(String(error.cause), /no such file/i);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("holds paced output until it is consumed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-pty-" });
      yield* Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const host = yield* HostConnection.HostConnection;
        const pty = yield* adapter.spawn({
          ...shell(["-c", "head -c 8000000 /dev/zero | tr '\\0' x; printf END"]),
          pacedOutput: true,
        });
        const received = yield* Effect.callback<number>((resume) => {
          let total = 0;
          const off = pty.onData((data) => {
            total += data.length;
            if (total >= 1024 * 1024) resume(Effect.succeed(total));
          });
          return Effect.sync(off);
        });
        const link = yield* host.link;
        const sessions = yield* Effect.promise(() =>
          link.request({ type: "list", requestId: link.requestId() }, "sessions"),
        );
        const read = sessions.sessions.find((session) => session.pid === pty.pid)?.offset ?? 0;
        // One credit window plus at most one read in flight.
        assert.isAtMost(read, 1024 * 1024 + 64 * 1024, `received ${received}`);

        const drained = Effect.callback<void>((resume) => {
          let tail = "";
          const off = pty.onData((data) => {
            tail = (tail + data).slice(-3);
            pty.consumed?.();
            if (tail === "END") resume(Effect.void);
          });
          return Effect.sync(off);
        });
        pty.consumed?.();
        yield* drained;
        assert.deepEqual(yield* exitOf(pty), { exitCode: 0, signal: null });
      }).pipe(Effect.provide(hostPtyLayer(baseDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ends terminals with a notice when the child helper dies", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-pty-" });
      yield* Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const host = yield* HostConnection.HostConnection;
        const pty = yield* adapter.spawn(shell([]));
        const link = yield* host.link;
        let output = "";
        pty.onData((data) => {
          output += data;
        });
        process.kill(link.welcome.helperPid, "SIGKILL");
        assert.deepEqual(yield* exitOf(pty), { exitCode: 1, signal: null });
        assert.include(output, HostPtyAdapter.HOST_STOPPED_NOTICE);
        // Input to an ended terminal is dropped, not an error.
        pty.write("echo\n");
      }).pipe(Effect.provide(hostPtyLayer(baseDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Live clock: the reconnect waits out the supervisor's real retry delay.
  it.live("resumes an external helper's terminal after the connection drops", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-pty-" });
      yield* fileSystem.chmod(baseDir, 0o700);
      const address = parseHostAddress(`ws+unix://${baseDir}/host.sock`) as HostAddress;
      yield* serveHelper(yield* hostBinary(baseDir), address.url);

      yield* Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const host = yield* HostConnection.HostConnection;
        const pty = yield* adapter.spawn(shell([]));
        assert.isDefined(pty.resume);
        // Split markers: the shell echoes what is typed, only the output joins them.
        const first = outputUntil(pty, "ONE\r\n");
        pty.write('echo O""NE\n');
        yield* first;

        const states: Array<string> = [];
        pty.onConnection?.((state) => states.push(state));
        const resumed = Effect.callback<void>((resume) => {
          const off = pty.onConnection?.((state) => {
            if (state === "resumed") resume(Effect.void);
          });
          return Effect.sync(() => off?.());
        });
        (yield* host.link).close();
        yield* resumed;
        assert.deepEqual(states, ["reconnecting", "resumed"]);

        const second = outputUntil(pty, "TWO\r\n");
        pty.write('echo T""WO\n');
        const text = yield* second;
        assert.notInclude(text, "ONE");
      }).pipe(Effect.provide(hostPtyLayer(baseDir, address)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
