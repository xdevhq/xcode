import type {
  MessageId,
  ModelSelection,
  OrchestrationV2HarnessThread,
  HarnessApprovalDecision,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  HarnessUserInputAnswers,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@xcode/contracts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";

interface CallViewBase {
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
  readonly threadId: ThreadId;
}

interface OpenSessionCallView extends CallViewBase {
  readonly harnessSessionId: HarnessSessionId;
  readonly model: string;
  readonly cwd: string | null;
}

interface EnsureThreadCallView extends CallViewBase {}

interface NativeTurnKeptCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly nativeTurnId: string;
}

interface ResumeThreadCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly nativeThreadId: string | undefined;
}

interface ResumeTurnCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
}

export interface StartTurnCallView extends CallViewBase {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<string>;
  readonly model: string;
  readonly cwd: string | null;
  readonly harnessThreadId: HarnessThreadId;
  readonly pendingBackgroundTaskIds: ReadonlyArray<string>;
  readonly raw: HarnessAdapter.HarnessAdapterTurnInput;
}

/** A native compaction request; `text` is the `/compact` message that asked for it. */
export interface CompactThreadCallView extends CallViewBase {
  readonly runId: RunId;
  readonly text: string;
  readonly harnessThreadId: HarnessThreadId;
}

export interface SteerTurnCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly harnessTurnId: HarnessTurnId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly requeuedIfUnread: boolean;
  readonly delegatedCompletion: boolean;
  readonly raw: HarnessAdapter.HarnessAdapterSteerInput;
}

export interface InterruptTurnCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly harnessTurnId: HarnessTurnId;
  readonly requestRuntimeRestart: boolean | undefined;
  readonly raw: HarnessAdapter.HarnessAdapterInterruptInput;
}

export interface RespondToRuntimeRequestCallView extends CallViewBase {
  readonly requestId: RuntimeRequestId;
  readonly decision: HarnessApprovalDecision | undefined;
  readonly feedback: string | undefined;
  readonly answers: HarnessUserInputAnswers | undefined;
}

export interface RollbackThreadCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly target: HarnessAdapter.HarnessAdapterRollbackTarget;
  readonly turnCount: number;
}

export interface ApplyModelSelectionCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly modelSelection: ModelSelection;
  readonly model: string;
}

export interface ApplyThreadTitleCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly title: string;
}

/** `threadId` is the fork's target thread. */
export interface ForkThreadCallView extends CallViewBase {
  readonly sourceHarnessThreadId: HarnessThreadId;
  readonly sourceTurnOrdinal: number | undefined;
  readonly sourceTurnOrdinals: ReadonlyArray<number>;
}

export interface StopSubagentCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly nativeTaskId: string;
}

export interface UnloadThreadCallView extends CallViewBase {
  readonly harnessThreadId: HarnessThreadId;
  readonly archive: boolean | undefined;
}

/** Per operation: what the story sees of a call, and what it may answer it with (`never` = nothing). */
export interface HarnessOpSpec {
  readonly openSession: { readonly view: OpenSessionCallView; readonly reply: never };
  readonly ensureThread: { readonly view: EnsureThreadCallView; readonly reply: never };
  readonly resumeThread: { readonly view: ResumeThreadCallView; readonly reply: never };
  readonly nativeTurnKept: { readonly view: NativeTurnKeptCallView; readonly reply: boolean };
  readonly resumeTurn: { readonly view: ResumeTurnCallView; readonly reply: never };
  readonly startTurn: { readonly view: StartTurnCallView; readonly reply: never };
  readonly compactThread: { readonly view: CompactThreadCallView; readonly reply: never };
  readonly steerTurn: { readonly view: SteerTurnCallView; readonly reply: never };
  readonly interruptTurn: { readonly view: InterruptTurnCallView; readonly reply: never };
  readonly respondToRuntimeRequest: {
    readonly view: RespondToRuntimeRequestCallView;
    readonly reply: never;
  };
  readonly rollbackThread: {
    readonly view: RollbackThreadCallView;
    readonly reply: HarnessAdapter.HarnessAdapterThreadSnapshot;
  };
  readonly applyModelSelection: {
    readonly view: ApplyModelSelectionCallView;
    readonly reply: never;
  };
  readonly applyThreadTitle: { readonly view: ApplyThreadTitleCallView; readonly reply: never };
  readonly forkThread: {
    readonly view: ForkThreadCallView;
    readonly reply: OrchestrationV2HarnessThread;
  };
  readonly stopSubagent: {
    readonly view: StopSubagentCallView;
    readonly reply: HarnessAdapter.HarnessAdapterSubagentOutcome;
  };
  readonly unloadThread: { readonly view: UnloadThreadCallView; readonly reply: never };
}

export type HarnessOpName = keyof HarnessOpSpec;
export type CallView<Name extends HarnessOpName> = HarnessOpSpec[Name]["view"];
export type CallReply<Name extends HarnessOpName> = HarnessOpSpec[Name]["reply"];

