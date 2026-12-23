import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { preflightWindowsDesktopBuild } from "./build-desktop-artifact.ts";

function mockProcess(exitCode: number, stdout = "") {
  const encodedStdout = new TextEncoder().encode(stdout);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(exitCode),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout ? Stream.make(encodedStdout) : Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

it.effect("does not require MSVC when reusing a prebuilt Windows xcode-host", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "xcode-windows-preflight-" });
      const pythonPath = path.join(tempDir, "python.exe");
      yield* fs.writeFileString(pythonPath, "python");
      const commands: string[] = [];
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          const childProcess = command as unknown as { readonly command: string };
          commands.push(childProcess.command);
          return Effect.succeed(mockProcess(childProcess.command === "powershell.exe" ? 1 : 0));
        }),
      );

      yield* preflightWindowsDesktopBuild({
        arch: "x64",
        bundlesWslRuntime: true,
      }).pipe(
        Effect.provide(
          Layer.merge(
            spawner,
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  npm_config_python: pythonPath,
                  XCODEAPP_DESKTOP_REUSE_XCODE_HOST: "true",
                },
              }),
            ),
          ),
        ),
      );

      assert.notInclude(commands, "powershell.exe");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
