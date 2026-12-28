import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@xcode/contracts/baseSchemas";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { makeStartCommand } from "./McpCommandProcess.ts";
import { COMMAND_IDLE_LIMIT, makeCommandTransport } from "./McpCommandTransport.ts";
import { connectProjectMcp } from "./ProjectMcpConnection.ts";

const SERVER = `#!${process.execPath}
require("node:fs").appendFileSync("starts", "x");
let calls = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id } = JSON.parse(line);
  if (id === undefined) return;
  const result =
    method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }
      : method === "tools/list"
        ? { tools: [{ name: "count", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "call " + ++calls }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "xcode-mcp-command-" });
  const command = path.join(cwd, "server.cjs");
  const install = fs
    .writeFileString(command, SERVER)
    .pipe(Effect.andThen(fs.chmod(command, 0o755)));
  yield* install;
  const start = yield* makeStartCommand;
  const environment: NodeJS.ProcessEnv = {};
  const server = {
    name: "counter",
    transport: { type: "stdio" as const, command, args: [], env: [] },
  };
  const connect = Effect.fnUntraced(function* (startWithSession = false) {
    const { transport, startFailure } = yield* makeCommandTransport({
      server,
      cwd,
      environment,
      start: (push) =>
        start(
          server,
          { threadId: ThreadId.make("thread"), agent: "counter", cwd, env: environment },
          push,
        ),
      startupMs: 15_000,
      startWithSession,
      directory: path.join(cwd, "catalogs"),
      key: ["counter"],
    });
    const client = yield* Effect.acquireRelease(
      Effect.promise(() => connectProjectMcp(transport)),
      (value) => Effect.promise(() => value.close()),
    );
    return {
      startFailure,
      tools: Effect.promise(() => client.listTools()).pipe(
        Effect.map(({ tools }) => tools.map(({ name }) => name)),
      ),
      call: Effect.tryPromise({
        try: () => client.callTool({ name: "count" }),
        catch: () => "refused" as const,
      }).pipe(
        Effect.map(({ content }) => content),
        Effect.catch((refused) => Effect.succeed(refused)),
      ),
    };
  });
  const starts = fs.readFileString(path.join(cwd, "starts")).pipe(Effect.map((all) => all.length));
  return { connect, starts, install, remove: fs.remove(command) };
});
const AFTER_IDLE = Duration.sum(COMMAND_IDLE_LIMIT, Duration.minutes(1));
const said = (text: string) => [{ type: "text", text }];

it.layer(NodeServices.layer)("McpCommandTransport", (it) => {
  it.effect("starts a command on its first call and stops it when idle", () =>
    Effect.gen(function* () {
      const { connect, starts } = yield* setup;
      // Nothing is saved yet, so the first session has to start it.
      assert.deepEqual(yield* (yield* connect()).tools, ["count"]);
      assert.equal(yield* starts, 1);

      const second = yield* connect();
      assert.deepEqual(yield* second.tools, ["count"]);
      assert.equal(yield* starts, 1);
      assert.deepEqual(yield* second.call, said("call 1"));
      assert.deepEqual(yield* second.call, said("call 2"));
      assert.equal(yield* starts, 2);

      yield* TestClock.adjust(AFTER_IDLE);
      assert.deepEqual(yield* second.call, said("call 1"));

      const eager = yield* connect(true);
      assert.equal(yield* starts, 4);
      yield* TestClock.adjust(AFTER_IDLE);
      assert.deepEqual(yield* eager.call, said("call 1"));
      assert.equal(yield* starts, 4);
    }),
  );

  it.effect("keeps its tools listed while the command is broken, and recovers with it", () =>
    Effect.gen(function* () {
      const { connect, install, remove } = yield* setup;
      yield* (yield* connect()).tools;
      const session = yield* connect();
      assert.deepEqual(yield* session.tools, ["count"]);
      yield* remove;
      assert.equal(yield* session.call, "refused");
      assert.propertyVal(session.startFailure(), "code", "ENOENT");
      assert.deepEqual(yield* session.tools, ["count"]);
      assert.equal(yield* session.call, "refused");
      yield* install;
      assert.deepEqual(yield* session.call, said("call 1"));
      assert.isUndefined(session.startFailure());
    }),
  );
});
