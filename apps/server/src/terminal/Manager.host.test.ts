import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@xcode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as PtyAdapter from "@xcode/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { parseHostAddress, type HostAddress } from "../host/HostAddress.ts";
import { hostBinary, hostPtyLayer, serveHelper } from "../host/hostTestLayers.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as TerminalManager from "./Manager.ts";
import { makeProjectTerminalManager } from "./ProjectTerminalManager.ts";
import type { ProjectTerminalRecord } from "./ProjectTerminalStore.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const terminal = { threadId: "thread-1", terminalId: "default" };

/** Types `command` and waits until its output contains `marker`. */
const run = (
  manager: TerminalManager.TerminalManager["Service"],
  command: string,
  marker: string,
) =>
  Effect.gen(function* () {
    const seen = yield* Deferred.make<void>();
    let output = "";
    const unsubscribe = yield* manager.subscribe((event) => {
      if (event.type !== "output") return Effect.void;
      output += event.data;
      return output.includes(marker) ? Deferred.succeed(seen, undefined) : Effect.void;
    });
    yield* manager.write({ ...terminal, data: command });
    yield* Deferred.await(seen);
    unsubscribe();
  });

describe.skipIf(windowsHost)("TerminalManager with an external xcode-host", () => {
  // Live clock: the managers talk to a real helper process.
  it.live("keeps a drawer terminal across a server restart without repeating output", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-restart-" });
      yield* fileSystem.chmod(baseDir, 0o700);
      const address = parseHostAddress(`ws+unix://${baseDir}/host.sock`) as HostAddress;
      yield* serveHelper(yield* hostBinary(baseDir), address.url);
      const logsDir = path.join(baseDir, "logs");

      const server = <A, E>(
        body: (manager: TerminalManager.TerminalManager["Service"]) => Effect.Effect<A, E>,
      ) =>
        Effect.gen(function* () {
          const manager = yield* TerminalManager.makeWithOptions({
            logsDir,
            ptyAdapter: yield* PtyAdapter.PtyAdapter,
            shellResolver: () => "/bin/sh",
            env: { ...process.env, XCODEAPP_TERMINAL_SHELL: "/bin/sh" },
          });
          return yield* body(manager);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              hostPtyLayer(baseDir, address),
              ProcessRunner.layer.pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          ),
        );

      const firstPid = yield* server((manager) =>
        Effect.gen(function* () {
          const opened = yield* manager.open({ ...terminal, cwd: baseDir, cols: 80, rows: 24 });
          // Split markers: the shell echoes what is typed, only the output joins them.
          yield* run(manager, 'echo O""NE\n', "ONE\r\n");
          return opened.pid;
        }),
      );

      yield* server((manager) =>
        Effect.gen(function* () {
          const reopened = yield* manager.open({ ...terminal, cwd: baseDir, cols: 80, rows: 24 });
          assert.equal(reopened.status, "running");
          assert.equal(reopened.pid, firstPid);
          yield* run(manager, 'echo T""WO\n', "TWO\r\n");
          const final = yield* manager.open({ ...terminal, cwd: baseDir, cols: 80, rows: 24 });
          assert.equal(final.history.split("ONE\r\n").length - 1, 1, final.history);
          assert.include(final.history, "TWO\r\n");
          yield* manager.close({ threadId: terminal.threadId });
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.live("keeps a project terminal across a server restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-project-" });
      yield* fileSystem.chmod(baseDir, 0o700);
      const address = parseHostAddress(`ws+unix://${baseDir}/host.sock`) as HostAddress;
      yield* serveHelper(yield* hostBinary(baseDir), address.url);

      const saved = new Map<string, ProjectTerminalRecord>();
      const handle = { projectId: ProjectId.make("project-1"), terminalId: "build" };
      const server = <A, E>(
        body: (
          manager: Effect.Success<ReturnType<typeof makeProjectTerminalManager>>,
        ) => Effect.Effect<A, E>,
      ) =>
        Effect.gen(function* () {
          const manager = yield* makeProjectTerminalManager({
            ptyAdapter: yield* PtyAdapter.PtyAdapter,
            persistence: {
              load: Effect.sync(() => [...saved.values()]),
              save: (record) =>
                Effect.sync(() => {
                  saved.set(record.terminal.terminalId, record);
                }),
            },
            shell: () => "/bin/sh",
            environment: () => Effect.succeed({ PATH: "/usr/bin:/bin" }),
          });
          return yield* body(manager);
        }).pipe(Effect.scoped, Effect.provide(hostPtyLayer(baseDir, address)));

      /** Types `command` and waits until the terminal's output contains `marker`. */
      const type = (
        manager: Effect.Success<ReturnType<typeof makeProjectTerminalManager>>,
        command: string,
        marker: string,
      ) =>
        Effect.gen(function* () {
          const seen = yield* Deferred.make<void>();
          let output = "";
          const detach = yield* manager.attachProjectStream(handle, (event) => {
            if (event.type !== "output") return Effect.void;
            output += event.data;
            return output.includes(marker) ? Deferred.succeed(seen, undefined) : Effect.void;
          });
          yield* manager.writeProject({ ...handle, data: command });
          yield* Deferred.await(seen);
          detach();
        });

      yield* server((manager) =>
        Effect.gen(function* () {
          yield* manager.createProject({
            ...handle,
            creatingThreadId: ThreadId.make("thread-1"),
            cwd: baseDir,
          });
          yield* type(manager, 'echo O""NE\n', "ONE\r\n");
        }),
      );
      assert.isDefined(saved.get(handle.terminalId)?.host);

      yield* server((manager) =>
        Effect.gen(function* () {
          const [terminal] = yield* manager.listProject(handle.projectId);
          assert.equal(terminal?.status, "running");
          yield* type(manager, 'echo T""WO\n', "TWO\r\n");
          const history = saved.get(handle.terminalId)?.history ?? "";
          assert.equal(history.split("ONE\r\n").length - 1, 1, history);
          yield* manager.closeProject(handle.projectId);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
