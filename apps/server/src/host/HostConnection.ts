// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The helper is a raw Node process with callback streams.
// ws needs the helper's raw stdio streams as one Duplex, so the child is a Node process.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import type { XcodeHostWelcome } from "@xcode/contracts";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import type { HostAddress } from "./HostAddress.ts";
import * as HostBinary from "./HostBinary.ts";
import { HostHandshakeFailed, HostLink } from "./HostLink.ts";

const HANDSHAKE_TIMEOUT_MS = 5_000;
const LINK_WAIT = Duration.seconds(10);
const CHILD_EXIT_GRACE_MS = 2_000;
const INITIAL_RETRY_DELAY = Duration.millis(500);
const MAX_RETRY_DELAY = Duration.seconds(10);
const FAILURE_WINDOW_MS = 60_000;
const MAX_CHILD_FAILURES_PER_WINDOW = 5;
const STDERR_TAIL_BYTES = 4_096;

export class HostUnavailable extends Schema.TaggedError<HostUnavailable>()("HostUnavailable", {
  address: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return this.address === "child"
      ? `The terminal host is not running: ${this.reason}`
      : `The terminal host at ${this.address} is not available: ${this.reason}`;
  }
}

export type HostState =
  | { readonly status: "starting" }
  | { readonly status: "connected"; readonly link: HostLink }
  | {
      readonly status: "down";
      readonly reason: string;
      /** False after a failure retrying cannot fix, until `retry`. */
      readonly retrying: boolean;
    };

export interface HostHealth {
  readonly mode: "child" | "external";
  readonly address: string;
  readonly status: HostState["status"];
  readonly welcome: Option.Option<XcodeHostWelcome>;
  readonly lastError: Option.Option<string>;
  readonly restartCount: number;
}

export class HostConnection extends Context.Service<
  HostConnection,
  {
    readonly mode: "child" | "external";
    /** `child`, or the `XCODEAPP_HELPER_URL` being connected to. */
    readonly address: string;
    /** The live link; waits for one being opened and asks a stopped supervisor to try again. */
    readonly link: Effect.Effect<HostLink, HostUnavailable>;
    readonly current: Effect.Effect<Option.Option<HostLink>>;
    /** Each link once its `welcome` arrived, starting with the current one. */
    readonly links: Stream.Stream<HostLink>;
    readonly state: Stream.Stream<HostState>;
    readonly health: Effect.Effect<HostHealth>;
    /** Starts a new attempt now; false when a link is already up or being opened. */
    readonly retry: Effect.Effect<boolean>;
  }
>()("xcode/host/HostConnection") {}

interface Opened {
  readonly link: HostLink;
  /** Ends the helper in child mode; external helpers keep running. */
  readonly release: () => Promise<void>;
}

class OpenFailed extends Schema.TaggedError<OpenFailed>()("OpenFailed", {
  reason: Schema.String,
  retry: Schema.Boolean,
}) {
  override get message(): string {
    return this.reason;
  }
}

const isOpenFailed = Schema.is(OpenFailed);
const isHandshakeFailed = Schema.is(HostHandshakeFailed);

function randomToken(): string {
  return NodeCrypto.randomBytes(32).toString("hex");
}

