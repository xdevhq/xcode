import { expect } from "e2e";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { APP_DIR, XCODEAPP_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { start } from "./start-app.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./xcode.ts";

const HOST_DIR = `${XCODEAPP_HOME}-host`;
const HELPER_URL = `ws+unix://${HOST_DIR}/host.sock`;

/** `xcode-host serve` until the scope closes, ready once it prints that it listens. */
const serveHelper = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binary = path.join(APP_DIR, "native/xcode-host/target/release/xcode-host");
  // A checkout from before the terminal host has none; its server then owns the shells itself.
  if (!(yield* fs.exists(binary))) return;
  yield* fs.remove(HOST_DIR, { recursive: true, force: true });
  yield* fs.makeDirectory(HOST_DIR, { mode: 0o700 });
  const listening = yield* Deferred.make<void>();
  yield* start({
    cwd: APP_DIR,
    command: binary,
    args: ["serve", "--listen", HELPER_URL],
    env: {},
    onLine: (line) =>
      line.startsWith("listening ")
        ? Deferred.succeed(listening, undefined).pipe(Effect.asVoid)
        : Effect.void,
  });
  yield* Deferred.await(listening);
});

/** The second server on the external helper until the scope closes; `keepHome` restarts it. */
const serverOnHelper = (origin: string, keepHome: boolean) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      startSecondServer(origin, { env: { XCODEAPP_HELPER_URL: HELPER_URL }, keepHome }),
    ),
    (server) => Effect.promise(server.stop),
  ).pipe(Effect.flatMap((server) => Effect.promise(() => server.ready)));

type Client = Effect.Success<ReturnType<typeof rpcClient>>;
type OpenInput = Parameters<Client["terminal.open"]>[0];

/** The terminal's history once it contains `marker`. */
const historyWith = (client: Client, open: OpenInput, marker: string) =>
  Effect.promise(async () => {
    let history = "";
    await expect
      .poll(async () => {
        history = (await runPromise(client["terminal.open"](open))).history;
        return history;
      })
      .toContain(marker);
    return history;
  });

test(
  "A terminal keeps running across a server restart when the server uses an external host",
  WEB,
  async ({ app }) => {
    const origin = app.baseUrl ?? "";
    const second = makeState(SECOND_HOME);
    await runPromise(
      Effect.gen(function* () {
        yield* serveHelper;

        const { open, pid } = yield* Effect.gen(function* () {
          const { host } = yield* serverOnHelper(origin, false);
          const project = yield* Effect.promise(() => second.state.project("shell"));
          // A terminal needs no thread record; replay threads would add an unrelated harness.
          const threadId = "terminal-restart";
          const open = { threadId, terminalId: "default", cwd: project, cols: 80, rows: 24 };
          const client = yield* rpcClient(SECOND_HOME, host);
          const { pid } = yield* client["terminal.open"](open);
          // Split markers: the shell echoes what is typed, only the output joins them.
          yield* client["terminal.write"]({
            threadId,
            terminalId: "default",
            data: 'echo O""NE\n',
          });
          yield* historyWith(client, open, "ONE\r\n");
          return { open, pid };
        }).pipe(Effect.scoped);

        yield* Effect.gen(function* () {
          const { host } = yield* serverOnHelper(origin, true);
          const client = yield* rpcClient(SECOND_HOME, host);
          const reopened = yield* client["terminal.open"](open);
          expect(reopened.status).toBe("running");
          expect(reopened.pid).toBe(pid);
          yield* client["terminal.write"]({
            threadId: open.threadId,
            terminalId: open.terminalId,
            data: 'echo T""WO\n',
          });
          const history = yield* historyWith(client, open, "TWO\r\n");
          expect(history.split("ONE\r\n").length - 1).toBe(1);
          yield* client["terminal.close"]({ threadId: open.threadId });
        }).pipe(Effect.scoped);
      }).pipe(Effect.scoped),
    );
  },
);
