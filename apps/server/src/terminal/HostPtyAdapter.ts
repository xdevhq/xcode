// oxlint-disable effecttsgo/global-timers -- Runs outside an Effect runtime.
import type { XcodeHostSignal } from "@xcode/contracts";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as PtyAdapter from "@xcode/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HostConnection from "../host/HostConnection.ts";
import { HostRequestFailed, type HostLink, type HostSessionListener } from "../host/HostLink.ts";

const ADAPTER = "xcode-host";
const DRAIN_WINDOW_MS = 30_000;
const SIGNALS = new Set<string>(["SIGHUP", "SIGINT", "SIGTERM", "SIGKILL"]);
const isHostRequestFailed = Schema.is(HostRequestFailed);

export const HOST_STOPPED_NOTICE = "The terminal host stopped.";
export const HOST_RESTARTED_NOTICE = "The terminal host restarted; this shell ended.";
const OUTPUT_TRUNCATED_NOTICE = "[output truncated]";
export const RECONNECTING_MESSAGE = "Reconnecting to the terminal host…";

function notice(text: string): string {
  return `\r\n\u001b[2m${text}\u001b[22m\r\n`;
}

function hostSignal(signal: string | undefined): XcodeHostSignal {
  return signal !== undefined && SIGNALS.has(signal) ? (signal as XcodeHostSignal) : "SIGHUP";
}

function spawnEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/** Thrown by writes while an external helper is being reconnected. */
export class HostPtyReconnecting extends Schema.TaggedError<HostPtyReconnecting>()(
  "HostPtyReconnecting",
  {},
) {
  override get message(): string {
    return RECONNECTING_MESSAGE;
  }
}

/** A terminal living in `xcode-host`; its pid is the shell's. */
class HostPty implements PtyAdapter.PtyProcess {
  readonly pid: number;
  signalOwned?: NonNullable<PtyAdapter.PtyProcess["signalOwned"]>;
  awaitOwnedExit?: NonNullable<PtyAdapter.PtyProcess["awaitOwnedExit"]>;
  private link: HostLink | undefined;
  /** Keeps an exited session in the helper so a close can still drain what the shell left running. */
  private drainLink: HostLink | undefined;
  private unlisten: (() => void) | undefined;
  private readonly sessionId: number;
  private readonly instanceId: string;
  private readonly paced: boolean;
  private readonly external: boolean;
  private decoder = new TextDecoder("utf-8");
  private delivered: number;
  private acked: number;
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private readonly dataListeners = new Set<(data: string, offset: number) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private readonly connectionListeners = new Set<(state: PtyAdapter.PtyConnectionState) => void>();
  /** Output that arrives before anyone listens, held so the first listener misses nothing. */
  private early: Array<readonly [string, number]> | undefined = [];

  constructor(options: {
    readonly link: HostLink;
    readonly sessionId: number;
    readonly pid: number;
    readonly offset: number;
    readonly paced: boolean;
    readonly external: boolean;
    readonly onDetached: (pty: HostPty) => void;
  }) {
    this.link = options.link;
    this.sessionId = options.sessionId;
    this.instanceId = options.link.welcome.instanceId;
    this.pid = options.pid;
    this.delivered = options.offset;
    this.acked = options.offset;
    this.paced = options.paced;
    this.external = options.external;
    this.detached = options.onDetached;
    this.listenOn(options.link);
  }

  private readonly detached: (pty: HostPty) => void;

  get exited(): boolean {
    return this.exitEvent !== undefined;
  }

  private listenOn(link: HostLink): void {
    const listener: HostSessionListener = {
      output: (offset, data) => {
        // Bytes already handled before a reattach arrive again from the ring.
        const skip = Math.max(0, this.delivered - offset);
        if (skip >= data.length) return;
        this.delivered = offset + data.length;
        this.emit(this.decoder.decode(data.subarray(skip), { stream: true }));
        if (!this.paced) this.consumed();
      },
      truncated: () => this.emit(notice(OUTPUT_TRUNCATED_NOTICE)),
      exit: (exitCode, signal) => this.finish({ exitCode, signal }),
      disconnected: () => {
        this.link = undefined;
        this.unlisten = undefined;
        if (this.exitEvent) return;
        if (!this.external) {
          this.emit(notice(HOST_STOPPED_NOTICE));
          this.finish({ exitCode: 1, signal: null }, false);
          return;
        }
        for (const callback of this.connectionListeners) callback("reconnecting");
        this.detached(this);
      },
    };
    this.unlisten = link.listen(this.sessionId, listener);
  }

