import { AgentScope } from "@xcode/shared/AgentScope";
import * as HostProcess from "@xcode/shared/HostProcess";
import { resolveSpawnCommand } from "@xcode/shared/shell";
import type { ThreadId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as LaunchedChild from "../process/launchedChild.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import { type Connect, connectStdio, type StdioServer } from "./StdioMcp.ts";

/** Starts one command server process in a scope of its own, which ends with the server. */
export const makeStartCommand = Effect.gen(function* () {
  const agentScope = yield* AgentScope;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runFork = Effect.runForkWith(context);
  const launch =
    platform === "linux" ? LaunchedChild.makeLaunch(spawner) : LaunchedChild.spawnNative;

  return Effect.fn("McpCommandProcess.start")(function* (
    { transport }: StdioServer,
    host: {
      readonly threadId: ThreadId;
      /** What the process list calls the server's owner. */
      readonly agent: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
    },
    push: Parameters<Connect>[0],
  ) {
    const { agent, cwd, env } = host;
    const command = yield* resolveSpawnCommand(transport.command, transport.args, { env });
    // Its own scope: an agent several threads share must not hold one thread's servers.
    const scoped =
      platform === "win32"
        ? undefined
        : yield* agentScope.wrap({ ...command, name: "mcp", shared: true, env });
    const child = scoped
      ? launch(scoped.command, scoped.args, {
          cwd,
          env,
          detached: true,
          stdio: ["pipe", "pipe", "ignore"],
        })
      : SpawnWorker.spawnPiped(command.command, command.args, {
          cwd,
          env,
          shell: command.shell,
          windowsHide: true,
        });
    child.stderr?.resume();
    child.once("spawn", () => {
      const unregister =
        child.pid && agentScope.processes?.register(child.pid, agent, host.threadId);
      if (unregister) child.once("exit", unregister);
    });
    const { unit } = scoped ?? {};
    // As long as `connectStdio` gives the group to clean up after itself.
    if (unit) {
      child.once("exit", () => runFork(agentScope.stop(unit, { stopDelay: "2 seconds" })));
    }
    return connectStdio(child, push);
  }, Effect.provideContext(context));
});
