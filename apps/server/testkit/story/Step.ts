import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@xcode/contracts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as HarnessSessionManager from "../../src/orchestration-v2/HarnessSessionManager.ts";
import type * as ProjectionStore from "../../src/orchestration-v2/ProjectionStore.ts";
import type * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import type { CallMatcher, CallOutcome, Calls } from "./Calls.ts";
import { summarize } from "./Match.ts";
import { type HarnessEventBuilder, HarnessEvents } from "./HarnessEvents.ts";
import type { StepFailed } from "./Report.ts";
import {
  type CallReply,
  type CallView,
  makeHarnessOps,
  type HarnessOp,
  type HarnessOpName,
  type HarnessOps,
} from "./HarnessOps.ts";
import { type CommandBuilder, Thread } from "./ThreadCommands.ts";

export type RunStatusSpec = OrchestrationV2Run["status"] | `${OrchestrationV2Run["status"]}:held`;

export type RejectionTag = Orchestrator.OrchestratorV2Error["_tag"];

/** What a story lends a service built on the orchestrator, such as chat replies. */
export type StoryServices =
  | HarnessSessionManager.HarnessSessionManagerV2
  | Orchestrator.OrchestratorV2
  | ProjectionStore.ProjectionStoreV2
  | SqlClient.SqlClient;

export type Step =
  | {
      readonly _tag: "When";
      readonly commands: ReadonlyArray<CommandBuilder>;
      readonly beforeEffects?: HarnessEventBuilder;
    }
  | { readonly _tag: "Rejected"; readonly errorTag: RejectionTag; readonly message?: RegExp }
  | { readonly _tag: "Call"; readonly op: HarnessOp; readonly args?: unknown }
  | {
      readonly _tag: "Answer";
      readonly op: HarnessOp;
      readonly summary: string;
      readonly answer: (calls: Calls) => Effect.Effect<void, StepFailed>;
    }
  | { readonly _tag: "Emit"; readonly event: HarnessEventBuilder }
  | {
      readonly _tag: "Projection";
      readonly threadId: ThreadId;
      readonly check: (projection: OrchestrationV2ThreadProjection) => void;
    }
  | {
      readonly _tag: "Shell";
      readonly threadId: ThreadId;
      readonly check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void;
    }
  | {
      readonly _tag: "Events";
      readonly threadId: ThreadId;
      readonly check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void;
    }
  | {
      readonly _tag: "Runs";
      readonly threadId: ThreadId;
      readonly expected: ReadonlyArray<RunStatusSpec>;
    }
  | { readonly _tag: "Absent"; readonly threadId: ThreadId }
  | {
      readonly _tag: "BrowserFocus";
      readonly threadId: ThreadId;
      readonly expected: boolean;
    }
  | { readonly _tag: "ResumeQueuedRuns" }
  | {
      readonly _tag: "Use";
      readonly label: string;
      readonly effect: Effect.Effect<void, never, StoryServices | Scope.Scope>;
    }
  | { readonly _tag: "FailWrites"; readonly failing: boolean | "refused" }
  | { readonly _tag: "Advance"; readonly by: Duration.Input }
  | {
      readonly _tag: "Reconcile";
      readonly trigger: "startup" | "shutdown";
      readonly abortInFlightCalls: boolean;
    };

/** Story steps may be grouped; the runner flattens groups so reports point at the inner step. */
export type Steps = Step | ReadonlyArray<Step>;

/** Operation tokens that match a call on any provider instance. */
export const anyHarness = makeHarnessOps();

export const when = (...commands: readonly [CommandBuilder, ...Array<CommandBuilder>]): Step => ({
  _tag: "When",
  commands,
});

/** Emits `event` after `command` commits and before any effect it queued, such as a turn start, runs. */
export const whenBeforeEffects = (command: CommandBuilder, event: HarnessEventBuilder): Step => ({
  _tag: "When",
  commands: [command],
  beforeEffects: event,
});

/** Dispatch errors only differ by cause, so they need a message pattern. */
export function rejected(errorTag: "OrchestratorDispatchError", message: RegExp): Step;
export function rejected(
  errorTag: Exclude<RejectionTag, "OrchestratorDispatchError">,
  message?: RegExp,
): Step;
export function rejected(errorTag: RejectionTag, message?: RegExp): Step {
  return { _tag: "Rejected", errorTag, ...(message === undefined ? {} : { message }) };
}

/** Checks that an unchecked pending call matches; only checked calls can be answered. */
export const call = <Name extends HarnessOpName>(
  op: HarnessOp<Name>,
  args?: CallMatcher<Name>,
): Step => ({ _tag: "Call", op, ...(args === undefined ? {} : { args }) });

