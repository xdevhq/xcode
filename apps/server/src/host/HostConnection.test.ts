import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@xcode/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { checkHostAddress, parseHostAddress, type HostAddress } from "./HostAddress.ts";
import * as HostBinary from "./HostBinary.ts";
import * as HostConnection from "./HostConnection.ts";
import { hostBinary, hostConfigLayer, serveHelper } from "./hostTestLayers.ts";
import type { HostLink } from "./HostLink.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const connection = (baseDir: string, helperAddress?: HostAddress) =>
  HostConnection.make().pipe(
    Effect.provide(
      HostBinary.layer.pipe(Layer.provideMerge(hostConfigLayer(baseDir, helperAddress))),
    ),
  );

/** Runs `script` in a fresh shell and collects its output until it exits. */
function runShell(link: HostLink, script: string) {
  return Effect.promise(async () => {
    const requestId = link.requestId();
    const spawned = await link.request(
      {
        type: "spawn",
        requestId,
        shell: "/bin/sh",
        args: ["-c", script],
        cwd: "/",
        cols: 80,
        rows: 24,
        env: { PATH: "/usr/bin:/bin" },
      },
      "spawned",
    );
    return await new Promise<{ output: string; exitCode: number }>((resolve) => {
      let output = "";
      link.listen(spawned.sessionId, {
        output: (offset, data) => {
          output += Buffer.from(data).toString();
          link.send({
            type: "ack",
            sessionId: spawned.sessionId,
            offset: offset + data.length,
          });
        },
        truncated: () => {},
        exit: (exitCode) => resolve({ output, exitCode }),
        disconnected: () => {},
      });
    });
  });
}

describe.skipIf(windowsHost)("HostConnection", () => {
  it.effect("starts the helper as a child and runs a shell through it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-child-" });
      const host = yield* connection(baseDir);
      assert.equal(host.mode, "child");
      const link = yield* host.link;
      const result = yield* runShell(link, "printf hello; exit 3");
      assert.include(result.output, "hello");
      assert.equal(result.exitCode, 3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a dead helper and starts a new one when needed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-death-" });
      const host = yield* connection(baseDir);
      const first = yield* host.link;
      process.kill(first.welcome.helperPid, "SIGKILL");
      const down = yield* host.state.pipe(
        Stream.filter((state) => state.status === "down"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(down));
      if (Option.isSome(down) && down.value.status === "down") {
        assert.include(down.value.reason, "The terminal host stopped");
      }
      const second = yield* host.link;
      assert.notEqual(second.welcome.instanceId, first.welcome.instanceId);
      assert.include((yield* runShell(second, "printf again")).output, "again");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names a missing external helper, then connects once it runs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-ext-" });
      yield* fileSystem.chmod(baseDir, 0o700);
      const address = parseHostAddress(`ws+unix://${baseDir}/host.sock`);
      assert.isFalse(typeof address === "string");
      if (typeof address === "string") return;
      const host = yield* connection(baseDir, address);
      assert.equal(host.mode, "external");

      const missing = yield* Effect.flip(host.link);
      assert.instanceOf(missing, HostConnection.HostUnavailable);
      assert.include(missing.message, address.url);
      assert.include(missing.message, "not running");

      yield* serveHelper(yield* hostBinary(baseDir), address.url);
      const link = yield* host.link;
      assert.include((yield* runShell(link, "printf external")).output, "external");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("HostAddress", () => {
  it("accepts socket and pipe addresses and refuses the rest", () => {
    assert.deepEqual(parseHostAddress("ws+unix:///run/xcode/host.sock"), {
      url: "ws+unix:///run/xcode/host.sock",
      path: "/run/xcode/host.sock",
      kind: "unix",
    });
    assert.deepEqual(parseHostAddress("ws+pipe://./pipe/xcode-host"), {
      url: "ws+pipe://./pipe/xcode-host",
      path: "\\\\.\\pipe\\xcode-host",
      kind: "pipe",
    });
    assert.include(parseHostAddress("ws+unix://host.sock") as string, "absolute");
    assert.include(parseHostAddress("ws+unix:///a:b.sock") as string, "':'");
    assert.include(parseHostAddress("ws://127.0.0.1:9") as string, "expected");
  });

  it.effect.skipIf(windowsHost)("refuses socket folders other users can change", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-folder-" });
      const address = parseHostAddress(`ws+unix://${folder}/host.sock`) as HostAddress;
      const uid = process.getuid?.();
      yield* fileSystem.chmod(folder, 0o700);
      assert.isUndefined(yield* checkHostAddress(address, "linux", uid));
      yield* fileSystem.chmod(folder, 0o777);
      assert.include(yield* checkHostAddress(address, "linux", uid), "writable by other users");
      assert.include(yield* checkHostAddress(address, "linux", (uid ?? 0) + 1), "not owned");
      const missing = parseHostAddress(`ws+unix://${folder}/nope/host.sock`) as HostAddress;
      assert.include(yield* checkHostAddress(missing, "linux", uid), "does not exist");
      assert.include(
        yield* checkHostAddress(
          parseHostAddress("ws+pipe://./pipe/x") as HostAddress,
          "linux",
          uid,
        ),
        "only available on Windows",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
