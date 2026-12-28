// Lets an MCP client talk to a command server that starts on its first call and stops when idle.
// The client connects and lists from what an earlier session saved, so nothing runs until then.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Session identifiers for a route in this process.
import * as NodeCrypto from "node:crypto";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { resolveCommandPath } from "@xcode/shared/shell";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpServerResponse } from "effect/http";

import { openCatalogRoute } from "./StdioCatalog.ts";
import { type Connect, makeStdioRoute, type StdioServer } from "./StdioMcp.ts";

const IDLE_CHECK = Duration.seconds(30);
export const COMMAND_IDLE_LIMIT = Duration.minutes(10);

const Request = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
    method: Schema.optionalKey(Schema.String),
  }),
);
const decodeRequest = Schema.decodeUnknownOption(Request);
const decodeList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
  ),
);
const encode = (value: object) => new TextEncoder().encode(JSON.stringify(value));
const INITIALIZED = encode({ jsonrpc: "2.0", method: "notifications/initialized" });

class McpCommandStartError extends Schema.TaggedError<McpCommandStartError>()(
  "McpCommandStartError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "MCP command server failed to start.";
  }
}

export interface CommandTransport {
  readonly transport: Transport;
  /** Why the command could not start last time; undefined once it runs or before it was needed. */
  readonly startFailure: () => unknown;
}

export const makeCommandTransport = Effect.fn("McpCommandTransport.make")(function* (input: {
  readonly server: StdioServer;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly start: (push: Parameters<Connect>[0]) => Effect.Effect<Awaited<ReturnType<Connect>>>;
  readonly startupMs: number;
  /** Starts the process with the client and keeps it running. */
  readonly startWithSession: boolean;
  readonly directory: string;
  /** What the saved list depends on besides the command and its environment. */
  readonly key: ReadonlyArray<string | undefined>;
}) {
  const { server, environment, startupMs } = input;
  const { command } = server.transport;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(context);

  let failure: unknown;
  let startedAt: number | undefined;
  // The launcher's wrapper would only report that a missing command exited.
  const checkCommand = Effect.gen(function* () {
    if (!(yield* fs.exists(input.cwd))) return "ENOENT";
    const relative = !path.isAbsolute(command) && path.basename(command) !== command;
    if (relative || (yield* resolveCommandPath(command, { env: environment })) !== null) return;
    return path.isAbsolute(command) && (yield* fs.exists(command)) ? "EACCES" : "ENOENT";
  }).pipe(Effect.orElseSucceed(() => undefined));
  const connect: Connect = async (push) => {
    startedAt = undefined;
    const code = await runPromise(checkCommand);
    if (code !== undefined) {
      failure = Object.assign(new Error(`spawn ${command} ${code}`), { code });
      throw failure;
    }
    startedAt = await runPromise(Clock.currentTimeMillis);
    return runPromise(input.start(push));
  };
  const describeStart = Effect.gen(function* () {
    if (startedAt === undefined) return;
    const timedOut = (yield* Clock.currentTimeMillis) - startedAt >= startupMs;
    failure = new McpError(
      timedOut ? ErrorCode.RequestTimeout : ErrorCode.ConnectionClosed,
      timedOut ? "The command did not answer in time." : "The command exited.",
    );
  });

  const route = yield* Effect.acquireRelease(
    input.startWithSession
      ? makeStdioRoute(
          server,
          connect,
          undefined,
          () => NodeCrypto.randomUUID(),
          Effect.void,
          startupMs,
        )
      : openCatalogRoute({
          server,
          session: { authorizationHeader: "" },
          directory: input.directory,
          environment,
          key: input.key,
          connect,
          startupMs,
        }),
    (opened) => Effect.sync(opened.close),
  );

  let hello: Uint8Array | undefined;
  let session: string | undefined;
  let down = false;
  let lastUse = yield* Clock.currentTimeMillis;
  // A server that stops working keeps its tools listed, so a later call can try it again.
  const lists = new Map<string, unknown>();
  const reviving = yield* Semaphore.make(1);

  const greet = Effect.fnUntraced(function* (body: Uint8Array) {
    const response = yield* route.handle("POST", undefined, body);
    session = response.headers["mcp-session-id"];
    down = response.status !== 200 || session === undefined;
    if (down) yield* describeStart;
    else failure = undefined;
    return response;
  });
  const unavailable = () => down || route.failed();
  // The route keeps a failed start until its client reconnects, which this client never does.
  const revive = Effect.gen(function* () {
    if (!unavailable() || hello === undefined) return;
    yield* route.reset;
    yield* greet(hello);
    if (!down) yield* route.handle("POST", session, INITIALIZED);
  }).pipe(reviving.withPermits(1));

  const refuse = (id: string | number | undefined) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      error: { code: ErrorCode.ConnectionClosed, message: "The command server is not running." },
    });
  const post = Effect.fn("McpCommandTransport.post")(function* (body: Uint8Array) {
    lastUse = yield* Clock.currentTimeMillis;
    const message = Option.getOrUndefined(decodeRequest(new TextDecoder().decode(body)));
    if (message?.method === "initialize") {
      hello = body;
      const response = HttpServerResponse.toWeb(yield* greet(body), { context });
      return down ? yield* new McpCommandStartError({ cause: failure }) : response;
    }
    const isRequest = message?.method !== undefined && message.id !== undefined;
    const listing = message?.method !== undefined && message.method.endsWith("/list");
    if (isRequest && unavailable()) {
      const known = listing ? lists.get(message.method) : undefined;
      if (known !== undefined)
        return Response.json({ jsonrpc: "2.0", id: message.id, result: known });
      yield* revive;
      if (unavailable()) return refuse(message.id);
    }
    const response = HttpServerResponse.toWeb(yield* route.handle("POST", session, body), {
      context,
    });
    if (!isRequest) return response;
    if (route.failed()) {
      yield* describeStart;
      return refuse(message.id);
    }
    failure = undefined;
    if (listing) {
      const { result } = yield* decodeList(yield* Effect.promise(() => response.clone().text()));
      if (result !== undefined && result.nextCursor === undefined)
        lists.set(message.method, result);
    }
    return response;
  });

  if (!input.startWithSession) {
    yield* Effect.gen(function* () {
      yield* Effect.sleep(IDLE_CHECK);
      const now = yield* Clock.currentTimeMillis;
      if (route.busy()) lastUse = now;
      else if (now - lastUse >= Duration.toMillis(COMMAND_IDLE_LIMIT)) {
        lastUse = Infinity;
        route.rest();
      }
    }).pipe(Effect.forever, Effect.forkScoped);
  }

  // The address is never requested: `fetch` answers from the route in this process.
  const transport = new StreamableHTTPClientTransport(new URL("http://command.invalid/mcp"), {
    fetch: (_url, init) =>
      runPromise(
        init?.method === "POST"
          ? post(new TextEncoder().encode(String(init.body)))
          : route
              .handle(init?.method ?? "GET", session, undefined)
              .pipe(Effect.map((response) => HttpServerResponse.toWeb(response, { context }))),
        init?.signal ? { signal: init.signal } : {},
      ),
  }) as Transport;
  return { transport, startFailure: () => failure } satisfies CommandTransport;
});