/** Names one call of `op`, for answering concurrent calls out of order. */
export const tag = <Name extends HarnessOpName>(
  name: string,
  op: HarnessOp<Name>,
): HarnessOp<Name> => ({ ...op, tag: name });

const answer = <Name extends HarnessOpName>(
  op: HarnessOp<Name>,
  summary: string,
  outcome: CallOutcome<Name>,
): Step => ({ _tag: "Answer", op, summary, answer: (calls) => calls.answer(op, outcome) });

export const succeed = <Name extends HarnessOpName>(
  op: HarnessOp<Name>,
  reply?: CallReply<Name>,
): Step => answer(op, reply === undefined ? "ok" : summarize(reply), () => Exit.succeed(reply));

export const fail = <Name extends HarnessOpName>(
  op: HarnessOp<Name>,
  error:
    | HarnessAdapter.HarnessAdapterError
    | ((call: CallView<Name>) => HarnessAdapter.HarnessAdapterError),
): Step =>
  answer(op, "fail", (view) => Exit.fail(typeof error === "function" ? error(view) : error));

export const emit = (event: HarnessEventBuilder): Step => ({ _tag: "Emit", event });

export const projection = (
  threadId: ThreadId,
  check: (projection: OrchestrationV2ThreadProjection) => void,
): Step => ({ _tag: "Projection", threadId, check });

/** What the active shell index says about a thread, or null when the index omits it. */
export type ShellIndexView = { readonly mayBeLive: boolean };

/** The thread's shell row as thread lists read it from storage, with its active index entry. */
export const shell = (
  threadId: ThreadId,
  check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void,
): Step => ({ _tag: "Shell", threadId, check });

export const events = (
  threadId: ThreadId,
  check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void,
): Step => ({ _tag: "Events", threadId, check });

export const runs = (threadId: ThreadId, expected: ReadonlyArray<RunStatusSpec>): Step => ({
  _tag: "Runs",
  threadId,
  expected,
});

export const absent = (threadId: ThreadId): Step => ({ _tag: "Absent", threadId });

export const browserFocus = (threadId: ThreadId, expected: boolean): Step => ({
  _tag: "BrowserFocus",
  threadId,
  expected,
});

export const resumeQueuedRuns = (): Step => ({ _tag: "ResumeQueuedRuns" });

/** Runs `effect` against the story's own runtime, then settles what it dispatched. */
export const use = (
  label: string,
  effect: Effect.Effect<void, never, StoryServices | Scope.Scope>,
): Step => ({ _tag: "Use", label, effect });
/** While `failing`, every event write fails with SQLITE_FULL, or with a constraint when "refused". */
export const failWrites = (failing: boolean | "refused"): Step => ({ _tag: "FailWrites", failing });

export const advance = (by: Duration.Input): Step => ({ _tag: "Advance", by });

/** `abortInFlightCalls` models a process death: in-flight provider calls never return. */
export const reconcile = (
  trigger: "startup" | "shutdown" = "startup",
  options: { readonly abortInFlightCalls?: boolean } = {},
): Step => ({
  _tag: "Reconcile",
  trigger,
  abortInFlightCalls: options.abortInFlightCalls === true,
});

/** The provider receives a turn on `threadId`, accepts it, and reports it running. */
export const turnStarts = (
  threadId: ThreadId,
  text?: string | RegExp,
  options: { readonly harness?: HarnessOps; readonly model?: string } = {},
): ReadonlyArray<Step> => {
  const { startTurn } = options.harness ?? anyHarness;
  return [
    call(startTurn, {
      threadId,
      ...(text === undefined ? {} : { text }),
      ...(options.model === undefined ? {} : { model: options.model }),
    }),
    succeed(startTurn),
    emit(HarnessEvents.turnRunning(threadId)),
  ];
};

/** The provider receives an interrupt for `threadId`'s turn, accepts it, and confirms it. */
export const turnInterrupts = (
  threadId: ThreadId,
  options: { readonly harness?: HarnessOps } = {},
): ReadonlyArray<Step> => {
  const { interruptTurn } = options.harness ?? anyHarness;
  return [
    call(interruptTurn, { threadId }),
    succeed(interruptTurn),
    emit(HarnessEvents.turnInterrupted(threadId)),
  ];
};

/** Creates `threadId` and leaves its first turn running. */
export const runningTurn = (threadId: ThreadId, prompt: string): ReadonlyArray<Step> => [
  when(Thread.create(threadId)),
  when(Thread.send(threadId, prompt)),
  ...turnStarts(threadId, prompt),
];