  /** Resumes on a new connection to an external helper. */
  reattach(link: HostLink): Promise<void> {
    if (this.exitEvent) return Promise.resolve();
    if (link.welcome.instanceId !== this.instanceId) {
      this.emit(notice(HOST_RESTARTED_NOTICE));
      this.finish({ exitCode: 1, signal: null }, false);
      return Promise.resolve();
    }
    const requestId = link.requestId();
    return link
      .request(
        { type: "attach", requestId, sessionId: this.sessionId, fromOffset: this.delivered },
        "attached",
      )
      .then(
        () => {
          this.link = link;
          this.acked = this.delivered;
          this.listenOn(link);
          for (const callback of this.connectionListeners) callback("resumed");
        },
        (error: unknown) => {
          if (isHostRequestFailed(error) && error.code === "disconnected") return;
          this.emit(notice(HOST_RESTARTED_NOTICE));
          this.finish({ exitCode: 1, signal: null }, false);
        },
      );
  }

  private emit(text: string): void {
    if (text.length === 0) return;
    if (this.early) {
      this.early.push([text, this.delivered]);
      return;
    }
    for (const callback of this.dataListeners) callback(text, this.delivered);
  }

  private finish(event: PtyAdapter.PtyExitEvent, release = true): void {
    if (this.exitEvent) return;
    this.emit(this.decoder.decode());
    this.exitEvent = event;
    this.unlisten?.();
    if (release && this.link && !this.link.closed) {
      if (this.awaitOwnedExit) {
        this.drainLink = this.link;
        setTimeout(() => this.release(), DRAIN_WINDOW_MS).unref();
      } else {
        this.link.send({ type: "release", sessionId: this.sessionId });
      }
    }
    this.link = undefined;
    if (this.early) return;
    for (const callback of this.exitListeners) callback(event);
    this.exitListeners.clear();
  }

  private release(): void {
    const link = this.drainLink;
    this.drainLink = undefined;
    if (link && !link.closed) link.send({ type: "release", sessionId: this.sessionId });
  }

  private live(): HostLink {
    if (this.link === undefined || this.link.closed) {
      if (this.exitEvent) throw new Error("The terminal has exited.");
      throw new HostPtyReconnecting();
    }
    return this.link;
  }

  write(data: string | Buffer): void {
    if (this.exitEvent) return;
    this.live().input(this.sessionId, typeof data === "string" ? Buffer.from(data, "utf8") : data);
  }

  resize(cols: number, rows: number): void {
    if (this.exitEvent) return;
    this.live().send({ type: "resize", sessionId: this.sessionId, cols, rows });
  }

  kill(signal?: string): void {
    if (this.exitEvent || this.link === undefined || this.link.closed) return;
    this.link.send({ type: "signal", sessionId: this.sessionId, signal: hostSignal(signal) });
  }

  consumed(): void {
    if (this.delivered === this.acked || this.link === undefined || this.link.closed) return;
    this.acked = this.delivered;
    this.link.send({ type: "ack", sessionId: this.sessionId, offset: this.delivered });
  }

  resume(): PtyAdapter.PtyResume {
    return { sessionId: this.sessionId, instanceId: this.instanceId, offset: this.acked };
  }