function openChild(
  binary: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  homeKey: string,
): Promise<Opened> {
  const token = randomToken();
  const child = NodeChildProcess.spawn(binary, [], {
    cwd,
    env: { ...env, XCODEAPP_HOST_TOKEN: token },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
  });
  const exited = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("exit", (code, signal) =>
      resolve(
        `xcode-host exited (${signal ?? `code ${code}`})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
      ),
    );
  });
  const release = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // Stdin EOF makes the helper end its shells and exit.
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_EXIT_GRACE_MS);
    await exited;
    clearTimeout(timer);
  };
  const stream = NodeStream.Duplex.from({
    readable: child.stdout,
    writable: child.stdin,
  });
  stream.on("error", () => {});
  return Promise.race([
    HostLink.open({ stream, token, homeKey, timeoutMs: HANDSHAKE_TIMEOUT_MS }),
    exited.then((reason) => Promise.reject(new OpenFailed({ reason: reason, retry: true }))),
  ]).then(
    (link) => {
      void exited.then((reason) => {
        if (!link.closed) link.close();
        void reason;
      });
      return { link, release };
    },
    async (error: unknown) => {
      await release();
      throw isHandshakeFailed(error)
        ? new OpenFailed({ reason: error.message, retry: error.retry })
        : error;
    },
  );
}

function connectExternal(address: HostAddress, token: string, homeKey: string): Promise<Opened> {
  return new Promise<NodeNet.Socket>((resolve, reject) => {
    const socket = NodeNet.connect({ path: address.path });
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      reject(
        new OpenFailed({
          reason:
            error.code === "ENOENT" || error.code === "ECONNREFUSED"
              ? "the helper is not running"
              : error.message,
          retry: true,
        }),
      ),
    );
  }).then((socket) =>
    HostLink.open({
      stream: socket,
      token,
      homeKey,
      timeoutMs: HANDSHAKE_TIMEOUT_MS,
    }).then(
      (link) => ({ link, release: async () => link.close() }),
      (error: unknown) => {
        socket.destroy();
        throw isHandshakeFailed(error)
          ? new OpenFailed({ reason: error.message, retry: error.retry })
          : error;
      },
    ),
  );
}

function externalTokenPath(address: HostAddress, localAppData: string | undefined): string {
  if (address.kind === "unix") return `${address.path}.token`;
  const name = address.path.slice(address.path.lastIndexOf("\\") + 1);
  return `${localAppData ?? ""}\\xcode\\host\\${name}.token`;
}

function retryDelay(attempt: number): Duration.Duration {
  return Duration.min(Duration.times(INITIAL_RETRY_DELAY, 2 ** attempt), MAX_RETRY_DELAY);
}

export const make = Effect.fn("host.hostConnection.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const binary = yield* HostBinary.HostBinary;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const external = config.helperAddress;
  const mode = external === undefined ? ("child" as const) : ("external" as const);
  const address = external?.url ?? "child";
  const home = yield* fileSystem
    .realPath(config.baseDir)
    .pipe(Effect.orElseSucceed(() => path.resolve(config.baseDir)));
  const homeKey = NodeCrypto.createHash("sha256").update(home).digest("hex");

  const state = yield* SubscriptionRef.make<HostState>({ status: "starting" });
  const meta = {
    welcome: Option.none<XcodeHostWelcome>(),
    lastError: Option.none<string>(),
  };
  let restartCount = 0;
  const retryRequests = yield* Queue.sliding<void>(1);

  const open = Effect.gen(function* () {
    if (external === undefined) {
      const executable = yield* binary.resolve.pipe(
        Effect.mapError((error) => new OpenFailed({ reason: error.message, retry: false })),
      );
      return yield* Effect.tryPromise({
        try: () => openChild(executable, config.cwd, environment, homeKey),
        catch: (error) =>
          isOpenFailed(error) ? error : new OpenFailed({ reason: String(error), retry: true }),
      });
    }
    const tokenFile = externalTokenPath(external, environment.LOCALAPPDATA);
    const token = yield* fileSystem.readFileString(tokenFile).pipe(
      Effect.map((text) => text.trim()),
      Effect.mapError(() => new OpenFailed({ reason: "the helper is not running", retry: true })),
    );
    return yield* Effect.tryPromise({
      try: () => connectExternal(external, token, homeKey),
      catch: (error) =>
        isOpenFailed(error) ? error : new OpenFailed({ reason: String(error), retry: true }),
    });
  });

  const awaitClose = (link: HostLink) =>
    Effect.callback<string>((resume) => {
      const off = link.onClose((reason) => resume(Effect.succeed(reason)));
      return Effect.sync(off);
    });

  const setDown = Effect.fn("HostConnection.setDown")(function* (
    reason: string,
    retrying: boolean,
  ) {
    meta.lastError = Option.some(reason);
    yield* SubscriptionRef.set(state, { status: "down", reason, retrying });
  });

  const waitForRetry = (delay: Duration.Duration | undefined) =>
    delay === undefined
      ? Queue.take(retryRequests).pipe(Effect.as(true))
      : Queue.take(retryRequests).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: delay,
            orElse: () => Effect.succeed(false),
          }),
        );

  yield* Effect.gen(function* () {
    let failures: ReadonlyArray<number> = [];
    let attempt = 0;
    while (true) {
      yield* SubscriptionRef.set(state, { status: "starting" });
      const opened = yield* Effect.result(open);
      let retrying = true;
      if (opened._tag === "Success") {
        const { link, release } = opened.success;
        meta.welcome = Option.some(link.welcome);
        meta.lastError = Option.none();
        attempt = 0;
        const reason = yield* SubscriptionRef.set(state, {
          status: "connected",
          link,
        }).pipe(
          Effect.andThen(awaitClose(link)),
          Effect.onInterrupt(() => Effect.promise(release)),
        );
        yield* Effect.promise(release);
        restartCount += 1;
        yield* setDown(mode === "child" ? `The terminal host stopped: ${reason}` : reason, true);
      } else {
        retrying = opened.failure.retry;
        yield* setDown(opened.failure.message, retrying);
        yield* Effect.logWarning("terminal host unavailable", {
          address,
          reason: opened.failure.message,
        });
      }
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      failures = [...failures.filter((at) => now - at <= FAILURE_WINDOW_MS), now];
      // A crashing child helper waits for a manual retry or a terminal that needs it;
      // an external helper may simply not be started yet, so keep trying.
      if (mode === "child" && failures.length >= MAX_CHILD_FAILURES_PER_WINDOW) retrying = false;
      if (!retrying) {
        const current = yield* SubscriptionRef.get(state);
        if (current.status === "down") {
          yield* SubscriptionRef.set(state, { ...current, retrying: false });
        }
      }
      const manual = yield* waitForRetry(retrying ? retryDelay(attempt) : undefined);
      if (manual || !retrying) {
        failures = [];
        attempt = 0;
      } else {
        attempt += 1;
      }
    }
  }).pipe(Effect.forkScoped);

  const currentLink = SubscriptionRef.get(state).pipe(
    Effect.map((current) =>
      current.status === "connected" && !current.link.closed
        ? Option.some(current.link)
        : Option.none<HostLink>(),
    ),
  );

  const retry = SubscriptionRef.get(state).pipe(
    Effect.flatMap((current) =>
      current.status === "down"
        ? Queue.offer(retryRequests, undefined).pipe(Effect.as(true))
        : Effect.succeed(false),
    ),
  );

  const link: HostConnection["Service"]["link"] = Effect.gen(function* () {
    const live = yield* currentLink;
    if (Option.isSome(live)) return live.value;
    yield* retry;
    // Skip the failure that made us ask, and report the attempt the retry started.
    const next = yield* SubscriptionRef.changes(state).pipe(
      Stream.dropWhile((current) => current.status === "down"),
      Stream.filter(
        (current): current is Extract<HostState, { status: "connected" | "down" }> =>
          current.status !== "starting",
      ),
      Stream.take(1),
      Stream.runHead,
      Effect.timeoutOption(LINK_WAIT),
      Effect.map(Option.flatten),
    );
    if (Option.isSome(next) && next.value.status === "connected" && !next.value.link.closed) {
      return next.value.link;
    }
    return yield* new HostUnavailable({
      address,
      reason: Option.getOrElse(meta.lastError, () => "no answer"),
    });
  });

  const links = SubscriptionRef.changes(state).pipe(
    Stream.filter(
      (current): current is Extract<HostState, { status: "connected" }> =>
        current.status === "connected",
    ),
    Stream.map((current) => current.link),
    Stream.changes,
  );

  return HostConnection.of({
    mode,
    address,
    link,
    current: currentLink,
    links,
    state: SubscriptionRef.changes(state),
    health: SubscriptionRef.get(state).pipe(
      Effect.map((current) => ({
        mode,
        address,
        status: current.status,
        welcome: meta.welcome,
        lastError: meta.lastError,
        restartCount,
      })),
    ),
    retry,
  });
});

export const layer = Layer.effect(HostConnection, make()).pipe(Layer.provide(HostBinary.layer));
