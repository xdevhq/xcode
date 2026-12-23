import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class PtySpawnError extends Schema.TaggedError<PtySpawnError>()("PtySpawnError", {
  adapter: Schema.String,
  shell: Schema.optional(Schema.String),
  attemptedShells: Schema.optional(Schema.Array(Schema.String)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const shell = this.shell === undefined ? "" : ` '${this.shell}'`;
    const attemptedShells =
      this.attemptedShells === undefined || this.attemptedShells.length === 0
        ? ""
        : ` Tried shells: ${this.attemptedShells.join(", ")}.`;
    return `Failed to spawn PTY process${shell} with ${this.adapter}.${attemptedShells}`;
  }
}

export class PtyDrainError extends Schema.TaggedError<PtyDrainError>()("PtyDrainError", {
  reason: Schema.Literals([
    "unsupported",
    "ownership-changed",
    "inspection-failed",
    "signal-failed",
    "deadline",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not prove owned terminal processes drained (${this.reason})`;
  }
}

export interface PtyExitEvent {
  exitCode: number;
  signal: number | null;
}

/** What a PTY receives for client terminal input, whose `binary` data is one byte per code unit. */
export function ptyInput(data: string, binary: boolean | undefined): string | Buffer {
  return binary ? Buffer.from(data, "latin1") : data;
}

/** Where a terminal kept by an external `xcode-host` can be picked up again. */
export interface PtyResume {
  readonly sessionId: number;
  readonly instanceId: string;
  /** End of the output already handled. */
  readonly offset: number;
}

export type PtyConnectionState = "reconnecting" | "resumed";

export interface PtyProcess {
  readonly pid: number;
  /** Path of the terminal device the shell reads, where the host has one. */
  readonly device?: string | undefined;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  /** Captured spawn ownership, including ordinary foreground/background jobs. */
  readonly signalOwned?: (
    signal: "SIGHUP" | "SIGTERM" | "SIGKILL",
  ) => Effect.Effect<void, PtyDrainError>;
  readonly awaitOwnedExit?: Effect.Effect<void, PtyDrainError>;
  /** `offset` (host terminals only) is where this chunk ends in the session's output. */
  onData(callback: (data: string, offset?: number) => void): () => void;
  onExit(callback: (event: PtyExitEvent) => void): () => void;
  /** With `pacedOutput`: all output delivered so far is handled, so more may come. */
  consumed?(): void;
  /** Present when the terminal can outlive this server. */
  resume?(): PtyResume;
  onConnection?(callback: (state: PtyConnectionState) => void): () => void;
}

export interface PtySpawnInput {
  shell: string;
  args?: string[];
  cwd: string;
  cols: number;
  rows: number;
  env: NodeJS.ProcessEnv;
  /** The caller acknowledges output with `consumed`; otherwise delivery acknowledges it. */
  pacedOutput?: boolean;
}

export class PtyAdapter extends Context.Service<
  PtyAdapter,
  {
    readonly spawn: (input: PtySpawnInput) => Effect.Effect<PtyProcess, PtySpawnError>;
    /** Picks up a terminal an earlier server started; fails when it is gone. */
    readonly attach?: (
      resume: PtyResume,
      options?: { readonly pacedOutput?: boolean },
    ) => Effect.Effect<PtyProcess, PtySpawnError>;
  }
>()("@xcode/shared/PtyAdapter") {}