  onData(callback: (data: string, offset: number) => void): () => void {
    this.dataListeners.add(callback);
    this.flushEarly();
    return () => this.dataListeners.delete(callback);
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent && !this.early) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => this.exitListeners.delete(callback);
  }

  onConnection(callback: (state: PtyAdapter.PtyConnectionState) => void): () => void {
    this.connectionListeners.add(callback);
    return () => this.connectionListeners.delete(callback);
  }

  private flushEarly(): void {
    const early = this.early;
    if (!early) return;
    this.early = undefined;
    for (const [text, offset] of early) {
      for (const callback of this.dataListeners) callback(text, offset);
    }
    if (this.exitEvent) {
      for (const callback of this.exitListeners) callback(this.exitEvent);
      this.exitListeners.clear();
    }
  }

  ownedRequest(
    type: "signalOwned" | "awaitOwnedExit",
    signal?: "SIGHUP" | "SIGTERM" | "SIGKILL",
  ): Effect.Effect<void, PtyAdapter.PtyDrainError> {
    return Effect.tryPromise({
      try: async () => {
        const link = this.drainLink && !this.drainLink.closed ? this.drainLink : this.live();
        const requestId = link.requestId();
        return link.request(
          type === "signalOwned"
            ? {
                type,
                requestId,
                sessionId: this.sessionId,
                signal: signal ?? "SIGHUP",
              }
            : { type, requestId, sessionId: this.sessionId },
          "ownedResult",
        );
      },
      catch: (cause) => new PtyAdapter.PtyDrainError({ reason: "inspection-failed", cause }),
    }).pipe(
      // A wait that is given up still needs the session: the SIGKILL that follows goes through it.
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (type === "awaitOwnedExit" && !Exit.hasInterrupts(exit)) this.release();
        }),
      ),
      Effect.flatMap((result) =>
        result.error === null
          ? Effect.void
          : Effect.fail(new PtyAdapter.PtyDrainError({ reason: result.error })),
      ),
    );
  }
}

const spawnFailed = (shell: string | undefined, cause: unknown) =>
  new PtyAdapter.PtySpawnError({
    adapter: ADAPTER,
    ...(shell === undefined ? {} : { shell }),
    cause: isHostRequestFailed(cause) ? new Error(cause.reason) : cause,
  });

const make = Effect.fn("HostPtyAdapter.make")(function* () {
  const host = yield* HostConnection.HostConnection;
  const platform = yield* HostProcess.Platform;
  const external = host.mode === "external";
  const detached = new Set<HostPty>();

  const register = (
    link: HostLink,
    sessionId: number,
    pid: number,
    offset: number,
    paced: boolean,
  ) => {
    const pty = new HostPty({
      link,
      sessionId,
      pid,
      offset,
      paced,
      external,
      onDetached: (session) => detached.add(session),
    });
    if (platform === "linux") {
      pty.signalOwned = (signal) => pty.ownedRequest("signalOwned", signal);
      pty.awaitOwnedExit = pty.ownedRequest("awaitOwnedExit");
    }
    return pty;
  };

  if (external) {
    yield* host.links.pipe(
      Stream.runForEach((link) =>
        Effect.promise(() => {
          const waiting = [...detached];
          detached.clear();
          return Promise.all(waiting.map((pty) => pty.reattach(link)));
        }),
      ),
      Effect.forkScoped,
    );
  }

  const spawn: PtyAdapter.PtyAdapter["Service"]["spawn"] = Effect.fn("HostPtyAdapter.spawn")(
    function* (input) {
      const link = yield* host.link.pipe(
        Effect.mapError((error) => spawnFailed(input.shell, error)),
      );
      const requestId = link.requestId();
      const spawned = yield* Effect.tryPromise({
        try: () =>
          link.request(
            {
              type: "spawn",
              requestId,
              shell: input.shell,
              args: input.args ?? [],
              cwd: input.cwd,
              cols: input.cols,
              rows: input.rows,
              env: spawnEnv(input.env),
            },
            "spawned",
          ),
        catch: (cause) => spawnFailed(input.shell, cause),
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            link.forget(requestId);
            if (!link.closed) link.send({ type: "cancelSpawn", requestId });
          }),
        ),
      );
      return register(link, spawned.sessionId, spawned.pid, 0, input.pacedOutput === true);
    },
  );

  const attach: NonNullable<PtyAdapter.PtyAdapter["Service"]["attach"]> = Effect.fn(
    "HostPtyAdapter.attach",
  )(function* (resume, options) {
    const link = yield* host.link.pipe(Effect.mapError((error) => spawnFailed(undefined, error)));
    if (link.welcome.instanceId !== resume.instanceId) {
      return yield* spawnFailed(undefined, new Error(HOST_RESTARTED_NOTICE));
    }
    const requestId = link.requestId();
    const attached = yield* Effect.tryPromise({
      try: () =>
        link.request(
          { type: "attach", requestId, sessionId: resume.sessionId, fromOffset: resume.offset },
          "attached",
        ),
      catch: (cause) => spawnFailed(undefined, cause),
    });
    return register(
      link,
      attached.sessionId,
      attached.pid,
      resume.offset,
      options?.pacedOutput === true,
    );
  });

  return PtyAdapter.PtyAdapter.of({ spawn, ...(external ? { attach } : {}) });
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make());