export interface HarnessOp<
  Name extends HarnessOpName = HarnessOpName,
  View = CallView<Name>,
  Success = CallReply<Name>,
  Error = HarnessAdapter.HarnessAdapterError,
> {
  readonly _tag: "HarnessOp";
  readonly op: Name;
  /** Unset matches a call on any provider instance. */
  readonly instanceId?: HarnessInstanceId;
  /** Names one call so it can be answered out of order; see `Story.tag`. */
  readonly tag?: string;
  readonly "~view"?: View;
  readonly "~success"?: Success;
  readonly "~error"?: Error;
}

export type HarnessOps = { readonly [Name in HarnessOpName]: HarnessOp<Name> };

export const makeHarnessOps = (instanceId?: HarnessInstanceId): HarnessOps => {
  const op = <Name extends HarnessOpName>(name: Name): HarnessOp<Name> => ({
    _tag: "HarnessOp",
    op: name,
    ...(instanceId === undefined ? {} : { instanceId }),
  });
  return {
    openSession: op("openSession"),
    ensureThread: op("ensureThread"),
    resumeThread: op("resumeThread"),
    nativeTurnKept: op("nativeTurnKept"),
    resumeTurn: op("resumeTurn"),
    startTurn: op("startTurn"),
    compactThread: op("compactThread"),
    steerTurn: op("steerTurn"),
    interruptTurn: op("interruptTurn"),
    respondToRuntimeRequest: op("respondToRuntimeRequest"),
    rollbackThread: op("rollbackThread"),
    applyModelSelection: op("applyModelSelection"),
    applyThreadTitle: op("applyThreadTitle"),
    forkThread: op("forkThread"),
    stopSubagent: op("stopSubagent"),
    unloadThread: op("unloadThread"),
  };
};

export const describeOp = (op: HarnessOp): string =>
  `${op.tag === undefined ? "" : `"${op.tag}" `}${op.instanceId ?? "Provider"}.${op.op}`;

export const steerError =
  (cause: string) =>
  (call: SteerTurnCallView): HarnessAdapter.HarnessAdapterSteerRunError =>
    new HarnessAdapter.HarnessAdapterSteerRunError({
      driver: call.driver,
      harnessThreadId: call.harnessThreadId,
      harnessTurnId: call.harnessTurnId,
      cause,
    });

export const rollbackError =
  (cause: string) =>
  (call: RollbackThreadCallView): HarnessAdapter.HarnessAdapterRollbackThreadError =>
    new HarnessAdapter.HarnessAdapterRollbackThreadError({
      driver: call.driver,
      harnessThreadId: call.harnessThreadId,
      cause,
    });

export const steerDeclined =
  () =>
  (call: SteerTurnCallView): HarnessAdapter.HarnessAdapterSteerDeclinedError =>
    new HarnessAdapter.HarnessAdapterSteerDeclinedError({
      driver: call.driver,
      harnessThreadId: call.harnessThreadId,
      harnessTurnId: call.harnessTurnId,
    });

/** `cause` may be the native error, such as a request the provider rejected. */
export const startError =
  (cause: unknown, options: { readonly refusedBeforePrompt?: boolean } = {}) =>
  (call: StartTurnCallView): HarnessAdapter.HarnessAdapterTurnStartError =>
    new HarnessAdapter.HarnessAdapterTurnStartError({
      driver: call.driver,
      threadId: call.threadId,
      harnessThreadId: call.harnessThreadId,
      runId: call.runId,
      cause,
      ...(options.refusedBeforePrompt === undefined
        ? {}
        : { refusedBeforePrompt: options.refusedBeforePrompt }),
    });

export const interruptError =
  (cause: string) =>
  (call: InterruptTurnCallView): HarnessAdapter.HarnessAdapterInterruptError =>
    new HarnessAdapter.HarnessAdapterInterruptError({
      driver: call.driver,
      harnessThreadId: call.harnessThreadId,
      harnessTurnId: call.harnessTurnId,
      cause,
    });

export const openSessionError =
  (cause: unknown) =>
  (call: OpenSessionCallView): HarnessAdapter.HarnessAdapterOpenSessionError =>
    new HarnessAdapter.HarnessAdapterOpenSessionError({
      driver: call.driver,
      harnessSessionId: call.harnessSessionId,
      cause,
    });

export const ensureThreadError =
  (cause: unknown) =>
  (call: EnsureThreadCallView): HarnessAdapter.HarnessAdapterEnsureThreadError =>
    new HarnessAdapter.HarnessAdapterEnsureThreadError({
      driver: call.driver,
      threadId: call.threadId,
      cause,
    });

export const forkError =
  (cause: string) =>
  (call: ForkThreadCallView): HarnessAdapter.HarnessAdapterForkThreadError =>
    new HarnessAdapter.HarnessAdapterForkThreadError({
      driver: call.driver,
      harnessThreadId: call.sourceHarnessThreadId,
      cause,
    });
