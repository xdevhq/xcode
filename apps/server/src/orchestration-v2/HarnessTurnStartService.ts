import * as Cause from "effect/Cause";
import { selectHandoffsForMemoryEpoch } from "./ContextHandoffEpoch.ts";
import {
  freezeInstructionSnapshot,
  sameInstructionSnapshot,
} from "@xcode/harness-core/server/instructionSnapshot";
import * as InstructionDelivery from "./InstructionDelivery.ts";
import { WORKSPACE_MISSING_ERROR_CODE, missingWorkspaceMessage } from "@xcode/contracts";
import {
  classifyCodexManagedError,
  isCodexRejectedAudioInput,
} from "../harness/CodexManagedErrors.ts";
import { modelSelectionsEqual } from "@xcode/shared/model";
import { resolveXcodeMcpToolId } from "@xcode/shared/xcodeMcpToolPresentation";
import { projectComposerContextForHarness } from "@xcode/shared/composerContextReferences";
import { expandAssistantCitationsForHarness } from "@xcode/shared/assistantCitations";
import {
  CommandId,
  HARNESS_SEND_TURN_MAX_INPUT_CHARS,
  findHarnessHandoffAtRewindBoundary,
  latestHarnessTurnForAttempt,
  type CheckpointId,
  type MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type HarnessTurnId,
  idleCompactionOf,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isDeliveredHarnessTurn,
  parseGoalCommand,
  RunId,
  RunAttemptId,
  NodeId,
  ThreadId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import * as EffectAcpErrors from "effect-acp/errors";
import * as ServerConfig from "../config.ts";
import {
  CLAUDE_HARNESS,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterSupport.ts";
import { withTurnStartLeases, withTurnStartReservation } from "../workspace/workspaceLease.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as HarnessAuthService from "../harness/HarnessAuthService.ts";
import * as HarnessRegistry from "../harness/HarnessRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import {
  makeFindRemovedWorktree,
  makeRestoreMissingWorktree,
  type RestoredWorktreeSetup,
  RestoredWorktreeSetupDrainError,
  RestoredWorktreeSetups,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import type * as TaskFolders from "../workspace/TaskFolders.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  backgroundCompactionTokenCounts,
  harnessThreadUsageByRun,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as HarnessUsageAnalytics from "../telemetry/HarnessUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { canForkBusySourceNatively, isActiveRun } from "./CommandPolicy.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  attachmentTokenAllowance,
  estimateTextTokens,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
  handoffWindow,
  compactionSinceUsage,
} from "@xcode/harness-core/server/handoffBudget";
import {
  deliverContextHandoffs,
  isSlashCommandMessage,
  scheduledResponseContext,
  withInlineContext,
  groupedCommandName,
} from "./ContextHandoffDelivery.ts";
import { isHarnessCommand, outputInstructions } from "./runOutput.ts";
import { canSuggestPrompt } from "@xcode/harness-core/server/promptSuggestion";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import { restartSteerPrompt, joinWaitingSteers } from "./restartSteerPrompt.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { unsentManualContinuationSource } from "@xcode/shared/orchestrationV2ManualContinuation";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  knownHarnessFailureMessage,
  makeHarnessFailure,
} from "@xcode/harness-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RunAdmission from "./RunAdmission.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  stoppedRunIdsOnHarnessThread,
  pendingStoppedDelegatedTasks,
  pendingStoppedPullRequestWatches,
  previousTurnInterruptedOnFailure,
  SERVER_FAILURE_INTERRUPT_NOTE,
  restartCancelledBackgroundWorkNote,
  stoppedDelegatedTasksNote,
  stoppedPullRequestWatchesNote,
} from "./RestartBackgroundNote.ts";
import { runRanAfter } from "@xcode/shared/orchestrationV2ThreadError";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";

export class HarnessTurnStartError extends Schema.TaggedError<HarnessTurnStartError>()(
  "HarnessTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    attemptId: Schema.optional(RunAttemptId),
    rootNodeId: Schema.optional(NodeId),
  },
) {}

class WorktreeSetupScriptFailedError extends Schema.TaggedError<WorktreeSetupScriptFailedError>()(
  "WorktreeSetupScriptFailedError",
  { worktreePath: Schema.String, exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message(): string {
    return `Setup script exited with ${this.exitCode ?? "no exit code"} in '${this.worktreePath}'.`;
  }
}

/** Runs that ended without completing: their provider turn may still project as running. */
const NON_COMPLETING_TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

function abandonedHarnessTurns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "harnessTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  harnessThreadId: OrchestrationV2HarnessThread["id"],
) {
  const attemptsByRun = Map.groupBy(projection.attempts, (attempt) => attempt.runId);
  const abandonedRuns = new Map<string | null, OrchestrationV2Run>();
  for (const previous of projection.runs) {
    if (
      previous.ordinal >= run.ordinal ||
      previous.harnessThreadId !== harnessThreadId ||
      !NON_COMPLETING_TERMINAL_RUN_STATUSES.has(previous.status)
    ) {
      continue;
    }
    if (previous.activeAttemptId !== null) {
      abandonedRuns.set(previous.activeAttemptId, previous);
    }
    for (const attempt of attemptsByRun.get(previous.id) ?? []) {
      abandonedRuns.set(attempt.id, previous);
    }
  }
  return projection.harnessTurns.flatMap((turn) => {
    const previous = abandonedRuns.get(turn.runAttemptId);
    return turn.harnessThreadId === harnessThreadId &&
      turn.status === "running" &&
      previous !== undefined
      ? [{ turn, run: previous }]
      : [];
  });
}

/**
 * A turn sent before Stop can be stored after a later attempt starts. Each started attempt after
 * the newest one with a stored turn may still store one, so it keeps an ordinal of its own.
 */
function nextHarnessTurnOrdinal(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "harnessTurns">,
  harnessThreadId: OrchestrationV2HarnessThread["id"],
  attemptId: OrchestrationV2RunAttempt["id"],
) {
  const turns = projection.harnessTurns.filter((turn) => turn.harnessThreadId === harnessThreadId);
  const storedAttemptIds = new Set(turns.map((turn) => turn.runAttemptId));
  const runOrdinals = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) => runOrdinals.get(attempt.runId) ?? 0;
  const started = projection.attempts
    .filter(
      (attempt) =>
        attempt.harnessThreadId === harnessThreadId &&
        attempt.id !== attemptId &&
        attempt.startedAt !== null,
    )
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal);
  const unstored =
    started.length - 1 - started.findLastIndex((attempt) => storedAttemptIds.has(attempt.id));
  return Math.max(0, ...turns.map((turn) => turn.ordinal)) + 1 + unstored;
}

/**
 * The run whose ready end checkpoint is still the baseline before `run`: the last run, when every
 * run since is a queued message steered into it while it ran, after anything that message did.
 */
export const findBaselineSourceOrdinal = Effect.fn("findBaselineSourceOrdinal")(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: Pick<OrchestrationV2Run, "ordinal">,
  readPrompt: (messageId: MessageId) => Effect.Effect<OrchestrationV2TurnItem | null>,
  readCheckpoints: (
    id: CheckpointId,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "checkpoints">>,
) {
  const owners: Array<RunId | null> = [];
  // Runs come in ordinal order; a missing ordinal is a queued run that started late.
  let index = runs.findLastIndex((candidate) => candidate.ordinal < run.ordinal);
  for (let ordinal = run.ordinal - 1; runs[index]?.ordinal === ordinal; ordinal -= 1, index -= 1) {
    const previous = runs[index]!;
    const prompt =
      previous.status === "cancelled" && previous.checkpointId === null
        ? yield* readPrompt(previous.userMessageId)
        : null;
    if (prompt?.type === "user_message" && prompt.inputIntent === "promoted_queued_to_steer") {
      owners.push(prompt.runId);
      continue;
    }
    const [checkpoint] =
      owners.length > 0 &&
      owners.every((owner) => owner === previous.id) &&
      previous.checkpointId !== null &&
      ["completed", "interrupted", "cancelled"].includes(previous.status)
        ? (yield* readCheckpoints(previous.checkpointId)).checkpoints
        : [];
    return checkpoint?.status === "ready" &&
      checkpoint.runId === previous.id &&
      checkpoint.appRunOrdinal === ordinal
      ? ordinal
      : undefined;
  }
  return undefined;
});

const CUT_TURN_SETTLED = "cut-turn-settled" as const;
const EARLIER_TURN_ENDED = "earlier-turn-ended" as const;
const RETRY_ADMISSION = "retry-admission" as const;
const NATIVE_FORK_PENDING = "native-fork-pending" as const;

/**
 * Runs a start's native fork in the caller's scope. Copying a long conversation takes minutes and
 * does not touch the checkout, so a slow one outlives the start, which gives up its checkout lease
 * and picks the same copy up when it starts again.
 */
const makeNativeFork = Effect.fnUntraced(function* (
  holdForTurnStart: HarnessSessionManager.HarnessSessionManagerV2Shape["holdForTurnStart"],
) {
  type Session = HarnessAdapter.HarnessAdapterSessionRuntime;
  type Fork = ReturnType<Session["forkThread"]>;
  const scope = yield* Effect.scope;
  let current:
    | {
        readonly session: Session;
        readonly result: Deferred.Deferred<Effect.Success<Fork>, Effect.Error<Fork>>;
        readonly fiber: Fiber.Fiber<unknown, unknown>;
      }
    | undefined;
  return {
    isFor: (session: Session) => current?.session === session,
    /** None while the copy is still being made. */
    run: Effect.fnUntraced(function* (
      session: Session,
      hold: Parameters<typeof holdForTurnStart>[0],
      fork: Fork,
    ) {
      if (current?.session !== session) {
        if (current !== undefined) yield* Fiber.interrupt(current.fiber);
        const result = yield* Deferred.make<Effect.Success<Fork>, Effect.Error<Fork>>();
        // The session must not be released as idle before the start picks the copy up.
        const fiber = yield* holdForTurnStart(
          hold,
          fork.pipe(
            Effect.onExit((exit) => Deferred.done(result, exit)),
            Effect.andThen(Effect.never),
          ),
        ).pipe(Effect.forkIn(scope));
        current = { session, result, fiber };
      }
      const { result, fiber } = current;
      const settled = yield* Deferred.await(result).pipe(
        Effect.result,
        Effect.timeoutOption("5 seconds"),
      );
      if (Option.isSome(settled)) yield* Fiber.interrupt(fiber);
      return settled;
    }),
    settled: Effect.suspend(() =>
      current === undefined ? Effect.void : Deferred.await(current.result).pipe(Effect.exit),
    ),
  };
});

/**
 * The latest cancelled or interrupted turn when no adapter said whether it kept the request. Later
 * runs whose request the provider never got are passed over, since a session carries a stopped
 * request into the next turn and anything they carried was lost with them.
 */
function unsettledStoppedHarnessTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "harnessTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  harnessThread: Pick<OrchestrationV2HarnessThread, "id" | "nativeThreadRef">,
) {
  const previousRuns = projection.runs
    .filter(
      (candidate) =>
        candidate.ordinal < run.ordinal &&
        candidate.harnessThreadId === harnessThread.id &&
        candidate.startedAt !== null,
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
  for (const previous of previousRuns) {
    const turn =
      previous.activeAttemptId === null
        ? undefined
        : projection.harnessTurns.findLast(
            (candidate) =>
              candidate.runAttemptId === previous.activeAttemptId &&
              candidate.harnessThreadId === harnessThread.id,
          );
    if (turn === undefined || !isDeliveredHarnessTurn(turn)) continue;
    const nativeTurnId = turn.nativeTurnRef?.nativeId;
    if (
      (previous.status !== "cancelled" && previous.status !== "interrupted") ||
      nativeTurnId == null ||
      (turn.status !== "cancelled" && turn.status !== "interrupted") ||
      (turn.nativeThreadRef !== undefined &&
        turn.nativeThreadRef.nativeId !== harnessThread.nativeThreadRef?.nativeId)
    )
      return undefined;
    return { run: previous, turn, nativeTurnId };
  }
  return undefined;
}

export const isHarnessTurnStartError = Schema.is(HarnessTurnStartError);
const isHarnessAdapterProtocolError = Schema.is(HarnessAdapter.HarnessAdapterProtocolError);
const isHarnessAdapterTurnStartError = Schema.is(HarnessAdapter.HarnessAdapterTurnStartError);
const isHarnessAdapterOpenSessionError = Schema.is(HarnessAdapter.HarnessAdapterOpenSessionError);

/**
 * Claude refuses these before it reads the prompt: replacing a process running background work,
 * launch arguments whose appended system prompt or settings cannot be read, or MCP registration
 * that never answers while the query opens. A query that ends before the turn attaches (such as a
 * rejected resume point) never received the prompt either.
 */
const PROMPT_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeMcpRegistrationTimeoutError",
] as const;

const refusedBeforePrompt = (error: unknown): boolean =>
  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (isHarnessAdapterTurnStartError(error) && error.refusedBeforePrompt === true) ||
  (isHarnessAdapterProtocolError(error) &&
    error.driver === CLAUDE_HARNESS &&
    error.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));

// The provider may have acted on a request it never answered, so a retry could duplicate it.
const OUTCOME_UNKNOWN_TAGS = ["CodexAppServerUnresponsiveError"] as const;

const outcomeUnknown = (error: unknown): boolean =>
  OUTCOME_UNKNOWN_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && outcomeUnknown(error.cause));

// An ACP agent that restarted under a loaded thread reloads its session when the turn starts, before
// any prompt. A failed reload is a failed resume that surfaced after the run began.
const NATIVE_SESSION_LOAD_METHODS: ReadonlySet<unknown> = new Set([
  "session/load",
  "session/resume",
]);

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

// A lost connection names no method; startTurn fails before the prompt, so the reload never finished.
const ACP_CONNECTION_LOST_TAGS = [
  "AcpTransportError",
  "AcpProcessExitedError",
  "AcpInputStreamEndedError",
] as const;

const nativeSessionLoadFailed = (error: unknown): boolean =>
  (isAcpRequestError(error) && NATIVE_SESSION_LOAD_METHODS.has(error.method)) ||
  ACP_CONNECTION_LOST_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && nativeSessionLoadFailed(error.cause));

const neverPrompted = (error: unknown): boolean =>
  refusedBeforePrompt(error) || (nativeSessionLoadFailed(error) && !outcomeUnknown(error));

/**
 * Whether a non-truncating provider's native session lost the conversation kept before `run`.
 * Rollback resets it: the newest accepted turn was rolled back (works without legacy-missing
 * native ids) or ran under another native id (rollback of runs the provider never accepted).
 */
const nativeSessionMissesKeptTurns = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "harnessTurns" | "contextHandoffs"
  >,
  harnessThread: OrchestrationV2HarnessThread,
  run: OrchestrationV2Run,
  options?: { readonly allowPendingFreshSession?: boolean },
): boolean => {
  const nativeId = harnessThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined && options?.allowPendingFreshSession !== true) return false;
  const acceptedAttemptIds = new Set(
    projection.harnessTurns.filter(isDeliveredHarnessTurn).map((turn) => turn.runAttemptId),
  );
  const accepted = projection.attempts.filter((attempt) => acceptedAttemptIds.has(attempt.id));
  const runsById = new Map(projection.runs.map((source) => [source.id, source]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) =>
    runsById.get(attempt.runId)?.ordinal ?? 0;
  const newest = accepted
    .filter((attempt) => attempt.harnessThreadId === harnessThread.id)
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal)
    .at(-1);
  if (newest === undefined) return false;
  // Inherited fork history is kept even when every local run was rolled back.
  const keepsHistory =
    projection.thread.forkedFrom?.type === "run" ||
    accepted.some((attempt) => {
      const source = runsById.get(attempt.runId);
      return (
        source !== undefined && source.ordinal < run.ordinal && source.status !== "rolled_back"
      );
    });
  return (
    keepsHistory &&
    (runsById.get(newest.runId)?.status === "rolled_back" ||
      (newest.nativeThreadId !== undefined && newest.nativeThreadId !== nativeId)) &&
    !projection.contextHandoffs.some(
      (handoff) =>
        nativeId !== undefined &&
        handoff.toHarnessThreadId === harnessThread.id &&
        handoff.delivery?.nativeThreadId === nativeId &&
        handoff.delivery.status !== "pending",
    )
  );
};

/** Missing execution records cannot be repaired by retrying a start. */
export class HarnessTurnStartRunStateMissingError extends Schema.TaggedError<HarnessTurnStartRunStateMissingError>()(
  "HarnessTurnStartRunStateMissingError",
  {
    runId: RunId,
  },
) {}

export const isHarnessTurnStartRunStateMissingError = Schema.is(
  HarnessTurnStartRunStateMissingError,
);

const RESUME_PROMPT = "Continue where you left off.";

const START_GAVE_UP_MESSAGE =
  "X Code could not start this turn. Send the message again; if it keeps failing, check the server logs.";

const startFailureMessage = (error: Error): string => {
  const nestedCause = "cause" in error ? error.cause : undefined;
  return (
    knownHarnessFailureMessage(error) ??
    (nestedCause instanceof Error
      ? nestedCause.message
      : typeof nestedCause === "string"
        ? nestedCause
        : error.message)
  );
};

export interface HarnessTurnStartServiceV2Shape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
    readonly launchSlot?: DelegateLaunches.LaunchSlot | undefined;
  }) => Effect.Effect<void, HarnessTurnStartError>;
  readonly failStartingRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
    readonly message?: string;
    /** Owner of a native thread that was never released; the next start releases it again. */
    readonly unreleasedHarnessThread?: OrchestrationV2HarnessThread;
  }) => Effect.Effect<void, HarnessTurnStartError | HarnessTurnStartRunStateMissingError>;
}

export class HarnessTurnStartServiceV2 extends Context.Service<
  HarnessTurnStartServiceV2,
  HarnessTurnStartServiceV2Shape
>()("xcode/orchestration-v2/HarnessTurnStartService/HarnessTurnStartServiceV2") {}

export const layer: Layer.Layer<
  HarnessTurnStartServiceV2,
  never,
  | BackgroundCompactionService.BackgroundCompactions
  | DelegateLaunches.DelegateLaunches
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ProjectStore.ProjectStoreV2
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | HarnessAuthService.HarnessAuthService
  | ProjectionStore.ProjectionStoreV2
  | HarnessSessionManager.HarnessSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
  | RunAdmission.RunAdmission
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | TaskFolders.TaskFolders
  | TerminalManager.TerminalManager
  | RestoredWorktreeSetups
  | ThreadWorktreeRestore
> = Layer.effect(
  HarnessTurnStartServiceV2,
  Effect.gen(function* () {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const eventSink = yield* EventSink.EventSinkV2;
    const turnAnalytics = yield* HarnessUsageAnalytics.HarnessTurnAnalytics;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const path = yield* Path.Path;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const terminals = yield* TerminalManager.TerminalManager;
    const restoredSetups = yield* RestoredWorktreeSetups;
    // Optional so the orchestration core keeps running without the provider registry in tests.
    const harnessRegistry = yield* Effect.serviceOption(HarnessRegistry.HarnessRegistry);
    const harnessAuth = yield* HarnessAuthService.HarnessAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const harnessSessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const runAdmission = yield* RunAdmission.RunAdmission;
    const instructionDelivery = yield* Effect.serviceOption(
      InstructionDelivery.InstructionDelivery,
    );
    const worktreeRestore = yield* ThreadWorktreeRestore;
    const restoreMissingWorktree = yield* makeRestoreMissingWorktree(
      worktreeRestore.markSetupPending,
    );
    const findRemovedWorktree = yield* makeFindRemovedWorktree();
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const backgroundCompactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const serverSettings = yield* ServerSettings.ServerSettingsService;

    // Build draining callbacks outside startup scope so they cannot retain full thread history.
    const makeRunControls = (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: OrchestrationV2RunAttempt["id"];
      readonly harnessThreadId: OrchestrationV2HarnessThread["id"];
      readonly runOrdinal: number;
      readonly worktreePath: string | null;
      readonly inheritedBackgroundTurnItems: ReturnType<
        typeof RunExecutionService.selectInheritedBackgroundTurnItems
      >;
    }) => {
      const isCurrentAttemptIn = (statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
        projectionStore
          .getRun(input.threadId, input.runId)
          .pipe(
            Effect.map(
              (run) => run?.activeAttemptId === input.attemptId && statuses.includes(run.status),
            ),
          );
      const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
        isCurrentAttemptIn([expectedStatus]);
      return {
        isCurrentAttemptInStatus,
        loadInheritedBackgroundTurnItems: () =>
          projectionStore
            .getInheritedBackgroundTurnItems({
              threadId: input.threadId,
              currentHarnessThreadId: input.harnessThreadId,
              currentRunOrdinal: input.runOrdinal,
            })
            .pipe(Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems))),
        loadPendingBackgroundTasks: (
          fallback: OrchestrationV2HarnessThread["pendingBackgroundTasks"],
        ) =>
          projectionStore
            // Without the filter this also reads the harness thread of every subagent the thread ever had.
            .getThreadRecords(input.threadId, ["harnessThreads"], {
              harnessThreadIds: [input.harnessThreadId],
            })
            .pipe(
              Effect.map(
                ({ harnessThreads }) =>
                  harnessThreads.find((stored) => stored.id === input.harnessThreadId)
                    ?.pendingBackgroundTasks,
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to read stored background tasks before a turn start.", {
                  threadId: input.threadId,
                  cause,
                }).pipe(Effect.as(fallback)),
              ),
            ),
        readLatestHarnessTurnOrdinal: (turn: {
          readonly threadId: ThreadId;
          readonly harnessThreadId: OrchestrationV2HarnessThread["id"];
        }) =>
          projectionStore
            .getThreadRecords(turn.threadId, ["harnessTurns"], {
              harnessTurnThreadIds: [turn.harnessThreadId],
              latestHarnessTurnOnly: true,
            })
            .pipe(
              Effect.map((records) => records.harnessTurns[0]?.ordinal ?? 0),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to read stored provider turn ordinals.", {
                  threadId: turn.threadId,
                  cause,
                }).pipe(Effect.as(0)),
              ),
            ),
        shouldStartHarnessTurn: () => isCurrentAttemptInStatus("running"),
        shouldFinalizeRun: () => isCurrentAttemptIn(["starting", "running"]),
        hasUnpairedRunInterruptRequest: () =>
          projectionStore
            .hasUnpairedRunInterruptRequest(
              input.threadId,
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-request",
              }),
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-result",
              }),
            )
            .pipe(Effect.catchCause(() => Effect.succeed(false))),
        hasWorkspaceMoved: () =>
          projectionStore.getThread(input.threadId).pipe(
            Effect.map((current) => current.worktreePath !== input.worktreePath),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        loadWorktreeHandoffTool: Effect.fn("HarnessTurnStartService.loadWorktreeHandoffTool")(
          function* (harnessTurnId: HarnessTurnId) {
            const { thread, turnItems } = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["turnItems"],
              {
                turnItemRunId: input.runId,
                turnItemTypes: ["dynamic_tool"],
                turnItemStatuses: ["pending", "running", "waiting", "interrupted", "cancelled"],
              },
            );
            if (thread.worktreePath === null) return;
            const item = turnItems.findLast(
              (candidate) =>
                candidate.type === "dynamic_tool" &&
                candidate.harnessThreadId === input.harnessThreadId &&
                (candidate.harnessTurnId === null || candidate.harnessTurnId === harnessTurnId) &&
                candidate.toolNonExecutionKind !== "declined" &&
                resolveXcodeMcpToolId(candidate.toolName) === "xcode_worktree_handoff" &&
                (!Predicate.hasProperty(candidate.input, "branch") ||
                  candidate.input.branch === thread.branch),
            );
            if (item === undefined) return;
            const node =
              item.nodeId === null
                ? undefined
                : (yield* projectionStore.getThreadRecords(input.threadId, ["nodes"], {
                    nodeIds: [item.nodeId],
                  })).nodes.find((candidate) => candidate.kind === "tool_call");
            return { item, node };
          },
          Effect.catch((cause) =>
            Effect.logWarning("Failed to load the worktree handoff tool.", {
              runId: input.runId,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        ),
        loadUnsettledWork: (threadId: ThreadId, nodeIds: ReadonlyArray<NodeId>) =>
          projectionStore
            .getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
              nodeIds,
              subagentIds: nodeIds,
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({ subagents: [], nodes: [], turnItems: [] }),
              }),
            ),
        loadOpenStreamedSteps: Effect.fn("HarnessTurnStartService.loadOpenStreamedSteps")(
          function* (harnessTurnId: HarnessTurnId) {
            const stored = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["messages", "nodes", "turnItems"],
              {
                messageRunIds: [input.runId],
                messageRoles: ["assistant"],
                nodeRunId: input.runId,
                turnItemRunIds: [input.runId],
                turnItemTypes: ["assistant_message", "reasoning", "compaction"],
                turnItemStatuses: ["pending", "running", "waiting"],
              },
            );
            const turnItems = stored.turnItems.filter(
              (item) => item.harnessTurnId === harnessTurnId,
            );
            const messageIds = new Set(
              turnItems.flatMap((item) =>
                item.type === "assistant_message" ? [item.messageId] : [],
              ),
            );
            // Compactions have no node kind of their own: some share the root node, others get a
            // tool or system node with the same native item.
            const compactions = new Map(
              turnItems.flatMap((item) =>
                item.type === "compaction" && item.nodeId !== null && item.nativeItemRef !== null
                  ? [[item.nodeId, item.nativeItemRef.nativeId] as const]
                  : [],
              ),
            );
            return {
              turnItems,
              messages: stored.messages.filter(
                (message) => message.streaming && messageIds.has(message.id),
              ),
              nodes: stored.nodes.filter(
                (node) =>
                  node.harnessTurnId === harnessTurnId &&
                  (node.kind === "assistant_message" ||
                    node.kind === "reasoning" ||
                    (node.nativeItemRef !== null &&
                      compactions.get(node.id) === node.nativeItemRef.nativeId)),
              ),
            };
          },
        ),
        loadRunInterruptReason: () =>
          projectionStore
            .getThreadRecords(input.threadId, ["turnItems"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemStatuses: ["completed"],
              turnItemRunIds: [input.runId],
            })
            .pipe(
              Effect.map(({ turnItems }) => {
                const request = turnItems.find((item) => item.type === "run_interrupt_request");
                return request?.type === "run_interrupt_request" ? request.message : undefined;
              }),
              // A missed Stop request leaves a `closeSessionOnStop` session open.
              Effect.retry({ times: 2 }),
              Effect.catchCause(() => Effect.undefined),
            ),
      };
    };

    const makeDeliverySession = (
      session: HarnessAdapter.HarnessAdapterSessionRuntime,
      startWithHandoffs: (
        input: Parameters<HarnessAdapter.HarnessAdapterSessionRuntime["startTurn"]>[0],
        compact?: boolean,
      ) => ReturnType<HarnessAdapter.HarnessAdapterSessionRuntime["startTurn"]>,
    ) => {
      let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
      const start = (
        input: Parameters<HarnessAdapter.HarnessAdapterSessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliver !== undefined) return deliver(input, compact);
          if (input.resume && session.resumeTurn !== undefined) {
            const { message, resume: _resume, ...resumeInput } = input;
            return session.resumeTurn({ ...resumeInput, messageId: message.messageId });
          }
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              deliver = undefined;
            }),
          ),
        );
      return {
        ...session,
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        // Pending context can prompt a resume, so even a session without native resume takes one.
        resumeTurn: (input: HarnessAdapter.HarnessAdapterResumeTurnInput) =>
          session.resumeTurn === undefined && deliver === undefined
            ? Effect.fail(
                new HarnessAdapter.HarnessAdapterTurnStartError({
                  driver: session.driver,
                  threadId: input.threadId,
                  harnessThreadId: input.harnessThread.id,
                  runId: input.runId,
                  cause: new HarnessAdapter.HarnessResumeUnsupportedError({
                    driver: session.driver,
                    harnessThreadId: input.harnessThread.id,
                  }),
                }),
              )
            : start(HarnessAdapter.resumeTurnInput(input)),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
            }),
      };
    };

    const writeBeforeStart = Effect.fn("orchestrationV2.harnessTurnStart.writeBeforeStart")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly signal: string;
        readonly status: "completed" | "failed" | "starting";
        readonly now: DateTime.Utc;
        readonly startedAt?: DateTime.Utc;
        readonly harnessInstanceId: OrchestrationV2Run["harnessInstanceId"];
        readonly itemHarnessThreadId: OrchestrationV2HarnessThread["id"] | null;
        readonly item:
          | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
              "type" | "title" | "driver" | "summary" | "beforeTokenCount" | "afterTokenCount"
            >
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
              "type" | "title" | "input" | "output" | "exitCode"
            >;
        readonly harnessThreadUpdate?: OrchestrationV2HarnessThread;
        /** Checked right before the write; false leaves the run as it is. */
        readonly beforeWrite?: Effect.Effect<boolean>;
        readonly additionalEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
      }) {
        const { run, rootNode, attempt, turnItems, now, status } = input;
        const runId = run.id;
        const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
          threadId: run.threadId,
          runId,
          nodeId: rootNode.id,
          harnessThreadId: input.itemHarnessThreadId,
          harnessTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal:
            Math.max(
              0,
              ...turnItems.filter((item) => item.runId === runId).map((item) => item.ordinal),
            ) + 1,
          status: status === "starting" ? "completed" : status,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...input.item,
        };
        const eventPayloads = [
          { type: "turn-item.updated", payload: item },
          ...(status === "starting"
            ? []
            : ([
                { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
                {
                  type: "run-attempt.updated",
                  payload: { ...attempt, status, ...started, completedAt: now },
                },
                {
                  type: "node.updated",
                  payload: { ...rootNode, status, ...started, completedAt: now },
                },
              ] as const)),
          ...(input.harnessThreadUpdate === undefined
            ? []
            : [
                {
                  type: "harness-thread.updated" as const,
                  payload: input.harnessThreadUpdate,
                },
              ]),
        ] as const;
        const events = yield* Effect.forEach(eventPayloads, (event) =>
          Effect.gen(function* () {
            return {
              ...event,
              id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
              threadId: run.threadId,
              runId,
              nodeId: rootNode.id,
              harnessInstanceId: input.harnessInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (input.beforeWrite !== undefined && !(yield* input.beforeWrite))
          return "unused" as const;
        const written = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: [...events, ...(input.additionalEvents ?? [])],
        });
        // A steering restart that cannot start still ends a run whose earlier turns counted.
        if (!written.committed) return "stopped" as const;
        if (status === "starting") return "switched" as const;
        yield* launches.finish(attempt.id, false);
        yield* turnAnalytics.runSettled({
          runId,
          status,
          completedAt: now,
          childrenRunning: false,
        });
        return "settled" as const;
      },
    );

    /** Joined steers stay queued until the harness takes the prompt, so a failed start loses none. */
    const settleJoinedSteers = Effect.fn("HarnessTurnStartService.settleJoinedSteers")(function* (
      run: OrchestrationV2Run,
      steers: Effect.Success<ReturnType<typeof joinWaitingSteers>>["steers"],
    ) {
      const { threadId, harnessInstanceId } = run;
      const { runs, attempts, nodes, messages } = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "attempts", "nodes", "messages"],
        {
          runStatuses: ["queued"],
          attemptIds: steers.flatMap(({ queued }) => queued.activeAttemptId ?? []),
          nodeIds: steers.flatMap(({ queued }) => queued.rootNodeId ?? []),
          messageIds: steers.map(({ message }) => message.id),
        },
      );
      const now = yield* DateTime.now;
      const settled = { status: "cancelled" as const, completedAt: now };
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const steer of steers) {
        const queued = runs.find(
          (candidate) =>
            candidate.id === steer.queued.id && candidate.steerWhenReadyRunId === run.id,
        );
        const attempt = attempts.find((candidate) => candidate.id === queued?.activeAttemptId);
        const node = nodes.find((candidate) => candidate.id === queued?.rootNodeId);
        // One edited while the prompt was in flight stays queued and is steered in as edited.
        const message = messages.find(
          (candidate) =>
            candidate.id === steer.message.id &&
            DateTime.Equivalence(candidate.updatedAt, steer.message.updatedAt),
        );
        if (!queued || !attempt || !node || !message) continue;
        const delivered = {
          ...Struct.omit(message, ["followsThreadSelection"]),
          runId: run.id,
          nodeId: run.rootNodeId,
          updatedAt: now,
        };
        const item: OrchestrationV2TurnItem = {
          ...Struct.omit(delivered, ["role", "streaming", "createdAt"]),
          id: idAllocator.derive.userTurnItem({ messageId: message.id }),
          harnessThreadId: run.harnessThreadId,
          harnessTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // The write places it after the run's other items.
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          type: "user_message",
          messageId: message.id,
          inputIntent: "promoted_queued_to_steer",
        };
        const cancelled = {
          ...Struct.omit(queued, ["steerWhenReadyRunId"]),
          ...settled,
          queuePosition: null,
        };
        for (const update of [
          { type: "run.updated", runId: queued.id, payload: cancelled },
          { type: "run-attempt.updated", runId: queued.id, payload: { ...attempt, ...settled } },
          { type: "node.updated", runId: queued.id, payload: { ...node, ...settled } },
          { type: "message.updated", runId: run.id, payload: delivered },
          { type: "turn-item.updated", runId: run.id, payload: item },
        ] as const)
          events.push({
            ...update,
            id: yield* idAllocator.allocate.event({ threadId }),
            threadId,
            harnessInstanceId,
            occurredAt: now,
          });
      }
      if (events.length > 0) yield* eventSink.write({ events });
    });

    /**
     * Moves the provider thread onto a compaction prepared while it worked. A compaction run then
     * ends without a provider turn; any other run starts again on the compacted session.
     */
    const applyPreparedCompaction = Effect.fn(
      "orchestrationV2.harnessTurnStart.applyPreparedCompaction",
    )(function* (input: {
      readonly compaction: PreparedBackgroundCompaction;
      readonly applyPreparedCompaction: NonNullable<
        HarnessAdapter.HarnessAdapterSessionRuntime["applyPreparedCompaction"]
      >;
      readonly discard: HarnessAdapter.HarnessAdapterSessionRuntime["discardPreparedCompaction"];
      readonly sessionThreshold: number | undefined;
      readonly blocked: Effect.Effect<boolean>;
      readonly message: "compaction" | "other_slash" | "normal";
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly harnessThread: OrchestrationV2HarnessThread;
      readonly projection: Pick<
        OrchestrationV2ThreadProjection,
        "runs" | "attempts" | "harnessTurns" | "turnItems" | "contextHandoffs"
      >;
      readonly driver: OrchestrationV2HarnessThread["driver"];
    }) {
      const { compaction, run, rootNode, attempt, harnessThread } = input;
      const logContext = {
        threadId: run.threadId,
        runId: run.id,
        harnessThreadId: harnessThread.id,
      };
      const enabled = serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.backgroundCompactionEnabled),
        Effect.orElseSucceed(() => false),
      );
      // A delivery still pending on the source is settled by a turn on the source; moving now
      // would leave it there and send its history again. Kept for a later turn.
      const sourceNativeId = harnessThread.nativeThreadRef?.nativeId;
      if (
        input.projection.contextHandoffs.some(
          (handoff) =>
            handoff.toHarnessThreadId === harnessThread.id &&
            handoff.delivery?.status === "pending" &&
            handoff.delivery.nativeThreadId === sourceNativeId,
        )
      ) {
        return "unused" as const;
      }
      const matches =
        backgroundCompactionMatches(compaction, { harnessThread, run }) && (yield* enabled);
      // The turn-start projection holds only this run's items; earlier compactions bound growth.
      const compactions = matches
        ? yield* projectionStore
            .getThreadRecords(run.threadId, ["turnItems"], {
              turnItemTypes: ["compaction"],
              turnItemStatuses: ["completed"],
            })
            .pipe(
              Effect.map((records) => records.turnItems),
              Effect.orElseSucceed(() => input.projection.turnItems),
            )
        : [];
      const usageByRun = matches
        ? harnessThreadUsageByRun(
            { ...input.projection, turnItems: compactions },
            harnessThread.id,
            run.ordinal,
          )
        : [];
      const reason = matches
        ? backgroundCompactionApplyReason({
            compaction,
            message: input.message,
            usageByRun,
            sessionThreshold: input.sessionThreshold,
          })
        : null;
      // Kept for a later turn only while it still fits the session and nothing asked to compact.
      if (reason === null && matches && input.message !== "compaction") return "unused" as const;
      // Taking the copy now would drop it, and the next turn would pay for another.
      if (reason === "compaction_due" && (yield* input.blocked)) return "unused" as const;
      // Keep the copy visible to invalidation until the write. The taker owns all cleanup.
      let committed = false;
      const applyTaken = Effect.gen(function* () {
        if (reason === null || reason === "does_not_fit") return "unused" as const;
        const applied = yield* input
          .applyPreparedCompaction({
            harnessThread,
            prepared: compaction.prepared,
            modelSelection: compaction.modelSelection,
          })
          .pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("background compaction could not be applied", {
                  ...logContext,
                  cause,
                }).pipe(Effect.as(null)),
            ),
          );
        if (applied?.nativeThreadRef?.nativeId == null) return "unused" as const;
        const now = yield* DateTime.now;
        // Usage measured before the switch counts what the compaction removed.
        const switched: OrchestrationV2HarnessThread = {
          ...applied,
          contextUsage: null,
          updatedAt: now,
        };
        const item = {
          type: "compaction" as const,
          title: "Context compacted",
          driver: input.driver,
          ...backgroundCompactionTokenCounts(compaction, usageByRun.at(-1)),
        };
        const signal = "background-compaction";
        // The copy holds everything the source session did, so history delivered to the source
        // stays delivered; otherwise a missed run's retry would be sent into the copy again.
        const copyNativeThreadId = applied.nativeThreadRef.nativeId;
        const carriedHandoffs = yield* Effect.forEach(
          input.projection.contextHandoffs.filter(
            (handoff) =>
              handoff.toHarnessThreadId === harnessThread.id &&
              handoff.delivery !== undefined &&
              handoff.delivery.status !== "pending" &&
              handoff.delivery.nativeThreadId === sourceNativeId,
          ),
          (handoff) =>
            Effect.gen(function* () {
              return {
                id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                type: "context-handoff.updated" as const,
                threadId: run.threadId,
                runId: run.id,
                harnessInstanceId: run.harnessInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  delivery: { ...handoff.delivery!, nativeThreadId: copyNativeThreadId },
                  updatedAt: now,
                },
              } satisfies OrchestrationV2DomainEvent;
            }),
        );
        const command = reason === "compaction_command";
        return yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: input.projection.turnItems,
          signal,
          status: command ? "completed" : "starting",
          now,
          startedAt: now,
          harnessInstanceId: run.harnessInstanceId,
          itemHarnessThreadId: harnessThread.id,
          item,
          harnessThreadUpdate: command ? { ...switched, status: "idle" } : switched,
          beforeWrite: enabled.pipe(
            Effect.flatMap((on) =>
              on ? backgroundCompactions.release(compaction) : Effect.succeed(false),
            ),
          ),
          additionalEvents: carriedHandoffs,
        }).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              committed = outcome === "switched" || outcome === "settled";
            }),
          ),
          Effect.uninterruptible,
          Effect.tap((outcome) =>
            Effect.logInfo("background compaction apply", { ...logContext, reason, outcome }),
          ),
        );
      });
      return yield* Effect.acquireUseRelease(
        backgroundCompactions.take(compaction),
        (taken) => (taken ? applyTaken : Effect.succeed("unused" as const)),
        (taken) =>
          !taken || committed
            ? Effect.void
            : backgroundCompactions
                .release(compaction)
                .pipe(Effect.andThen(input.discard?.(compaction.prepared) ?? Effect.void)),
      );
    });

    const start = Effect.fn("orchestrationV2.harnessTurnStart.start")(function* (
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly willRetry?: boolean;
      },
      captureStartingRun: (run: OrchestrationV2Run) => void,
      captureRestoredSetup: (setup: RestoredWorktreeSetup) => void,
      admissionValid: Effect.Effect<boolean> | undefined,
      sharedPaths: ReadonlySet<string> | undefined,
      nativeFork: Effect.Success<ReturnType<typeof makeNativeFork>>,
    ) {
      const { runId, threadId } = input;
      let projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new HarnessTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (projection.thread.deletedAt != null || run.status !== "starting") {
        return;
      }
      const resolvePolicy = runtimePolicy
        .resolve({ thread: projection.thread, modelSelection: run.modelSelection })
        .pipe(Effect.result);
      // A project can gain folders while queued. Check the actual grants before any startup
      // writes and use that same policy so a removed folder stays revoked.
      const sharedPolicy = sharedPaths ? yield* resolvePolicy : undefined;
      if (sharedPaths && sharedPolicy?._tag === "Success") {
        const { cwd, workspace } = sharedPolicy.success;
        const policyPaths = workspace?.folders.map((folder) => folder.path) ?? [];
        if (cwd !== null) policyPaths.push(cwd);
        if (policyPaths.some((folder) => !sharedPaths.has(folder))) {
          return { retryCheckout: { thread: projection.thread, policyPaths } };
        }
      }
      captureStartingRun(run);
      let admittedOwner: RunAdmission.AdmittedOwner | undefined;
      const checkAdmission = Effect.fn("HarnessTurnStartService.checkAdmission")(function* () {
        yield* runAdmission.validatePhysical?.(input.threadId) ?? Effect.void;
        const admission = yield* runAdmission.check({
          threadId: input.threadId,
          runId,
          operation: "start",
          now: DateTime.formatIso(yield* DateTime.now),
        });
        if (
          admission._tag === "denied" ||
          admission._tag === "expired" ||
          (admittedOwner !== undefined &&
            (admission._tag !== "admitted" ||
              admission.owner.bindingId !== admittedOwner.bindingId ||
              admission.owner.generation !== admittedOwner.generation ||
              admission.owner.fence !== admittedOwner.fence ||
              admission.owner.expiresAt !== admittedOwner.expiresAt ||
              !sameInstructionSnapshot(
                admission.owner.configuration.instructionSnapshot,
                admittedOwner.configuration.instructionSnapshot,
              )))
        ) {
          return yield* new HarnessTurnStartError({ runId, cause: admission._tag });
        }
        if (
          admission._tag === "admitted" &&
          (admission.owner.configuration.harnessInstanceId !== run.harnessInstanceId ||
            admission.owner.configuration.harnessInstanceId !== run.modelSelection.instanceId ||
            admission.owner.configuration.model !== run.modelSelection.model ||
            !modelSelectionsEqual(
              { ...run.modelSelection, options: admission.owner.configuration.options ?? [] },
              run.modelSelection,
            ) ||
            admission.owner.runId !== run.id ||
            admission.owner.runAttemptId !== run.activeAttemptId)
        ) {
          return yield* new HarnessTurnStartError({
            runId,
            cause: "Admitted provider route does not match the run.",
          });
        }
        if (admission._tag === "admitted") admittedOwner = admission.owner;
        return admission;
      });
      const initialAdmission = yield* checkAdmission();
      // As in thread launch's managed preparation, an owned run's restored setup waits for
      // its owner's drain. Registered before the restore, so Work's stop never misses it.
      const restoredSetup =
        initialAdmission._tag === "admitted" && projection.thread.worktreePath !== null
          ? yield* restoredSetups.track(projection.thread.id)
          : undefined;
      if (restoredSetup !== undefined) captureRestoredSetup(restoredSetup);
      const instructionSnapshot =
        initialAdmission._tag === "admitted" &&
        initialAdmission.owner.configuration.instructionSnapshot !== undefined
          ? freezeInstructionSnapshot(initialAdmission.owner.configuration.instructionSnapshot)
          : undefined;
      if (
        initialAdmission._tag === "admitted" &&
        (instructionSnapshot === undefined || Option.isNone(instructionDelivery))
      ) {
        return yield* new HarnessTurnStartError({
          runId,
          cause: "Admitted instruction revision is unavailable.",
        });
      }
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const harnessThread = projection.harnessThreads.find(
        (candidate) => candidate.id === run.harnessThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      // Older versions also stored subagent replies as history handoffs. Their
      // queued completion messages carry the results without a history budget.
      const subagentResultTransfers = new Set(
        projection.contextTransfers
          .filter((transfer) => transfer.type === "subagent_result")
          .map((transfer) => transfer.id),
      );
      const forkTransferIds = new Set(
        projection.contextTransfers
          .filter(
            (transfer) => transfer.type === "fork" && transfer.targetThreadId === input.threadId,
          )
          .map((transfer) => transfer.id),
      );
      const contextBoundary = contextBoundaryOrdinal(projection);
      // Rewinding a fork to its start can swap in an empty native session, losing the turn that
      // carried the source thread's history. Delivery skips a session that already holds it, and
      // a later fresh-context run starts without it.
      const isForkHistoryOfRewoundRun = (handoff: OrchestrationV2ContextHandoff) =>
        run.freshContext !== true &&
        handoff.transferId != null &&
        forkTransferIds.has(handoff.transferId) &&
        projection.runs.some(
          (source) =>
            source.id === handoff.targetRunId &&
            source.status === "rolled_back" &&
            source.ordinal >= contextBoundary,
        );
      const deliveredAttemptIds = new Set<RunAttemptId | null>();
      const deferredAttemptIds = new Set<RunAttemptId | null>();
      for (const turn of projection.harnessTurns) {
        if (isDeliveredHarnessTurn(turn)) deliveredAttemptIds.add(turn.runAttemptId);
        if (turn.contextDeferred === true) deferredAttemptIds.add(turn.runAttemptId);
      }
      const commandMessageIds = new Set(
        projection.messages.filter(isSlashCommandMessage).map((candidate) => candidate.id),
      );
      if (deferredAttemptIds.size > 0) {
        for (const source of projection.runs) {
          if (deferredAttemptIds.has(source.activeAttemptId))
            commandMessageIds.add(source.userMessageId);
        }
      }
      let deliveredRuns: ReadonlySet<RunId> | undefined;
      const deliveredRunIds = () =>
        (deliveredRuns ??= new Set(
          projection.attempts
            .filter((attempt) => deliveredAttemptIds.has(attempt.id))
            .map((attempt) => attempt.runId),
        ));
      const keptAcceptedRunsAfter = (ordinal: number) => {
        return projection.runs.filter(
          (source) =>
            source.harnessThreadId === run.harnessThreadId &&
            source.ordinal > ordinal &&
            source.ordinal < run.ordinal &&
            source.status !== "rolled_back" &&
            (source.status === "completed" || deliveredRunIds().has(source.id)),
        );
      };
      // A retry delta carries later refused prompts. An accepted prompt and its reply need the full recovery history.
      const firstDestination = harnessThread?.firstRunOrdinal;
      const firstHandoff =
        run.freshContext !== true &&
        firstDestination != null &&
        firstDestination > Math.max(1, contextBoundary) &&
        harnessThread !== undefined &&
        projection.contextHandoffs.length > 0
          ? findHarnessHandoffAtRewindBoundary(
              harnessThread,
              projection.runs.find((source) => source.ordinal === firstDestination - 1),
              projection.contextHandoffs,
            )
          : undefined;
      const isRewoundBoundaryHandoff =
        firstHandoff !== undefined &&
        (firstHandoff.delivery === undefined || firstHandoff.delivery.status === "pending") &&
        projection.runs.some(
          (source) => source.id === firstHandoff.targetRunId && source.status === "rolled_back",
        );
      const keptAcceptedAfterFirstHandoff = isRewoundBoundaryHandoff
        ? keptAcceptedRunsAfter(firstHandoff.coveredRunOrdinals.to)
        : [];
      const rewoundHandoff =
        isRewoundBoundaryHandoff && keptAcceptedAfterFirstHandoff.length === 0
          ? firstHandoff
          : undefined;
      // Slash commands defer inline delivery, so keep the rewound handoff pending until a prompt consumes it.
      const deferredRewoundHandoff =
        isRewoundBoundaryHandoff &&
        firstHandoff.delivery === undefined &&
        keptAcceptedAfterFirstHandoff.every((source) => commandMessageIds.has(source.userMessageId))
          ? firstHandoff
          : undefined;
      const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyHarnessThread = false) =>
        handoff.status === "ready" &&
        (handoff.targetRunId === run.id ||
          handoff === rewoundHandoff ||
          handoff === deferredRewoundHandoff ||
          isForkHistoryOfRewoundRun(handoff) ||
          ((anyHarnessThread || handoff.toHarnessThreadId === run.harnessThreadId) &&
            projection.runs.some(
              (source) =>
                source.id === handoff.targetRunId &&
                // A settled delivery retires history of this thread: the session that took it
                // holds it, and a fresh session starts from a full summary of the thread. That
                // summary lacks another thread's history (a fork source, a merge-back).
                (((source.status === "failed" ||
                  source.status === "interrupted" ||
                  source.status === "cancelled") &&
                  !(
                    (handoff.delivery?.status === "injected" ||
                      handoff.delivery?.status === "inline") &&
                    handoff.fromHarnessThreadIds.length > 0 &&
                    handoff.fromHarnessThreadIds.every((id) =>
                      projection.harnessThreads.some((candidate) => candidate.id === id),
                    )
                  )) ||
                  (source.status === "completed" &&
                    handoff.delivery === undefined &&
                    // Slash command turns defer history to the next turn.
                    commandMessageIds.has(source.userMessageId))),
            )));
      const isSideChatHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        projection.thread.lineage.sideChat === true &&
        ContextHandoffService.isSideChatContextHandoff(handoff);
      const handoffs = selectHandoffsForMemoryEpoch(
        projection.contextHandoffs.filter(
          (handoff) =>
            !isSideChatHandoff(handoff) &&
            (handoff.transferId == null || !subagentResultTransfers.has(handoff.transferId)) &&
            isPendingForRun(handoff),
        ),
        initialAdmission._tag === "admitted" && initialAdmission.owner.ownerKind === "assistant"
          ? instructionSnapshot?.memoryEpoch
          : undefined,
        initialAdmission._tag === "admitted" && initialAdmission.owner.ownerKind === "assistant"
          ? instructionSnapshot?.memoryContextHash
          : undefined,
      );
      // Carried forward until a provider turn accepts them, and re-sent when a fresh native
      // session rebuilds full history (harness switch, resume recovery, or rewind). A fresh
      // session starts without them, and an unscheduled fresh run retires them. A schedule's fresh
      // run is a side conversation, so the thread's next turn still gets them.
      const activeSideChatHandoffs = projection.contextHandoffs.filter(
        (handoff) => isSideChatHandoff(handoff) && handoff.status === "ready",
      );
      const carriedSideChatHandoffs = activeSideChatHandoffs.filter(
        (handoff) => handoff.delivery === undefined && isPendingForRun(handoff, true),
      );
      const sideChatHandoff = run.freshContext === true ? undefined : carriedSideChatHandoffs[0];
      const nativeForkTransfer = projection.contextTransfers.find(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.targetThreadId === input.threadId &&
          transfer.targetRunId === run.id &&
          transfer.status === "pending" &&
          transfer.resolution === null,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        harnessThread === undefined ||
        harnessThread.harnessSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new HarnessTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      if (
        activeSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        const updatedAt = yield* DateTime.now;
        const retired = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(activeSideChatHandoffs, (handoff) =>
            Effect.map(idAllocator.allocate.event({ threadId: projection.thread.id }), (id) => ({
              id,
              type: "context-handoff.updated" as const,
              threadId: projection.thread.id,
              runId: run.id,
              harnessInstanceId: run.harnessInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, status: "superseded" as const, updatedAt },
            })),
          ),
        });
        if (!retired.committed) return;
      }
      const manualResume =
        run.manualContinuationOfRunId !== undefined && attempt.reason !== "steering_restart";
      const resumeSource = manualResume
        ? unsentManualContinuationSource(run, projection)
        : undefined;
      const unsentResumeMessage =
        resumeSource !== undefined
          ? projection.messages.find((source) => source.id === resumeSource.userMessageId)
          : undefined;
      const harnessMessage = unsentResumeMessage ?? message;
      const settleStartFailure = Effect.fn("HarnessTurnStartService.settleStartFailure")(
        function* (failed: {
          readonly signal: string;
          readonly title: string;
          readonly error: Error;
          readonly message?: string;
          readonly code?: string;
        }) {
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: failed.signal,
            status: "failed",
            now: yield* DateTime.now,
            harnessInstanceId: run.harnessInstanceId,
            itemHarnessThreadId: harnessThread.id,
            item: {
              type: "error",
              title: failed.title,
              failure: makeHarnessFailure({
                cause: failed.error,
                message: failed.message ?? startFailureMessage(failed.error),
                class: "harness_error",
                code: failed.code,
              }),
            },
          });
        },
      );
      if (
        expandAssistantCitationsForHarness(harnessMessage.text).length >
        HARNESS_SEND_TURN_MAX_INPUT_CHARS
      ) {
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "expanded-input-too-long",
          status: "failed",
          now: yield* DateTime.now,
          harnessInstanceId: run.harnessInstanceId,
          itemHarnessThreadId: harnessThread.id,
          item: {
            type: "error",
            title: "Message is too long",
            failure: makeHarnessFailure({
              class: "validation_error",
              message: `Message exceeds ${HARNESS_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
            }),
          },
        });
        return;
      }
      if (
        harnessMessage.attachments.length === 0 &&
        harnessMessage.text.trimStart().startsWith("/")
      ) {
        const isEmptyCompaction =
          harnessMessage.text.trim().toLowerCase() === "/compact" && !projection.hasConversation;
        // Preparation may select a new provider; account commands still target the last native session.
        const nativeThreads = new Map(
          projection.harnessThreads
            .filter(
              (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
            )
            .map((candidate) => [candidate.id, candidate]),
        );
        const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
          (previous, candidate) =>
            candidate.ordinal < run.ordinal &&
            candidate.harnessThreadId !== null &&
            nativeThreads.has(candidate.harnessThreadId) &&
            (previous === undefined || candidate.ordinal > previous.ordinal)
              ? candidate
              : previous,
          undefined,
        );
        const nativeThread = nativeThreads.get(
          previousNativeRun?.harnessThreadId ??
            projection.thread.activeHarnessThreadId ??
            harnessThread.id,
        );
        const authInstanceId = nativeThread?.harnessInstanceId ?? run.harnessInstanceId;
        const authResult = isEmptyCompaction
          ? null
          : yield* Effect.result(
              harnessAuth.tryHandlePromptCommand({
                instanceId: authInstanceId,
                text: projectComposerContextForHarness({
                  text: harnessMessage.text,
                  records: harnessMessage.context?.records ?? [],
                }),
                hasAttachments: false,
                // A scheduled delivery keeps its task author's createdBy.
                sentByPerson:
                  harnessMessage.createdBy === "user" &&
                  harnessMessage.scheduledTaskId === undefined,
              }),
            );
        if (isEmptyCompaction || authResult?._tag === "Failure" || authResult?.success) {
          const now = yield* DateTime.now;
          const failure = isEmptyCompaction
            ? makeHarnessFailure({
                class: "validation_error",
                message: "Start a conversation before compacting this thread.",
              })
            : authResult?._tag === "Failure"
              ? makeHarnessFailure({
                  class: "permission_error",
                  message: authResult.failure.detail,
                })
              : undefined;
          const status = failure === undefined ? "completed" : "failed";
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: isEmptyCompaction ? "empty-compaction" : "harness-sign-out",
            status,
            now,
            startedAt: now,
            harnessInstanceId: authInstanceId,
            itemHarnessThreadId: nativeThread?.id ?? harnessThread.id,
            item:
              failure !== undefined
                ? {
                    type: "error",
                    title: isEmptyCompaction
                      ? "Cannot compact an empty thread"
                      : "Provider sign-out failed",
                    failure,
                  }
                : {
                    type: "command_execution",
                    title: "Provider signed out",
                    input: harnessMessage.text.trim(),
                    output: "Provider signed out",
                    exitCode: 0,
                  },
            harnessThreadUpdate: {
              ...harnessThread,
              status:
                harnessThread.status === "error"
                  ? "error"
                  : harnessThread.nativeThreadRef === null
                    ? "not_loaded"
                    : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      // Compacting only rewrites the conversation. A worktree removed after its work landed stays
      // removed; the next message recreates it. Automatic compactions restore it as before, so
      // a finished thread never gets this error without anyone asking to compact.
      if (
        isCompactionCommandMessage(harnessMessage) &&
        idleCompactionOf(harnessMessage) === undefined &&
        Option.isSome(yield* findRemovedWorktree(projection.thread))
      ) {
        const now = yield* DateTime.now;
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "removed-worktree-compaction",
          status: "failed",
          now,
          startedAt: now,
          harnessInstanceId: run.harnessInstanceId,
          itemHarnessThreadId: harnessThread.id,
          item: {
            type: "error",
            title: "Cannot compact without the thread's worktree",
            failure: makeHarnessFailure({
              class: "validation_error",
              message:
                "This thread's worktree was removed. Send a message to recreate it before compacting.",
            }),
          },
          harnessThreadUpdate: {
            ...harnessThread,
            status:
              harnessThread.status === "error"
                ? "error"
                : harnessThread.nativeThreadRef === null
                  ? "not_loaded"
                  : "idle",
            updatedAt: now,
          },
        });
        return;
      }
      const recreateResult = yield* Effect.result(restoreMissingWorktree(projection.thread));
      if (recreateResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recreateResult.failure;
        const { worktreePath } = projection.thread;
        // Git can refuse the checkout, e.g. while the branch is checked out in the project folder.
        // A folder still missing gets the same recovery as one the provider finds missing.
        const stillMissing =
          worktreePath !== null &&
          !(yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)));
        yield* settleStartFailure({
          signal: "worktree-recreate-failure",
          title: "Couldn't recreate thread workspace",
          error: recreateResult.failure,
          ...(stillMissing
            ? { code: WORKSPACE_MISSING_ERROR_CODE, message: missingWorkspaceMessage(worktreePath) }
            : { message: recreateResult.failure.message }),
        });
        return;
      }
      if (recreateResult.success !== undefined)
        yield* worktreeRestore.markSetupPending(recreateResult.success.worktreePath);
      const recreated =
        recreateResult.success ?? (yield* worktreeRestore.pendingSetup(projection.thread));
      if (recreated === undefined) yield* restoredSetup?.release ?? Effect.void;
      else {
        const { project, worktreePath } = recreated;
        const threadId = projection.thread.id;
        // Owned setups keep their terminal until their owner proves it drained.
        const drainSetup =
          restoredSetup === undefined
            ? Effect.void
            : restoredSetup.drain.pipe(
                Effect.catch((error) =>
                  Effect.logError("Restored workspace setup drain failed", { threadId, error }),
                ),
              );
        // Opening the setup terminal takes its own workspace lease.
        return {
          worktreeSetup: Effect.gen(function* () {
            const setupResult = yield* Effect.result(
              worktreeRestore
                .runSetupOnce(
                  worktreePath,
                  Effect.gen(function* () {
                    const setup = yield* setupScripts.runForThread({
                      threadId,
                      projectId: project.id,
                      projectCwd: project.workspaceRoot,
                      worktreePath,
                      project,
                      observeCompletion: {},
                      ...(restoredSetup === undefined
                        ? {}
                        : {
                            retainTerminalForDrain: true,
                            onTerminalAllocated: (
                              terminalId: string,
                              capture: TerminalManager.TerminalDrainHandle,
                            ) =>
                              restoredSetup.attach(
                                Effect.suspend(() =>
                                  terminals.closeAndDrain({ threadId, terminalId, capture }),
                                ).pipe(
                                  Effect.mapError(
                                    (cause) =>
                                      new RestoredWorktreeSetupDrainError({ threadId, cause }),
                                  ),
                                ),
                              ),
                          }),
                    });
                    if (setup.status === "started" && setup.completion) {
                      if (setup.async) {
                        // A composer may have scanned the worktree before the script linked its skills.
                        yield* setup.completion.pipe(
                          Effect.andThen(() =>
                            Option.isSome(harnessRegistry)
                              ? harnessRegistry.value.rescanWorkspace(worktreePath)
                              : Effect.void,
                          ),
                          Effect.forkDetach,
                        );
                      } else {
                        const { exitCode } = yield* setup.completion;
                        if (Option.isSome(harnessRegistry)) {
                          yield* harnessRegistry.value.rescanWorkspace(worktreePath);
                        }
                        if (exitCode !== 0)
                          return yield* new WorktreeSetupScriptFailedError({
                            worktreePath,
                            exitCode,
                          });
                      }
                    }
                    yield* worktreeRestore.setupDone(worktreePath);
                  }),
                  { recreated: recreateResult.success !== undefined },
                )
                .pipe(Effect.onError(() => drainSetup)),
            );
            if (setupResult._tag === "Failure") {
              yield* settleStartFailure({
                signal: "worktree-setup-failure",
                title: "Couldn't set up restored workspace",
                error: setupResult.failure,
                message: setupResult.failure.message,
              });
              return false;
            }
            return true;
          }),
        };
      }
      const inheritedBackgroundResult = yield* Effect.result(
        projectionStore.getInheritedBackgroundTurnItems({
          threadId: projection.thread.id,
          currentHarnessThreadId: harnessThread.id,
          currentRunOrdinal: run.ordinal,
        }),
      );
      if (inheritedBackgroundResult._tag === "Failure") {
        if (input.willRetry === true) return yield* inheritedBackgroundResult.failure;
        yield* settleStartFailure({
          signal: "runtime-recovery-read-failure",
          title: "Couldn't read thread state",
          error: inheritedBackgroundResult.failure,
        });
        return;
      }
      const inheritedBackgroundTurnItems = inheritedBackgroundResult.success;
      const harnessSessionId = harnessThread.harnessSessionId;
      const runControls = makeRunControls({
        threadId: projection.thread.id,
        runId: run.id,
        attemptId: attempt.id,
        harnessThreadId: harnessThread.id,
        runOrdinal: run.ordinal,
        worktreePath: projection.thread.worktreePath,
        inheritedBackgroundTurnItems,
      });
      const { isCurrentAttemptInStatus } = runControls;

      const resolvedPolicy = sharedPolicy ?? (yield* resolvePolicy);
      if (resolvedPolicy._tag === "Failure") {
        const error = resolvedPolicy.failure;
        if (error._tag !== "RuntimePolicyAboveCeilingError") return yield* error;
        yield* settleStartFailure({
          signal: "runtime-mode-above-ceiling",
          title: "Thread mode is above the policy limit",
          error,
          message: error.message,
        });
        return;
      }
      const resolvedRuntimePolicy = resolvedPolicy.success;
      yield* checkAdmission();
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const existingSessionProjection = projection.harnessSessions.find(
        (candidate) => candidate.id === harnessSessionId,
      );
      // A run that ended without completing can leave its provider turn projected as
      // running when the agent ignored Stop or an interrupt timed out. Every attempt
      // of such a run owns a possible abandoned turn, including attempts a steering
      // restart superseded, and the session cannot be reused until those turns stop.
      const abandonedTurns = abandonedHarnessTurns(projection, run, harnessThread.id);
      const abandonedTurn = abandonedTurns.at(-1)?.turn;
      let harnessTurns = projection.harnessTurns;
      if (abandonedTurn !== undefined) {
        const liveSession = yield* harnessSessions.get(harnessSessionId);
        if (Option.isSome(liveSession)) {
          // The run already ended without stopping its provider — a failed start, an
          // ignored Stop, or an interrupt that never confirmed. Recover that exact
          // turn before reusing its native conversation.
          const recovered = yield* Effect.result(
            liveSession.value.interruptTurn({
              harnessThread,
              harnessTurnId: abandonedTurn.id,
              requestRuntimeRestart: true,
            }),
          );
          if (recovered._tag === "Failure") {
            if (input.willRetry === true) return yield* recovered.failure;
            yield* settleStartFailure({
              signal: "harness-turn-recovery-failure",
              title: "Provider turn recovery failed",
              error: recovered.failure,
            });
            return;
          }
        }
        const completedAt = yield* DateTime.now;
        const repairEvents = yield* Effect.forEach(abandonedTurns, ({ turn, run: abandonedRun }) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "harness-turn.updated" as const,
              threadId: projection.thread.id,
              runId: abandonedRun.id,
              nodeId: turn.nodeId,
              harnessInstanceId: abandonedRun.harnessInstanceId,
              occurredAt: completedAt,
              payload: { ...turn, status: "interrupted" as const, completedAt },
            };
          }),
        );
        const repaired = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          keepEndedHarnessTurns: true,
          events: repairEvents,
        });
        if (!repaired.committed) return;
        // The harness reported how a turn ended while this start waited for it to stop. That can
        // change what this start must send, so read the stored outcome.
        if (repaired.storedEvents.length < repairEvents.length) return EARLIER_TURN_ENDED;
        const repairedTurns = new Map(
          repairEvents.map((event) => [event.payload.id, event.payload]),
        );
        harnessTurns = harnessTurns.map((turn) => repairedTurns.get(turn.id) ?? turn);
      }
      yield* checkAdmission();
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      if (admissionValid && !(yield* admissionValid)) return RETRY_ADMISSION;
      const sourceOrdinalWithinScope = yield* findBaselineSourceOrdinal(
        projection.runs,
        run,
        (messageId) =>
          projectionStore
            .getTurnItem({ threadId, itemId: idAllocator.derive.userTurnItem({ messageId }) })
            .pipe(Effect.orElseSucceed(() => null)),
        (checkpointId) =>
          projectionStore
            .getThreadRecords(threadId, ["checkpoints"], { checkpointIds: [checkpointId] })
            .pipe(Effect.orElseSucceed(() => ({ checkpoints: [] }))),
      );
      // A restarted run may already have edited the checkout. Even if its initial capture
      // timed out, keep the previous checkpoint as the fallback instead of snapshotting those edits.
      const baseline =
        run.startedAt !== null
          ? Effect.void
          : yield* runExecution.forkBaseline({
              appThread: projection.thread,
              run,
              checkpointScope,
              sourceOrdinalWithinScope,
            });
      const brokenNativeThread = harnessThread.status === "error";
      const initialNativeThreadId = brokenNativeThread
        ? undefined
        : harnessThread.nativeThreadRef?.nativeId;
      const fullTurnRecords = yield* Effect.cached(
        projection.omittedCompletedRuns
          ? projectionStore.getThreadRecords(threadId, ["runs", "attempts", "harnessTurns"])
          : Effect.succeed({
              runs: projection.runs,
              attempts: projection.attempts,
              harnessTurns: projection.harnessTurns,
            }),
      );
      const deliveredHere = (turn: OrchestrationV2ThreadProjection["harnessTurns"][number]) =>
        turn.harnessThreadId === harnessThread.id && isDeliveredHarnessTurn(turn);
      const hasDeliveredTurn = projection.harnessTurns.some(deliveredHere);
      const importedHarnessThreadId =
        initialNativeThreadId == null
          ? undefined
          : idAllocator.derive.harnessThread({
              driver: harnessThread.driver,
              harnessInstanceId: harnessThread.harnessInstanceId,
              nativeThreadId: initialNativeThreadId,
            });
      // An imported session whose history was never copied and that ran no turn here: X Code holds
      // nothing to carry into a fresh session, so a reply there would start an unrelated conversation.
      const requireExistingSession =
        importedHarnessThreadId !== undefined &&
        harnessThread.forkedFrom === null &&
        (harnessThread.id === importedHarnessThreadId ||
          harnessThread.id ===
            IdAllocator.deriveReimportedHarnessThread(
              importedHarnessThreadId,
              projection.thread.id,
            )) &&
        projection.thread.historyOrigin !== "v1_import" &&
        !hasDeliveredTurn &&
        // The start window holds only some completed runs, so it can leave out an older delivered turn.
        !(yield* fullTurnRecords).harnessTurns.some(deliveredHere);
      // Opened without the broken native id, a session that was not live starts fresh.
      const opensFreshSession =
        brokenNativeThread &&
        harnessThread.nativeThreadRef !== null &&
        !(yield* harnessSessions.isLive(harnessSessionId));
      const sessionResult = yield* Effect.result(
        harnessSessions.open({
          threadId: projection.thread.id,
          initialTurnAllowsPromptSuggestions: canSuggestPrompt({
            appThread: projection.thread,
            message,
            resume: manualResume,
            restartContinuationOfRunId: run.restartContinuationOfRunId,
          }),
          harnessSessionId,
          ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          expectedDriver: harnessThread.nativeThreadRef?.driver ?? harnessThread.driver,
          ...(existingSessionProjection === undefined
            ? {}
            : { resumeFromSession: existingSessionProjection }),
          ...(initialNativeThreadId == null ? {} : { initialNativeThreadId }),
          ...(requireExistingSession ? { requireExistingSession } : {}),
          ...(harnessThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialHarnessItemIdentityVersion: harnessThread.nativeMetadata.itemIdentityVersion,
              }),
        }),
      );
      if (sessionResult._tag === "Failure") {
        const failure = sessionResult.failure;
        const requiresSignIn =
          "cause" in failure &&
          isHarnessAdapterOpenSessionError(failure.cause) &&
          failure.cause.requiresSignIn === true;
        const workspaceMissing = failure._tag === "HarnessWorkspaceMissingError";
        if (input.willRetry === true && !requiresSignIn && !workspaceMissing) return yield* failure;
        yield* settleStartFailure({
          signal: "harness-session-open-failure",
          title: "Provider session failed to open",
          error: failure,
          ...(workspaceMissing
            ? { code: WORKSPACE_MISSING_ERROR_CODE, message: failure.message }
            : {}),
        });
        return;
      }
      const session = sessionResult.success;
      yield* checkAdmission();
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      // A compaction carries no inline history, so with a full summary still pending the native
      // session holds none of the conversation: compacting it would summarize nothing.
      if (
        session.injectHistory === undefined &&
        harnessMessage.attachments.length === 0 &&
        harnessMessage.text.trim().toLowerCase() === "/compact" &&
        (handoffs.some(
          (handoff) =>
            handoff.strategy === "full_thread_summary" &&
            (harnessThread.nativeThreadRef === null ||
              handoff.delivery?.nativeThreadId !== harnessThread.nativeThreadRef.nativeId ||
              handoff.delivery.status === "pending"),
        ) ||
          (harnessThread.nativeThreadRef === null &&
            !session.harnessSession.capabilities.checkpointing.harnessCanRollbackConversation &&
            nativeSessionMissesKeptTurns(projection, harnessThread, run, {
              allowPendingFreshSession: true,
            })))
      ) {
        const now = yield* DateTime.now;
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "empty-compaction",
          status: "failed",
          now,
          startedAt: now,
          harnessInstanceId: run.harnessInstanceId,
          itemHarnessThreadId: harnessThread.id,
          item: {
            type: "compaction",
            title: "Nothing to compact yet",
            driver: session.driver,
            summary:
              "This thread's earlier conversation reaches the agent with your next message. Send a message before compacting.",
          },
          harnessThreadUpdate: {
            ...harnessThread,
            status:
              harnessThread.status === "error"
                ? "error"
                : harnessThread.nativeThreadRef === null
                  ? "not_loaded"
                  : "idle",
            updatedAt: now,
          },
        });
        return;
      }
      const cutTurn = unsettledStoppedHarnessTurn(
        { runs: projection.runs, harnessTurns },
        run,
        harnessThread,
      );
      // A cut turn the provider did not keep may itself have carried an earlier stopped request,
      // which is lost with it, so keep asking back to a turn the provider kept.
      const droppedCutTurns: Array<NonNullable<typeof cutTurn>> = [];
      for (
        let candidate = cutTurn;
        candidate !== undefined &&
        session.nativeTurnKept !== undefined &&
        !(yield* (
          session
            .nativeTurnKept({ harnessThread, nativeTurnId: candidate.nativeTurnId })
            // As when the turn ends: an unknown answer resends the request rather than losing it.
            .pipe(Effect.orElseSucceed(() => false))
        ));
        candidate = unsettledStoppedHarnessTurn(
          { runs: projection.runs, harnessTurns },
          candidate.run,
          harnessThread,
        )
      ) {
        droppedCutTurns.push(candidate);
      }
      const earliestCutTurn = droppedCutTurns.at(-1);
      if (earliestCutTurn !== undefined) {
        // Settle them as a Stop would: mark each request dropped and take back their inline
        // context, so this turn resends all of it. Starting again reads the settled state.
        const occurredAt = yield* DateTime.now;
        const allocateEventId = () =>
          idAllocator.allocate.event({ threadId: projection.thread.id });
        // Its attempt starts before it delivers anything, so later inline deliveries are its own,
        // including handoffs carried from an earlier run that they still target.
        const cutStartedAt =
          projection.attempts.find(
            (candidate) => candidate.id === earliestCutTurn.run.activeAttemptId,
          )?.startedAt ?? earliestCutTurn.run.startedAt;
        const settled = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          whileHarnessTurnsStopped: droppedCutTurns.map((dropped) => dropped.turn.id),
          events: [
            ...(yield* Effect.forEach(droppedCutTurns, (dropped) =>
              Effect.map(allocateEventId(), (id) => ({
                id,
                type: "harness-turn.updated" as const,
                threadId: projection.thread.id,
                runId: dropped.run.id,
                nodeId: dropped.turn.nodeId,
                harnessInstanceId: dropped.run.harnessInstanceId,
                occurredAt,
                payload: { ...dropped.turn, promptDropped: true as const },
              })),
            )),
            ...(yield* Effect.forEach(
              projection.contextHandoffs.filter(
                (handoff) =>
                  handoff.delivery?.status === "inline" &&
                  handoff.delivery.nativeThreadId === harnessThread.nativeThreadRef?.nativeId &&
                  (droppedCutTurns.some((dropped) => handoff.targetRunId === dropped.run.id) ||
                    (cutStartedAt !== null &&
                      DateTime.isGreaterThanOrEqualTo(handoff.updatedAt, cutStartedAt))),
              ),
              ({ delivery: _delivery, ...handoff }) => {
                const owner =
                  droppedCutTurns.find((dropped) => handoff.targetRunId === dropped.run.id) ??
                  earliestCutTurn;
                return Effect.map(allocateEventId(), (id) => ({
                  id,
                  type: "context-handoff.updated" as const,
                  threadId: projection.thread.id,
                  runId: owner.run.id,
                  harnessInstanceId: owner.run.harnessInstanceId,
                  occurredAt,
                  payload: { ...handoff, updatedAt: occurredAt },
                }));
              },
            )),
          ],
        });
        if (!settled.committed && !(yield* isCurrentAttemptInStatus("starting"))) return;
        // The restarted start captures the same baseline; never let the two write at once.
        yield* baseline;
        // Refused for a current run: the harness reported how a turn ended during the check, so
        // read the stored outcome.
        if (!settled.committed) return EARLIER_TURN_ENDED;
        return CUT_TURN_SETTLED;
      }
      const preparedCompaction =
        session.applyPreparedCompaction === undefined ||
        // A prepared copy can end the run without a turn, which an owner's admission cannot settle.
        initialAdmission._tag === "admitted" ||
        cutTurn !== undefined ||
        abandonedTurn !== undefined ||
        nativeForkTransfer !== undefined ||
        handoffs.length > 0 ||
        sideChatHandoff !== undefined ||
        manualResume ||
        run.freshContext === true ||
        run.restartContinuationOfRunId !== undefined ||
        attempt.reason === "steering_restart" ||
        harnessThread.status === "error" ||
        projection.runs.some(
          (other) =>
            other.id !== run.id && other.harnessThreadId === harnessThread.id && isActiveRun(other),
        )
          ? undefined
          : yield* backgroundCompactions.ready(harnessThread.id);
      if (preparedCompaction !== undefined) {
        const applied = yield* applyPreparedCompaction({
          compaction: preparedCompaction,
          applyPreparedCompaction: session.applyPreparedCompaction!,
          discard: session.discardPreparedCompaction,
          sessionThreshold: yield* (
            session.compactionThreshold?.(preparedCompaction.sourceNativeThreadId) ??
            Effect.undefined
          ),
          blocked: session.preparedCompactionBlocked?.(harnessThread) ?? Effect.succeed(false),
          message: isCompactionCommandMessage(harnessMessage)
            ? "compaction"
            : isSlashCommandMessage(harnessMessage)
              ? "other_slash"
              : "normal",
          run,
          rootNode,
          attempt,
          harnessThread,
          projection: { ...projection, ...(yield* fullTurnRecords) },
          driver: session.driver,
        });
        if (applied === "settled" || applied === "stopped") return;
        if (applied === "switched") {
          yield* baseline;
          return CUT_TURN_SETTLED;
        }
      }
      const loadFromHarness = Effect.fn("HarnessTurnStartService.loadFromHarness")(function* (
        load: Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapter.HarnessAdapterError>,
      ) {
        const loaded = yield* Effect.result(load);
        if (loaded._tag === "Success") return loaded.success;
        if (input.willRetry === true && !outcomeUnknown(loaded.failure)) {
          return yield* loaded.failure;
        }
        yield* settleStartFailure({
          signal: "harness-thread-load-failure",
          title: "Provider turn failed to start",
          error: loaded.failure,
        });
        return undefined;
      });
      let effectiveHandoffs = handoffs;
      let resumeFellBack = false;
      const slashCommand = isSlashCommandMessage(harnessMessage);
      const goalDriver =
        session.driver === "codex" ||
        session.driver === "claudeAgent" ||
        session.harnessSession.capabilities.turns.supportsNativeGoals === true;
      const goalCommand = goalDriver && parseGoalCommand(harnessMessage) !== null;
      const followUp = resumeSource ?? run;
      const opensThread =
        followUp.ordinal === 1 &&
        !projection.attempts.some(
          (candidate) => candidate.runId === followUp.id && candidate.reason === "steering_restart",
        );
      const promptMessage = withMessageReferences(harnessMessage, session, opensThread);
      // Keep the item ID in the handoff so the next turn knows the retry delivered it.
      const historyWithPromptReference = (
        items: ReadonlyArray<ProjectionStore.HarnessSwitchHistoryItem>,
      ) =>
        promptMessage.text === harnessMessage.text
          ? items
          : items.map((item) =>
              "type" in item && item.type === "user_message" && item.messageId === harnessMessage.id
                ? { ...item, text: promptMessage.text }
                : item,
            );
      const { promptText, promptAttachments, carriedSteerMessageIds } = yield* restartSteerPrompt({
        attempt,
        attempts: projection.attempts,
        harnessMessage: promptMessage,
        manualResume,
        session,
      }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore));
      // Part of the user text, so every way a turn starts carries it, after the user's own words.
      const userText =
        run.outputSchema === undefined || goalCommand || isHarnessCommand(harnessMessage)
          ? promptText
          : `${promptText}\n\n${outputInstructions(run.outputSchema)}`;
      // A scheduled side session can leave the last visible answer outside the conversation we resume.
      // An undelivered send stays in the retry handoff until a prompt reaches the provider.
      const earlierRuns = projection.runs.filter((source) => source.ordinal < followUp.ordinal);
      let firstSend = followUp;
      let previous = earlierRuns.pop();
      while (
        previous !== undefined &&
        previous.ordinal === firstSend.ordinal - 1 &&
        previous.status === "failed" &&
        !previous.freshContext &&
        previous.harnessThreadId === harnessThread.id &&
        !deliveredRunIds().has(previous.id)
      ) {
        firstSend = previous;
        previous = earlierRuns.pop();
      }
      const eligibleReply = (reply: typeof message) =>
        reply.createdBy === "user" &&
        reply.scheduledTaskId === undefined &&
        reply.notification === undefined &&
        !reply.context?.records.some((record) => record.kind === "response") &&
        !isSlashCommandMessage(reply);
      let scheduledContext = "";
      // An answered question continued a scheduled session, whose reply the conversation never saw.
      const continuedScheduledSession = (continued: typeof run) => {
        const session = projection.harnessThreads.find(
          (candidate) => candidate.id === continued.harnessThreadId,
        );
        const first = projection.runs.find(
          (candidate) => candidate.ordinal === session?.firstRunOrdinal,
        );
        return first !== undefined && isScheduledFreshRun(first, projection.turnItems);
      };
      let previousIsScheduled = false;
      if (
        previous !== undefined &&
        previous.ordinal === firstSend.ordinal - 1 &&
        previous.status === "completed" &&
        previous.harnessThreadId !== harnessThread.id &&
        // An answer continuing the session that asked replies to its question, not to this report.
        harnessMessage.askingHarnessThreadId !== harnessThread.id &&
        previous.completedAt !== null &&
        DateTime.isGreaterThanOrEqualTo(firstSend.requestedAt, previous.completedAt) &&
        !run.freshContext &&
        !followUp.freshContext &&
        (!manualResume ||
          (unsentResumeMessage !== undefined && !deliveredRunIds().has(followUp.id))) &&
        attempt.reason !== "steering_restart" &&
        eligibleReply(harnessMessage) &&
        (previous.freshContext === true ||
          (previousIsScheduled = continuedScheduledSession(previous)))
      ) {
        // Let read failures stop the turn. Sending a bare confirmation could approve an older offer.
        const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemRunIds: [previous.id],
          turnItemTypes: ["user_message", "assistant_message"],
        });
        const original =
          firstSend === followUp
            ? harnessMessage
            : yield* projectionStore.getRunMessage(threadId, firstSend.id);
        if (
          original &&
          eligibleReply(original) &&
          (previousIsScheduled || isScheduledFreshRun(previous, turnItems))
        ) {
          const answer = turnItems.findLast(
            (item) =>
              item.type === "assistant_message" &&
              item.harnessThreadId === previous.harnessThreadId,
          );
          if (
            answer?.type === "assistant_message" &&
            answer.status === "completed" &&
            !answer.streaming &&
            answer.phase !== "commentary" &&
            answer.phase !== "partial_answer"
          ) {
            scheduledContext = scheduledResponseContext(answer.text);
          }
        }
      }
      // The provider turn marks cancellation work delivered; restart continuations use their own text or resume natively.
      const noteContinuation = isRestartNoteContinuation(
        run,
        projection.runs,
        projection.harnessTurns,
        projection.attempts,
      );
      const compactionMessageIds = () => commandMessageIds;
      const restartCancelledWork = pendingRestartCancelledBackgroundWork({
        runs: projection.runs,
        harnessTurns: projection.harnessTurns,
        compactionMessageIds,
        run,
        attempts: projection.attempts,
      });
      // The turn start context omits settled tasks, so read them only after a Stop disposed some.
      // A failed read fails the start: a turn that ran without the note would count as telling it.
      const stoppedRunIds = stoppedRunIdsOnHarnessThread(projection.runs, run.harnessThreadId);
      const interruptedTasks =
        stoppedRunIds.length === 0 || compactionMessageIds().has(run.userMessageId)
          ? []
          : (yield* projectionStore.getThreadRecords(projection.thread.id, ["subagents"], {
              subagentRunIds: stoppedRunIds,
              subagentStatuses: ["interrupted"],
            })).subagents;
      const pendingTasks = (
        records: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "harnessTurns">,
      ) =>
        pendingStoppedDelegatedTasks({
          ...records,
          harnessThreadId: run.harnessThreadId,
          compactionMessageIds: compactionMessageIds(),
          subagents: interruptedTasks,
        });
      // A held queue can complete last even though an earlier completion was requested later.
      const candidates = interruptedTasks.length === 0 ? [] : pendingTasks(projection);
      const stoppedTasks =
        candidates.length > 0 && projection.omittedCompletedRuns
          ? pendingTasks(yield* fullTurnRecords)
          : candidates;
      const stoppedPullRequestWatches = compactionMessageIds().has(run.userMessageId)
        ? []
        : pendingStoppedPullRequestWatches({
            harnessThreadId: run.harnessThreadId,
            runs: projection.runs,
            harnessTurns: projection.harnessTurns,
            attempts: projection.attempts,
            pullRequests: projection.thread.pullRequests,
            compactionMessageIds: compactionMessageIds(),
          });
      const turnContext = [
        !compactionMessageIds().has(run.userMessageId) &&
        previousTurnInterruptedOnFailure({ run, runs: projection.runs, harnessTurns })
          ? SERVER_FAILURE_INTERRUPT_NOTE
          : "",
        restartCancelledWork.length === 0
          ? ""
          : restartCancelledBackgroundWorkNote(restartCancelledWork),
        stoppedTasks.length === 0 ? "" : stoppedDelegatedTasksNote(stoppedTasks),
        stoppedPullRequestWatches.length === 0
          ? ""
          : stoppedPullRequestWatchesNote(stoppedPullRequestWatches),
        scheduledContext,
      ]
        .filter((part) => part !== "")
        .join("\n\n");
      const tokenCap = yield* handoffTokenCapConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
      );
      const handoffContextForThread = (loadedHarnessThread: OrchestrationV2HarnessThread) => {
        const measuredContext = latestNativeContextUsage(projection, harnessThread);
        const previousSelection =
          measuredContext?.modelSelection ??
          projection.runs.findLast(
            (source) =>
              source.ordinal < run.ordinal &&
              source.startedAt !== null &&
              source.harnessThreadId === harnessThread.id,
          )?.modelSelection;
        const sameSelection =
          previousSelection === undefined ||
          modelSelectionsEqual(previousSelection, run.modelSelection);
        const sameNativeThread =
          loadedHarnessThread.nativeThreadRef?.nativeId === harnessThread.nativeThreadRef?.nativeId;
        const threadUsage = loadedHarnessThread.contextUsage ?? harnessThread.contextUsage;
        const previousUsage = measuredContext
          ? { ...threadUsage, ...measuredContext.usage }
          : threadUsage;
        const reuseTelemetry =
          sameSelection ||
          (previousSelection !== undefined &&
            session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);
        const knownModelWindow = session.getModelContextWindow?.(
          run.modelSelection,
          resolvedRuntimePolicy.cwd,
        );
        const handoffUsage = contextUsageForHandoff({
          sameNativeThread,
          sameSelection,
          reuseTelemetry,
          previousUsage,
          knownModelWindow,
        });
        const settledHandoffs = projection.contextHandoffs.filter(
          (handoff) =>
            handoff.toHarnessThreadId === harnessThread.id &&
            handoff.delivery?.nativeThreadId === loadedHarnessThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status !== "pending",
        );
        const deliveredItemIds = new Set(
          settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
        );
        const coveredItemIds = new Set([
          ...deliveredItemIds,
          ...settledHandoffs.flatMap((handoff) => [
            ...(handoff.history?.omittedItemIds ?? []),
            ...(handoff.delivery?.omittedItemIds ?? []),
          ]),
        ]);
        const coveredRuns = settledHandoffs.flatMap(
          (handoff) => handoff.history?.omittedRuns ?? [],
        );
        const isCovered = (item: Pick<OrchestrationV2TurnItem, "id" | "runId" | "ordinal">) =>
          coveredItemIds.has(item.id) ||
          coveredRuns.some((run) => run.runId === item.runId && item.ordinal <= run.throughOrdinal);
        const droppedAttemptIds = new Set(
          projection.harnessTurns
            .filter((turn) => !isDeliveredHarnessTurn(turn))
            .map((turn) => turn.runAttemptId),
        );
        const acceptedAttempts = projection.attempts.filter(
          (source) =>
            source.harnessThreadId === harnessThread.id && deliveredAttemptIds.has(source.id),
        );
        // Without telemetry a handoff's budget includes every native input accepted since /compact.
        const nativeContextEstimate = Effect.fnUntraced(function* (
          budgetHarnessThread: OrchestrationV2HarnessThread,
          compactedBy: OrchestrationV2Run | undefined,
        ) {
          if (!sameNativeThread) return 0;
          if (compactedBy !== undefined) {
            // The projection always holds the last completed run, so it shows whether any ran since.
            const ranSince = new Set(
              projection.runs
                .filter((source) => runRanAfter(source, compactedBy))
                .map((source) => source.id),
            );
            if (
              !acceptedAttempts.some(
                (source) => source.runId !== run.id && ranSince.has(source.runId),
              ) &&
              !settledHandoffs.some((handoff) =>
                ranSince.has(handoff.delivery?.runId ?? handoff.targetRunId),
              )
            )
              return 0;
          }
          const records = yield* fullTurnRecords;
          const delivered = new Set(
            records.harnessTurns.filter(isDeliveredHarnessTurn).map((turn) => turn.runAttemptId),
          );
          const compactedRunIds = new Set(
            compactedBy === undefined
              ? []
              : records.runs
                  .filter((source) => !runRanAfter(source, compactedBy))
                  .map((source) => source.id),
          );
          const accepted = records.attempts.filter(
            (source) =>
              source.harnessThreadId === harnessThread.id &&
              delivered.has(source.id) &&
              !compactedRunIds.has(source.runId),
          );
          const nativeHandoffItemIds =
            compactedBy === undefined
              ? deliveredItemIds
              : new Set(
                  settledHandoffs
                    .filter(
                      (handoff) =>
                        !compactedRunIds.has(handoff.delivery?.runId ?? handoff.targetRunId),
                    )
                    .flatMap((handoff) => handoff.delivery?.itemIds ?? []),
                );
          const nativeInputRunIds = new Set(
            accepted
              .filter(
                (source) =>
                  source.nativeThreadId !== undefined &&
                  source.nativeThreadId === loadedHarnessThread.nativeThreadRef?.nativeId,
              )
              .map((source) => source.runId),
          );
          const legacyInputRunIds = new Set(
            accepted
              .filter((source) => source.nativeThreadId === undefined)
              .map((source) => source.runId),
          );
          const legacyRecoveredRunIds = new Set(
            records.runs
              .filter(
                (source) =>
                  source.harnessThreadId === harnessThread.id &&
                  settledHandoffs.some(
                    (handoff) =>
                      handoff.strategy === "full_thread_summary" &&
                      handoff.fromHarnessThreadIds.includes(harnessThread.id) &&
                      source.ordinal >= handoff.coveredRunOrdinals.from &&
                      source.ordinal <= handoff.coveredRunOrdinals.to,
                  ),
              )
              .map((source) => source.id),
          );
          const rolledBackRunIds = new Set(
            records.runs
              .filter((source) => source.status === "rolled_back")
              .map((source) => source.id),
          );
          return yield* projectionStore.sumTurnStartHistory(
            input.threadId,
            (item) => {
              const acceptedNatively =
                item.harnessThreadId === harnessThread.id &&
                item.runId !== null &&
                (nativeInputRunIds.has(item.runId) ||
                  (legacyInputRunIds.has(item.runId) &&
                    !isCovered(item) &&
                    !legacyRecoveredRunIds.has(item.runId) &&
                    !rolledBackRunIds.has(item.runId)));
              if (
                item.runId === run.id ||
                (!acceptedNatively && !nativeHandoffItemIds.has(item.id))
              )
                return 0;
              const historical = historicalMessage(item);
              const nativeAttachments =
                item.type === "user_message" && acceptedNatively
                  ? attachmentTokenAllowance(item.attachments)
                  : 0;
              return (
                (historical === null ? 0 : estimateTextTokens(historical.text)) + nativeAttachments
              );
            },
            handoffWindow({ harnessThread: budgetHarnessThread, modelContextWindow }),
          );
        });
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
        const missedRuns = projection.runs.filter(
          (source) =>
            source.ordinal < run.ordinal &&
            source.harnessThreadId === harnessThread.id &&
            (source.status === "failed" ||
              source.status === "interrupted" ||
              (source.status === "cancelled" && droppedAttemptIds.has(source.activeAttemptId))) &&
            !deliveredAttemptIds.has(source.activeAttemptId),
        );
        const missedRunIds = new Set(missedRuns.map((source) => source.id));
        return {
          sameNativeThread,
          handoffUsage,
          deliveredItemIds,
          isCovered,
          acceptedAttempts,
          missedRuns,
          missedRunIds,
          budget: Effect.gen(function* () {
            // Adapters that report usage on the harness thread reset it there when they compact.
            const compactedBy =
              handoffUsage === null || measuredContext === undefined
                ? undefined
                : compactionSinceUsage(projection, harnessThread.id, measuredContext.reportedAt);
            const budgetHarnessThread = {
              ...loadedHarnessThread,
              contextUsage: compactedBy === undefined ? handoffUsage : null,
            };
            return handoffBudget({
              tokenCap,
              modelContextWindow,
              userText: turnContext === "" ? userText : `${turnContext}\n\n${userText}`,
              attachments: promptAttachments,
              harnessThread: budgetHarnessThread,
              nativeContextEstimate:
                budgetHarnessThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate(budgetHarnessThread, compactedBy)
                  : 0,
            });
          }),
        };
      };
      const prepareRetryHandoff = Effect.fn("HarnessTurnStartService.prepareRetryHandoff")(
        function* (context: ReturnType<typeof handoffContextForThread>) {
          const { missedRunIds, isCovered, missedRuns, acceptedAttempts } = context;
          const missedHistory =
            missedRunIds.size === 0
              ? []
              : (yield* projectionStore.getHarnessSwitchHistory(input.threadId, [
                  ...missedRunIds,
                ])).flatMap((item) => ("skipped" in item ? [] : [item]));
          const missedItems = missedHistory.filter(
            (item) => !isCovered(item) && ("unread" in item || historicalMessage(item) !== null),
          );
          // The resume fallback summary already covers every earlier run in order. A
          // retry copy after it would rank older missed requests as the newest history.
          // A reused rewound handoff ends at the failed predecessor, so later runs still need it.
          const handoffs =
            missedItems.length === 0 || (resumeFellBack && rewoundHandoff === undefined)
              ? []
              : [
                  yield* contextHandoffService.prepareHarnessHandoff({
                    threadId: projection.thread.id,
                    targetRunId: run.id,
                    transferId: null,
                    fromHarnessThreadIds: [harnessThread.id],
                    toHarnessThreadId: harnessThread.id,
                    fromHarnessInstanceId: run.harnessInstanceId,
                    toHarnessInstanceId: run.harnessInstanceId,
                    coveredRunOrdinals: {
                      from: missedRuns[0]!.ordinal,
                      to: missedRuns.at(-1)!.ordinal,
                    },
                    strategy: "delta_since_target_last_seen",
                    items: historyWithPromptReference(missedItems),
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ];
          // History delivery (inline or injected) is text only, so missed images ride on prompts
          // until a later run's is accepted. Slash command starts carry none. A missed run's
          // own accepted attempt predates its unsent steering input, so it does not count.
          const runsById = new Map(projection.runs.map((source) => [source.id, source]));
          let lastPromptOrdinal = 0;
          for (const attempt of acceptedAttempts) {
            if (missedRunIds.has(attempt.runId)) continue;
            const source = runsById.get(attempt.runId);
            if (source === undefined) continue;
            if (commandMessageIds.has(source.userMessageId)) continue;
            lastPromptOrdinal = Math.max(lastPromptOrdinal, source.ordinal);
          }
          const attachments = missedHistory.flatMap((item) =>
            "type" in item &&
            item.type === "user_message" &&
            item.runId !== null &&
            (runsById.get(item.runId)?.ordinal ?? 0) > lastPromptOrdinal
              ? item.attachments
              : [],
          );
          return { handoffs, attachments };
        },
      );
      const handoffRuns = yield* Effect.cached(
        projection.omittedCompletedRuns
          ? projectionStore
              .getThreadRecords(threadId, ["runs"])
              .pipe(Effect.map((records) => records.runs))
          : Effect.succeed(projection.runs),
      );
      const prepareRecoveryHandoff = Effect.fn("HarnessTurnStartService.prepareRecoveryHandoff")(
        function* () {
          const runs = yield* handoffRuns;
          const { turnItems: prompts } = yield* projectionStore.getThreadRecords(
            input.threadId,
            ["turnItems"],
            { turnItemTypes: ["user_message"] },
          );
          const boundary = contextBoundaryOrdinal({ runs, turnItems: prompts });
          const from = Math.max(1, boundary);
          // One kept-run predicate feeds both the stored range and the item filter below, so
          // coverage cannot claim a run the filter excludes. Seeding at `from` preserves
          // `to >= from` when no kept run exists.
          const isIncludedRun = (source: OrchestrationV2Run) =>
            source.ordinal >= boundary &&
            source.ordinal < run.ordinal &&
            source.status !== "rolled_back";
          const includedRunIds = new Set<OrchestrationV2Run["id"]>();
          let to = from;
          for (const source of runs) {
            if (!isIncludedRun(source)) continue;
            includedRunIds.add(source.id);
            to = Math.max(to, source.ordinal);
          }
          const items = [
            ...(boundary === 0
              ? yield* ContextHandoffService.readInheritedHandoffItems(
                  projectionStore,
                  projection.thread,
                )
              : []),
            ...historyWithPromptReference(
              (yield* projectionStore.getHarnessSwitchHistory(input.threadId, [
                ...includedRunIds,
                ...(boundary === 0 ? [null] : []),
              ])).flatMap((item) => ("skipped" in item ? [] : [item])),
            ),
          ];
          // Rolling back every earlier run (editing the only message) leaves nothing to carry
          // over: the fresh session needs no summary, and an empty one shows as a handoff.
          if (items.length === 0) return undefined;
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "harness_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareHarnessHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromHarnessThreadIds: [harnessThread.id],
            toHarnessThreadId: harnessThread.id,
            fromHarnessInstanceId: harnessThread.harnessInstanceId,
            toHarnessInstanceId: run.harnessInstanceId,
            coveredRunOrdinals: { from, to },
            strategy: "full_thread_summary",
            runs,
            items,
            createdAt,
          });
          return { handoff, transferId, createdAt };
        },
      );
      const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
      const withRecoveryHandoff = (handoff: OrchestrationV2ContextHandoff | undefined) => {
        if (handoff === undefined || handoff === rewoundHandoff) return effectiveHandoffs;
        // Delivery ranks later handoffs as newer history. Pending handoffs from
        // earlier runs predate this summary; handoffs for this run (harness-switch
        // delta, merge-back) are newer and must stay last.
        return [
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
          handoff,
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId === run.id),
        ];
      };
      let resumedRetryHandoff: Effect.Success<ReturnType<typeof prepareRetryHandoff>> | undefined;
      let resumedHandoffContext: ReturnType<typeof handoffContextForThread> | undefined;
      let portableForkFallback: OrchestrationV2ContextHandoff | undefined;
      let recoveryTurnItem: OrchestrationV2TurnItem | undefined;
      // The summary handoff, its transfer and the item showing it, for a turn moved to a fresh session.
      const recoveryRecords = Effect.fn("HarnessTurnStartService.recoveryRecords")(function* () {
        if (rewoundHandoff !== undefined)
          return { handoff: rewoundHandoff, turnItem: undefined, events: [] };
        const recovery = yield* recoveryHandoff;
        if (recovery === undefined) return { handoff: undefined, turnItem: undefined, events: [] };
        const { handoff, transferId, createdAt } = recovery;
        // A session no prompt reached has nothing to recover; its stopped messages still go along.
        const hadConversation =
          harnessThread.forkedFrom !== null ||
          projection.thread.historyOrigin === "v1_import" ||
          (yield* fullTurnRecords).harnessTurns.some(deliveredHere);
        const previousRun = projection.runs.findLast(
          (candidate) =>
            candidate.harnessThreadId === harnessThread.id &&
            candidate.ordinal < run.ordinal &&
            candidate.startedAt !== null,
        );
        // Stable per run so a retried start reuses the reserved run-start position.
        const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
          runId,
          signal: "resume-fallback-handoff",
        });
        const handoffTurnItem: OrchestrationV2TurnItem = {
          id: handoffTurnItemId,
          threadId: projection.thread.id,
          runId,
          nodeId: rootNode.id,
          harnessThreadId: harnessThread.id,
          harnessTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // The summary is delivered ahead of this run's own handoffs and message.
          ordinal: yield* turnItemPositions.allocate({
            threadId: projection.thread.id,
            turnItemId: handoffTurnItemId,
            runId,
            runOrdinal: run.ordinal,
            placement: "run_start",
          }),
          status: "completed",
          title: "Recovered context",
          startedAt: createdAt,
          completedAt: createdAt,
          updatedAt: createdAt,
          type: "handoff",
          contextHandoffId: handoff.id,
          fromHarnessThreadIds: handoff.fromHarnessThreadIds,
          toHarnessThreadId: handoff.toHarnessThreadId,
          fromHarnessInstanceIds: [harnessThread.harnessInstanceId],
          toHarnessInstanceId: run.harnessInstanceId,
          fromModelSelections: previousRun === undefined ? [] : [previousRun.modelSelection],
          toModel: run.modelSelection.model,
          strategy: handoff.strategy,
          summary: handoff.summaryText,
        };
        const events: Array<OrchestrationV2DomainEvent> = [
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-handoff.updated",
            threadId: projection.thread.id,
            runId: run.id,
            harnessInstanceId: run.harnessInstanceId,
            occurredAt: createdAt,
            payload: handoff,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-transfer.updated",
            threadId: projection.thread.id,
            runId: run.id,
            harnessInstanceId: run.harnessInstanceId,
            occurredAt: createdAt,
            payload: {
              id: transferId,
              type: "harness_handoff",
              sourceThreadId: projection.thread.id,
              targetThreadId: projection.thread.id,
              sourcePoint: { threadId: projection.thread.id },
              basePoint: null,
              sourceHarnessInstanceId: harnessThread.harnessInstanceId,
              targetHarnessInstanceId: run.harnessInstanceId,
              targetRunId: run.id,
              status: "resolved_portable",
              resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
              createdBy: "system",
              error: null,
              createdAt,
              updatedAt: createdAt,
              consumedAt: null,
            },
          },
        ];
        return { handoff, turnItem: hadConversation ? handoffTurnItem : undefined, events };
      });
      // A fresh session would orphan background work still running on the native thread.
      const hasPendingWork = (thread: OrchestrationV2HarnessThread) =>
        session.hasPendingBackgroundWorkForThread?.(thread, { includeSubagents: true }) ??
        session.hasPendingBackgroundWork ??
        Effect.succeed(false);
      const loadHarnessThread = Effect.gen(function* () {
        if (nativeForkTransfer !== undefined) {
          const sourceRunId = nativeForkTransfer.sourcePoint.runId;
          const sourceProjection = yield* projectionStore.getThreadRecords(
            nativeForkTransfer.sourceThreadId,
            ["runs", "harnessThreads", "attempts", "harnessTurns"],
            sourceRunId === undefined
              ? { runIds: [], harnessThreadIds: [], attemptIds: [], harnessTurnIds: [] }
              : { forkSource: { point: { type: "run", runId: sourceRunId }, withLaterWork: true } },
          );
          const sourceRun = sourceProjection.runs.find((candidate) => candidate.id === sourceRunId);
          const sourceHarnessThread = sourceProjection.harnessThreads.find(
            (candidate) => candidate.id === sourceRun?.harnessThreadId,
          );
          const sourceAttempt = sourceProjection.attempts.find(
            (candidate) => candidate.id === sourceRun?.activeAttemptId,
          );
          const sourceHarnessTurn =
            latestHarnessTurnForAttempt(sourceProjection.harnessTurns, sourceAttempt?.id) ??
            sourceProjection.harnessTurns.find(
              (candidate) => candidate.id === sourceAttempt?.harnessTurnId,
            );
          if (sourceRun === undefined || sourceHarnessThread === undefined) {
            return yield* new HarnessTurnStartError({
              runId,
              cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
            });
          }
          // The source may have started a turn after dispatch planned this fork.
          const sourceBusy = sourceProjection.runs.some(
            (candidate) => candidate.ordinal > sourceRun.ordinal && isActiveRun(candidate),
          );
          let nativeForkFailure: string | undefined;
          if (
            nativeFork.isFor(session) ||
            ((sourceRun.status === "completed" || sourceRun.status === "waiting") &&
              (!sourceBusy ||
                canForkBusySourceNatively(
                  session.harnessSession.capabilities,
                  sourceHarnessTurn?.nativeTurnRef != null,
                )))
          ) {
            const sourceMessage = (yield* projectionStore.getThreadRecords(
              nativeForkTransfer.sourceThreadId,
              ["messages"],
              { messageIds: [sourceRun.userMessageId] },
            )).messages.find((message) => message.id === sourceRun.userMessageId);
            const settledFork = yield* nativeFork.run(
              session,
              {
                harnessSessionId,
                harnessThreadId: harnessThread.id,
                runOrdinal: run.ordinal,
              },
              session.forkThread({
                sourceHarnessThread,
                sourceRunHasAssistantMessage: projectionStore
                  .getThreadRecords(nativeForkTransfer.sourceThreadId, ["messages"], {
                    messageRunIds: [sourceRun.id],
                    messageRoles: ["assistant"],
                    recentMessageLimit: 1,
                  })
                  .pipe(
                    Effect.map(({ messages }) => messages.length > 0),
                    Effect.orElseSucceed(() => true),
                  ),
                sourceHarnessTurns: sourceProjection.harnessTurns,
                targetThreadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                ...(sourceHarnessTurn === undefined ? {} : { harnessTurnId: sourceHarnessTurn.id }),
                ...(sourceMessage === undefined ? {} : { message: sourceMessage }),
              }),
            );
            if (Option.isNone(settledFork)) return NATIVE_FORK_PENDING;
            const forked = settledFork.value;
            if (forked._tag === "Success") return forked.success;
            if (input.willRetry === true) return yield* forked.failure;
            if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
            // Retries are spent (e.g. the source's native session is gone): start fresh with portable history.
            yield* Effect.logWarning("Starting a native fork in a fresh native session", {
              driver: session.driver,
              harnessThreadId: harnessThread.id,
              sourceHarnessThreadId: sourceHarnessThread.id,
              runId,
              errorTag: forked.failure._tag,
            });
            nativeForkFailure = makeHarnessFailure({
              cause: forked.failure,
              message: startFailureMessage(forked.failure),
              class: "harness_error",
            }).message;
          }
          const nativeForkFailed = nativeForkFailure !== undefined;
          const history = yield* ContextHandoffService.readForkHistoryItems(
            projectionStore,
            sourceRun,
            projection.thread,
          );
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareHarnessHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId: nativeForkTransfer.id,
            fromHarnessThreadIds: [sourceHarnessThread.id],
            toHarnessThreadId: harnessThread.id,
            fromHarnessInstanceId: sourceRun.harnessInstanceId,
            toHarnessInstanceId: run.harnessInstanceId,
            coveredRunOrdinals: ContextHandoffService.visibleDeltaRunOrdinals(
              history,
              history.items,
            ),
            strategy: "full_thread_summary",
            items: history.items,
            runs: history.runs,
            createdAt,
          });
          const loaded = yield* loadFromHarness(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              harnessSessionId,
              existingHarnessThread: nativeForkFailed
                ? { ...harnessThread, nativeThreadRef: null, forkedFrom: null }
                : { ...harnessThread, forkedFrom: null },
              ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
              // The failed fork may have left the adapter's session half-switched.
              ...(nativeForkFailed ? { forceNewNativeThread: true } : {}),
            }),
          );
          if (loaded === undefined) return undefined;
          portableForkFallback = handoff;
          effectiveHandoffs = [handoff, ...effectiveHandoffs];
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                harnessInstanceId: run.harnessInstanceId,
                occurredAt: createdAt,
                payload: handoff,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated",
                threadId: projection.thread.id,
                runId: run.id,
                harnessInstanceId: run.harnessInstanceId,
                occurredAt: createdAt,
                payload: {
                  ...nativeForkTransfer,
                  targetHarnessInstanceId: run.harnessInstanceId,
                  status: "resolved_portable",
                  resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                  error: null,
                  updatedAt: createdAt,
                },
              },
              ...(nativeForkFailure === undefined
                ? []
                : [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                      type: "turn-item.updated" as const,
                      threadId: projection.thread.id,
                      runId: run.id,
                      harnessInstanceId: run.harnessInstanceId,
                      occurredAt: createdAt,
                      payload: {
                        id: idAllocator.derive.runSignalTurnItem({
                          runId,
                          signal: "native-fork-fallback",
                        }),
                        threadId: projection.thread.id,
                        runId,
                        nodeId: rootNode.id,
                        harnessThreadId: harnessThread.id,
                        harnessTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal:
                          Math.max(
                            0,
                            ...projection.turnItems
                              .filter((item) => item.runId === runId)
                              .map((item) => item.ordinal),
                          ) + 1,
                        status: "completed" as const,
                        title: "Native fork failed",
                        startedAt: createdAt,
                        completedAt: createdAt,
                        updatedAt: createdAt,
                        type: "system_notice" as const,
                        message: `Could not fork the source conversation natively (${nativeForkFailure}). Started a fresh session with its history.`,
                      },
                    },
                  ]),
            ],
          });
          return loaded;
        }
        if (harnessThread.nativeThreadRef === null) {
          // Pass the stored provider row for adoption; adapter-minted duplicates make activeHarnessThreadId flap.
          const loaded = yield* loadFromHarness(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              harnessSessionId,
              existingHarnessThread: harnessThread,
              ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
            }),
          );
          if (loaded === undefined) return undefined;
          // Non-truncating harnesses clear nativeThreadRef on rollback; replay kept turns into the fresh session.
          const nativeSessionLacksKeptTurns =
            rewoundHandoff === undefined &&
            !session.harnessSession.capabilities.checkpointing.harnessCanRollbackConversation &&
            nativeSessionMissesKeptTurns(projection, loaded, run);
          if (nativeSessionLacksKeptTurns) {
            const {
              handoff,
              turnItem: handoffTurnItem,
              events: recoveryEventList,
            } = yield* recoveryRecords();
            const recoveryWrite = yield* eventSink.writeIfRunCurrent({
              threadId: projection.thread.id,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              events: recoveryEventList,
            });
            if (!recoveryWrite.committed) return undefined;
            effectiveHandoffs = withRecoveryHandoff(handoff);
            resumeFellBack = true;
            recoveryTurnItem = handoffTurnItem;
          }
          return loaded;
        }
        const uncertainDelivery = projection.contextHandoffs.some(
          (handoff) =>
            handoff.toHarnessThreadId === harnessThread.id &&
            handoff.delivery?.nativeThreadId === harnessThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status === "pending",
        );
        const readRejectedHistory = Effect.gen(function* () {
          if (session.driver !== "codex") return false;
          const previous = projection.runs.findLast(
            (source) =>
              source.harnessThreadId === harnessThread.id &&
              source.ordinal < run.ordinal &&
              source.activeAttemptId !== null &&
              deliveredAttemptIds.has(source.activeAttemptId),
          );
          if (
            previous === undefined ||
            (previous.status !== "failed" &&
              previous.status !== "interrupted" &&
              previous.status !== "cancelled")
          )
            return false;
          const previousAttempt = projection.attempts.find(
            (source) => source.id === previous.activeAttemptId,
          );
          if (previousAttempt === undefined) return false;
          if (previousAttempt.nativeThreadId !== undefined) {
            if (previousAttempt.nativeThreadId !== harnessThread.nativeThreadRef?.nativeId)
              return false;
          } else if (
            projection.contextHandoffs.some(
              (handoff) =>
                handoff.toHarnessThreadId === harnessThread.id &&
                handoff.strategy === "full_thread_summary" &&
                handoff.delivery?.nativeThreadId === harnessThread.nativeThreadRef?.nativeId &&
                handoff.coveredRunOrdinals.to >= previous.ordinal,
            )
          )
            return false;
          // The native resume RPC can succeed while persisted input still rejects every turn.
          return (yield* projectionStore.getNodeErrorItems(
            input.threadId,
            previous.id,
            previous.rootNodeId,
          )).some(
            (item) =>
              item.failure.code === "invalid_encrypted_content" ||
              classifyCodexManagedError(item.failure.message)?.code ===
                "invalid_encrypted_content" ||
              isCodexRejectedAudioInput(item.failure),
          );
        });
        const rejectedHistory = yield* readRejectedHistory;
        const failForPendingWork = loadFromHarness(
          Effect.fail(
            new HarnessAdapter.HarnessAdapterTurnStartError({
              driver: session.driver,
              threadId: projection.thread.id,
              harnessThreadId: harnessThread.id,
              runId,
              cause: new ContextHandoffBackgroundWorkError(),
            }),
          ),
        );
        if (rejectedHistory && (yield* hasPendingWork(harnessThread))) {
          return yield* failForPendingWork;
        }
        // A provider that cannot truncate rolls back into a fresh native session holding none of the kept turns.
        const nativeSessionLacksKeptTurns =
          rewoundHandoff === undefined &&
          !session.harnessSession.capabilities.checkpointing.harnessCanRollbackConversation &&
          nativeSessionMissesKeptTurns(projection, harnessThread, run);
        // Dispatch prepares no import handoff for a session import: its history is in the native session.
        const importedNativeSession =
          projection.thread.historyOrigin === "v1_import" &&
          !hasDeliveredTurn &&
          !projection.contextHandoffs.some(
            (handoff) =>
              handoff.toHarnessThreadId === harnessThread.id &&
              handoff.strategy === "manual_context",
          );
        // The rollback already opened that fresh session; until something reaches it, it can take the recovery handoff.
        const nativeSessionUnprompted =
          nativeSessionLacksKeptTurns &&
          !projection.attempts.some(
            (source) => source.nativeThreadId === harnessThread.nativeThreadRef?.nativeId,
          ) &&
          !projection.contextHandoffs.some(
            (handoff) =>
              handoff.delivery?.nativeThreadId === harnessThread.nativeThreadRef?.nativeId,
          );
        // The failed start that this run retries can leave the thread loaded, and then no load
        // tells the provider which run its restart load is for.
        if (
          run.restartContinuationOfRunId !== undefined &&
          session.retryRestartLoad !== undefined
        ) {
          yield* session.retryRestartLoad({
            harnessThread,
            runId: run.restartContinuationOfRunId,
            retryRunId: run.id,
          });
        }
        const resumed = yield* Effect.result(
          uncertainDelivery ||
            (nativeSessionLacksKeptTurns && !nativeSessionUnprompted) ||
            rejectedHistory ||
            session.instructionRevisionReplaced === true
            ? Effect.fail(
                new HarnessAdapter.HarnessAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  harnessThreadId: harnessThread.id,
                  runId,
                  cause: uncertainDelivery
                    ? "Uncertain native history injection"
                    : nativeSessionLacksKeptTurns
                      ? "Native session holds none of the kept conversation"
                      : "Rejected native history",
                }),
              )
            : session.resumeThread({
                harnessThread,
                threadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                importedNativeSession,
                ...(run.restartContinuationOfRunId === undefined
                  ? {}
                  : { restartContinuationRunId: run.id }),
              }),
        );
        if (resumed._tag === "Success" && nativeSessionLacksKeptTurns) {
          const {
            handoff,
            turnItem: handoffTurnItem,
            events: recoveryEventList,
          } = yield* recoveryRecords();
          const recoveryWrite = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: recoveryEventList,
          });
          if (!recoveryWrite.committed) return undefined;
          effectiveHandoffs = withRecoveryHandoff(handoff);
          resumeFellBack = true;
          recoveryTurnItem = handoffTurnItem;
          return resumed.success;
        }
        if (resumed._tag === "Success") {
          const context = handoffContextForThread(resumed.success);
          context.budget = yield* Effect.cached(context.budget);
          resumedHandoffContext = context;
          resumedRetryHandoff = yield* prepareRetryHandoff(context);
          const fits = yield* deliverContextHandoffs({
            handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
            harnessThread: { ...resumed.success, id: harnessThread.id },
            budget: context.budget,
            deferInline: slashCommand,
            alreadyDeliveredItemIds: context.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (fits) return resumed.success;
          const freshThread = { ...resumed.success, nativeThreadRef: null };
          const freshContext = handoffContextForThread(freshThread);
          const handoff = rewoundHandoff ?? (yield* recoveryHandoff)?.handoff;
          const fitsFresh = yield* deliverContextHandoffs({
            handoffs: withRecoveryHandoff(handoff),
            harnessThread: freshThread,
            budget: freshContext.budget,
            alreadyDeliveredItemIds: freshContext.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (!fitsFresh) return resumed.success;
          if (yield* hasPendingWork(resumed.success)) return yield* failForPendingWork;
        }
        resumedHandoffContext = undefined;
        resumedRetryHandoff = undefined;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
        // Another client is still writing to the native thread, the harness may have resumed it
        // without answering, or it is an import with nothing to carry over. A fresh session would
        // split the conversation.
        if (
          resumed._tag === "Failure" &&
          (resumed.failure._tag === "HarnessAdapterThreadInUseError" ||
            requireExistingSession ||
            outcomeUnknown(resumed.failure))
        ) {
          return yield* loadFromHarness(Effect.fail(resumed.failure));
        }

        yield* Effect.logWarning("Recovering provider context in a fresh native session", {
          driver: session.driver,
          harnessThreadId: harnessThread.id,
          runId,
          reason: uncertainDelivery
            ? "uncertain_history_delivery"
            : nativeSessionLacksKeptTurns
              ? "native_session_lacks_kept_turns"
              : rejectedHistory
                ? "rejected_native_history"
                : resumed._tag === "Success"
                  ? "handoff_budget_exhausted"
                  : "resume_failed",
          errorTag: resumed._tag === "Failure" ? resumed.failure._tag : "ContextHandoffBudgetError",
        });
        // Until a replacement starts, a retry must not resume or prompt the abandoned native
        // session, even when opening the replacement fails (an initialize timeout).
        if (harnessThread.status !== "error") {
          const abandonedAt = yield* DateTime.now;
          const abandoned = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "harness-thread.updated",
                threadId: projection.thread.id,
                driver: session.driver,
                harnessInstanceId: harnessThread.harnessInstanceId,
                occurredAt: abandonedAt,
                payload: { ...harnessThread, status: "error", updatedAt: abandonedAt },
              },
            ],
          });
          if (!abandoned.committed) return undefined;
        }
        yield* harnessSessions.forgetLoadedHarnessThread({
          harnessSessionId: session.harnessSessionId,
          threadId: projection.thread.id,
          harnessThread,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
        });
        const replacement = yield* loadFromHarness(
          session.ensureThread({
            threadId: projection.thread.id,
            title: projection.thread.title,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
            harnessSessionId,
            // Clear the native ref to force a fresh session while preserving row identity.
            existingHarnessThread: { ...harnessThread, nativeThreadRef: null },
            ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
            // A fresh session that never loaded the broken history needs no replacement.
            ...(opensFreshSession && resumed._tag === "Failure"
              ? {}
              : { forceNewNativeThread: true }),
          }),
        );
        if (replacement === undefined) return undefined;
        if (
          replacement.nativeThreadRef?.nativeId != null &&
          replacement.nativeThreadRef.driver === harnessThread.nativeThreadRef?.driver &&
          replacement.nativeThreadRef.nativeId === harnessThread.nativeThreadRef.nativeId
        ) {
          // Never retried. Forget the load first, or the next turn would skip resume and start on
          // the reused session without this error or the recovery handoff.
          yield* harnessSessions.forgetLoadedHarnessThread({
            harnessSessionId: session.harnessSessionId,
            threadId: projection.thread.id,
            harnessThread: replacement,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
          });
          yield* settleStartFailure({
            signal: "harness-thread-load-failure",
            title: "Provider turn failed to start",
            error: new HarnessAdapter.HarnessAdapterProtocolError({
              driver: session.driver,
              detail:
                "the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session",
            }),
          });
          return undefined;
        }
        const {
          handoff,
          turnItem: handoffTurnItem,
          events: recoveryEventList,
        } = yield* recoveryRecords();
        const replacementWrite = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: recoveryEventList,
        });
        if (!replacementWrite.committed) return undefined;
        effectiveHandoffs = withRecoveryHandoff(handoff);
        resumeFellBack = true;
        recoveryTurnItem = handoffTurnItem;
        return replacement;
      });
      const loadedHarnessThread = yield* loadHarnessThread;
      if (loadedHarnessThread === undefined) return;
      if (loadedHarnessThread === NATIVE_FORK_PENDING) {
        // The repeated start captures the same baseline; never let the two write at once.
        yield* baseline;
        return NATIVE_FORK_PENDING;
      }
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      const now = yield* DateTime.now;
      const handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedHarnessThread);
      const { sameNativeThread, handoffUsage, deliveredItemIds, acceptedAttempts, budget } =
        handoffContext;
      const retryHandoff = resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext));
      // A provider switch hands history over as text only, so files from a request another
      // harness thread never answered (e.g. a voice note that hit a usage limit) ride on this
      // prompt.
      const deliveryRuns = effectiveHandoffs.length === 0 ? [] : yield* handoffRuns;
      const unansweredRunIds = new Set(
        effectiveHandoffs.flatMap((handoff) => {
          if (
            handoff.threadId !== projection.thread.id ||
            handoff.toHarnessThreadId !== harnessThread.id
          )
            return [];
          // Merge-back ranges number another thread's runs, so only this thread's provider
          // threads count. The destination's own answers still end what is owed.
          const covered = deliveryRuns.filter(
            (source) =>
              source.ordinal >= handoff.coveredRunOrdinals.from &&
              source.ordinal <= handoff.coveredRunOrdinals.to &&
              source.ordinal < run.ordinal &&
              source.harnessThreadId !== null &&
              (source.harnessThreadId === harnessThread.id ||
                handoff.fromHarnessThreadIds.includes(source.harnessThreadId)),
          );
          const lastAnswered = Math.max(
            0,
            ...covered
              .filter(
                (source) =>
                  source.status === "completed" && !commandMessageIds.has(source.userMessageId),
              )
              .map((source) => source.ordinal),
          );
          return covered
            .filter(
              (source) =>
                source.harnessThreadId !== harnessThread.id &&
                (source.status === "failed" || source.status === "interrupted") &&
                source.ordinal > lastAnswered,
            )
            .map((source) => source.id);
        }),
      );
      const handedOffAttachments =
        unansweredRunIds.size === 0
          ? []
          : (yield* projectionStore.getTurnStartHistory(input.threadId, [...unansweredRunIds]))
              .filter(
                (item) =>
                  item.type === "user_message" &&
                  item.runId !== null &&
                  unansweredRunIds.has(item.runId),
              )
              .flatMap((item) => (item.type === "user_message" ? item.attachments : []));
      const pendingAttachments = (retry: typeof retryHandoff) =>
        [...retry.attachments, ...handedOffAttachments].filter(
          (attachment, index, all) =>
            all.findIndex((other) => other.id === attachment.id) === index,
        );
      const sideChatHandoffForThread = (targetThread: OrchestrationV2HarnessThread) => {
        if (run.freshContext === true) return undefined;
        if (sideChatHandoff !== undefined) return sideChatHandoff;
        if (contextBoundary > 0) return undefined;
        const hasFullSummary = effectiveHandoffs.some(
          (handoff) => handoff.strategy === "full_thread_summary",
        );
        // Native IDs are only unique within one provider thread.
        const deliveredToTarget = (handoff: OrchestrationV2ContextHandoff) =>
          handoff.toHarnessThreadId === targetThread.id &&
          handoff.delivery !== undefined &&
          handoff.delivery.nativeThreadId === targetThread.nativeThreadRef?.nativeId;
        return activeSideChatHandoffs.find(
          (handoff) =>
            (hasFullSummary || isForkHistoryOfRewoundRun(handoff)) && !deliveredToTarget(handoff),
        );
      };
      const carriesPendingContext =
        effectiveHandoffs.length > 0 ||
        retryHandoff.handoffs.length > 0 ||
        pendingAttachments(retryHandoff).length > 0 ||
        sideChatHandoffForThread(loadedHarnessThread) !== undefined ||
        turnContext !== "" ||
        noteContinuation;
      // Pending context turns the resume into a prompted turn, which needs no native resume.
      if (
        manualResume &&
        unsentResumeMessage === undefined &&
        session.resumeTurn === undefined &&
        !carriesPendingContext
      ) {
        yield* settleStartFailure({
          signal: "resume-unsupported",
          title: "Native resume is unavailable",
          error: new HarnessAdapter.HarnessResumeUnsupportedError({
            driver: session.driver,
            harnessThreadId: harnessThread.id,
          }),
        });
        return;
      }
      const { rollbackKeptBackgroundWork: _superseded, ...currentHarnessThread } =
        loadedHarnessThread;
      const runningHarnessThread: OrchestrationV2HarnessThread = {
        ...currentHarnessThread,
        contextUsage: handoffUsage,
        id: harnessThread.id,
        driver: session.driver,
        harnessInstanceId: run.harnessInstanceId,
        harnessSessionId,
        appThreadId: projection.thread.id,
        ownerNodeId: harnessThread.ownerNodeId,
        firstRunOrdinal: harnessThread.firstRunOrdinal ?? run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds:
          portableForkFallback === undefined
            ? harnessThread.handoffIds
            : [...harnessThread.handoffIds, portableForkFallback.id],
        forkedFrom: portableForkFallback === undefined ? harnessThread.forkedFrom : null,
        status: "active",
        createdAt: harnessThread.createdAt,
        updatedAt: now,
      };
      const runningRun: OrchestrationV2Run = {
        ...run,
        ...(rewoundHandoff === undefined ? {} : { contextHandoffId: rewoundHandoff.id }),
        status: "running",
        startedAt: run.startedAt ?? now,
      };
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningHarnessThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningHarnessThread.nativeThreadRef.nativeId }),
        status: "running",
        startedAt: now,
        startedModes: {
          runtimeMode: projection.thread.runtimeMode,
          interactionMode: projection.thread.interactionMode,
        },
      };
      const runningRootNode: OrchestrationV2ExecutionNode = {
        ...rootNode,
        status: "running",
        startedAt: now,
      };
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: yield* idAllocator.allocate.event({
            threadId: projection.thread.id,
            harnessSessionId,
          }),
          type: "harness-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          harnessInstanceId: run.harnessInstanceId,
          occurredAt: now,
          payload: session.harnessSession,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "harness-thread.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          harnessInstanceId: run.harnessInstanceId,
          occurredAt: now,
          payload: runningHarnessThread,
        },
        ...(nativeForkTransfer === undefined ||
        portableForkFallback !== undefined ||
        runningHarnessThread.nativeThreadRef === null
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                driver: session.driver,
                harnessInstanceId: run.harnessInstanceId,
                occurredAt: now,
                payload: {
                  ...nativeForkTransfer,
                  targetHarnessInstanceId: run.harnessInstanceId,
                  targetRunId: run.id,
                  status: "consumed" as const,
                  resolution: {
                    strategy: "native_fork" as const,
                    harnessThreadRef: runningHarnessThread.nativeThreadRef,
                  },
                  error: null,
                  updatedAt: now,
                  consumedAt: now,
                },
              },
            ]),
        // Shown only once the replacement session commits with the running transition.
        ...(recoveryTurnItem === undefined
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                harnessInstanceId: run.harnessInstanceId,
                occurredAt: now,
                payload: recoveryTurnItem,
              },
            ]),
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          harnessInstanceId: run.harnessInstanceId,
          occurredAt: now,
          payload: runningRun,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run-attempt.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          harnessInstanceId: run.harnessInstanceId,
          occurredAt: now,
          payload: runningAttempt,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "node.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          harnessInstanceId: run.harnessInstanceId,
          occurredAt: now,
          payload: runningRootNode,
        },
      ];
      if (rewoundHandoff !== undefined) {
        const prior = yield* projectionStore.getTurnItem({
          threadId,
          itemId: idAllocator.derive.runSignalTurnItem({
            runId: rewoundHandoff.targetRunId,
            signal: `context-handoff:${rewoundHandoff.id}`,
          }),
        });
        if (prior?.type === "handoff") {
          const prompt = projection.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === message.id,
          );
          const items: OrchestrationV2TurnItem[] = [
            {
              ...prior,
              runId,
              nodeId: rootNode.id,
              harnessThreadId: harnessThread.id,
              toHarnessThreadId: harnessThread.id,
              toModel: run.modelSelection.model,
              ordinal: yield* turnItemPositions.allocate({
                threadId,
                turnItemId: prior.id,
                runId,
                runOrdinal: run.ordinal,
                placement: "run_start",
              }),
              updatedAt: now,
            },
          ];
          if (prompt?.type === "user_message" && prompt.modelSwitch !== undefined) {
            const { modelSwitch: _shownByHandoff, ...userItem } = prompt;
            items.push(userItem);
          }
          for (const item of items) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: now,
              harnessInstanceId: run.harnessInstanceId,
              payload: item,
            });
          }
        }
      }
      const runningWrite = yield* eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        loadedFromBackgroundTasks: harnessThread.pendingBackgroundTasks ?? [],
        events,
      });
      if (!runningWrite.committed) {
        return;
      }
      // The write merged in what an older run stored since this run read the thread.
      const [pendingBackgroundTasks] = runningWrite.storedEvents.flatMap(({ event }) =>
        event.type === "harness-thread.updated" ? [event.payload.pendingBackgroundTasks] : [],
      );
      // Delegated (app_owned) children run their own runs; getTurnStartContext selects only routable harness-native routes.
      const { routableSubagents } = projection;
      const persistHandoff = Effect.fn("HarnessTurnStartService.persist")(function* (
        handoff: OrchestrationV2ContextHandoff,
        firstWrite = false,
      ) {
        const updatedAt = yield* DateTime.now;
        const { history: _history, ...record } = handoff;
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({
                threadId: projection.thread.id,
              }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              harnessInstanceId: run.harnessInstanceId,
              occurredAt: updatedAt,
              payload: firstWrite
                ? { ...handoff, updatedAt }
                : { ...record, summaryText: "", bodyOmitted: true, updatedAt },
            },
          ],
        });
      });
      const guardNativeStart = (
        nativeStart: HarnessAdapter.HarnessAdapterSessionRuntime["startTurn"],
      ): HarnessAdapter.HarnessAdapterSessionRuntime["startTurn"] =>
        Effect.fn("HarnessTurnStartService.guardNativeStart")(
          function* (turnInput) {
            const currentAdmission = yield* checkAdmission();
            if (currentAdmission._tag === "ordinary") return yield* nativeStart(turnInput);
            if (instructionSnapshot === undefined || Option.isNone(instructionDelivery))
              return yield* new HarnessTurnStartError({
                runId,
                cause: "Admitted instruction revision is unavailable.",
              });
            if (
              session.harnessSession.capabilities.instructionDelivery?.mode === undefined ||
              session.harnessSession.capabilities.instructionDelivery.mode === "unsupported"
            ) {
              return yield* new HarnessTurnStartError({
                runId,
                cause: "Provider instruction delivery is unsupported.",
              });
            }
            const target: InstructionDelivery.InstructionTarget = {
              threadId: input.threadId,
              runId,
              runAttemptId: attempt.id,
              harnessThreadId: turnInput.harnessThread.id,
              harnessSessionId: session.harnessSessionId,
              runOrdinal: run.ordinal,
              ...(session.harnessSession.instructionRuntimeId === undefined
                ? {}
                : { runtimeId: session.harnessSession.instructionRuntimeId }),
              snapshot: instructionSnapshot,
            };
            yield* instructionDelivery.value.prepare(target);
            const instructedInput = {
              ...turnInput,
              instructionSnapshot,
              previousInstructionDelivery: Effect.suspend(() =>
                instructionDelivery.value.latestApplied({
                  threadId: input.threadId,
                  harnessThread: turnInput.harnessThread,
                }),
              ).pipe(
                // The error can carry stored instruction text; log only where it happened.
                Effect.tapError(() =>
                  Effect.logWarning("Provider instruction delivery lookup failed", {
                    runId,
                    harnessThreadId: turnInput.harnessThread.id,
                  }),
                ),
                Effect.orElseSucceed(() => undefined),
              ),
              onInstructionsApplied: (applied: typeof instructionSnapshot) =>
                instructionDelivery.value.recordApplied(target, applied).pipe(
                  Effect.catchCause(() =>
                    Effect.logWarning("Provider instruction receipt persistence failed", {
                      runId,
                    }),
                  ),
                ),
            };
            if (!(yield* isCurrentAttemptInStatus("running"))) {
              return yield* new HarnessTurnStartError({
                runId,
                cause: "Run is no longer current.",
              });
            }
            yield* checkAdmission();
            const reconcile = Effect.fn("HarnessTurnStartService.reconcileNative")(function* (
              accepted: boolean,
              uncertain: boolean,
            ) {
              return yield* runAdmission.reconcileNative({
                threadId: input.threadId,
                runId,
                runAttemptId: attempt.id,
                now: DateTime.formatIso(yield* DateTime.now),
                accepted,
                uncertain,
              });
            });
            // The recovery projection omits ended provider turns, which are what this detects.
            const nativeState = Effect.suspend(() =>
              projectionStore.getThreadRecords(input.threadId, ["harnessTurns"], {
                harnessTurnAttemptIds: [attempt.id],
              }),
            ).pipe(
              Effect.map((current) => {
                const turn = latestHarnessTurnForAttempt(current.harnessTurns, attempt.id);
                return {
                  turn,
                  terminal:
                    turn !== undefined &&
                    turn.harnessThreadId === harnessThread.id &&
                    turn.nativeTurnRef != null &&
                    turn.completedAt != null &&
                    turn.status !== "pending" &&
                    turn.status !== "running",
                };
              }),
            );
            const stopObservedNative = Effect.gen(function* () {
              const { turn, terminal } = yield* nativeState;
              if (turn !== undefined && !terminal) {
                yield* session.interruptTurn({
                  harnessThread: turnInput.harnessThread,
                  harnessTurnId: turn.id,
                  requestRuntimeRestart: true,
                });
              }
            });
            yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const pending = yield* reconcile(false, true);
                if (
                  pending._tag !== "admitted" ||
                  admittedOwner === undefined ||
                  pending.owner.runId !== run.id ||
                  pending.owner.runAttemptId !== attempt.id ||
                  pending.owner.bindingId !== admittedOwner.bindingId ||
                  pending.owner.generation !== admittedOwner.generation ||
                  pending.owner.fence !== admittedOwner.fence
                ) {
                  // No native invocation occurred, so this attempt has definitive non-acceptance.
                  yield* reconcile(false, false);
                  return yield* new HarnessTurnStartError({
                    runId,
                    cause: "Admission ended before native invocation.",
                  });
                }
                let invoked = false;
                yield* restore(
                  Effect.suspend(() => {
                    invoked = true;
                    return nativeStart(instructedInput);
                  }),
                ).pipe(
                  Effect.onExit((exit) =>
                    Exit.isFailure(exit)
                      ? reconcile(false, invoked && !neverPrompted(Cause.squash(exit.cause))).pipe(
                          Effect.andThen(
                            !invoked || neverPrompted(Cause.squash(exit.cause))
                              ? Effect.void
                              : stopObservedNative,
                          ),
                          Effect.ignoreCause,
                        )
                      : nativeState.pipe(
                          Effect.flatMap(({ terminal }) =>
                            terminal ? Effect.void : reconcile(true, true).pipe(Effect.asVoid),
                          ),
                        ),
                  ),
                );
              }),
            );
            if ((yield* nativeState).terminal) return;
            const current = yield* isCurrentAttemptInStatus("running");
            const verified = yield* Effect.result(checkAdmission());
            const accepted =
              verified._tag === "Failure" ? undefined : yield* reconcile(true, !current);
            if (accepted?._tag !== "admitted" || !current) {
              // Ingestion can settle a fast turn, and its memory, between the two reads above.
              if ((yield* nativeState).terminal) return;
              // An interrupt receipt cannot prove that an accepted native turn stopped.
              yield* reconcile(true, true);
              yield* stopObservedNative;
              return yield* new HarnessTurnStartError({
                runId,
                cause: "Admission ended during native start.",
              });
            }
          },
          Effect.mapError(
            (cause) =>
              new HarnessAdapter.HarnessAdapterTurnStartError({
                driver: session.driver,
                threadId: input.threadId,
                harnessThreadId: harnessThread.id,
                runId,
                cause,
              }),
          ),
        );
      const guardedSession = {
        ...session,
        startTurn: guardNativeStart(session.startTurn),
        ...(session.resumeTurn === undefined
          ? {}
          : {
              resumeTurn: (input: HarnessAdapter.HarnessAdapterResumeTurnInput) =>
                guardNativeStart((turnInput) => {
                  const { message, resume: _resume, ...resumeInput } = turnInput;
                  return session.resumeTurn!({ ...resumeInput, messageId: message.messageId });
                })(HarnessAdapter.resumeTurnInput(input)),
            }),
        ...(session.compactThread === undefined
          ? {}
          : { compactThread: guardNativeStart(session.compactThread) }),
      };
      const isCachedCommand = Effect.fnUntraced(function* (name: string) {
        if (Option.isNone(harnessRegistry)) return false;
        const harness = (yield* harnessRegistry.value.getHarnesses).find(
          (candidate) => candidate.instanceId === run.harnessInstanceId,
        );
        const workspace = harness?.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === resolvedRuntimePolicy.cwd,
        );
        const commands = workspace?.slashCommands ?? harness?.slashCommands ?? [];
        return commands.some((command) => command.name === name);
      });
      let inlineDeliveredHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff> = [];
      let promptDroppedOnTerminal = false;
      const inlineDeliveryLock = yield* Semaphore.make(1);
      // A turn recovered in a fresh native session delivers to that session instead.
      let deliveryTarget = {
        harnessThread: runningHarnessThread,
        budget,
        deliveredItemIds,
        retryHandoff,
      };
      const startWithHandoffs = Effect.fn("HarnessTurnStartService.startWithHandoffs")(
        function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
          const { harnessThread: targetThread, retryHandoff } = deliveryTarget;
          const retryHandoffIds = new Set(retryHandoff.handoffs.map((handoff) => handoff.id));
          // Delivery is what first stores a retry handoff; every other one is already stored.
          const unstoredHandoffIds = new Set(retryHandoffIds);
          const delivery = yield* deliverContextHandoffs({
            handoffs: [...effectiveHandoffs, ...retryHandoff.handoffs],
            deferInline: compact || slashCommand,
            harnessThread: targetThread,
            runId: run.id,
            budget: deliveryTarget.budget,
            alreadyDeliveredItemIds: deliveryTarget.deliveredItemIds,
            ...(session.injectHistory === undefined
              ? {}
              : {
                  inject: (history: HarnessAdapter.HarnessAdapterHistoricalContext) =>
                    session.injectHistory!({
                      harnessThread: targetThread,
                      ...history,
                    }),
                }),
            persist: (handoff) =>
              persistHandoff(handoff, unstoredHandoffIds.has(handoff.id)).pipe(
                Effect.tap(() => Effect.sync(() => unstoredHandoffIds.delete(handoff.id))),
              ),
          });
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
          const start = compact ? guardedSession.compactThread! : guardedSession.startTurn;
          const activeSideChatHandoff = sideChatHandoffForThread(targetThread);
          const pendingSideChatHandoff =
            activeSideChatHandoff === undefined
              ? undefined
              : {
                  ...Struct.omit(activeSideChatHandoff, ["delivery"]),
                  targetRunId: run.id,
                  toHarnessThreadId: targetThread.id,
                };
          // A handoff an earlier session took goes back to pending until this session takes it.
          const redeliveredSideChatHandoff =
            activeSideChatHandoff?.delivery === undefined ? undefined : pendingSideChatHandoff;
          const deferSideChatContext =
            activeSideChatHandoff !== undefined && (compact || slashCommand);
          // Like history, the side chat context waits for a turn that sends a prompt.
          const sideChatContext =
            activeSideChatHandoff === undefined || deferSideChatContext
              ? ""
              : activeSideChatHandoff.summaryText;
          // Record inline handoffs before startTurn so an immediate dropped terminal can restore them.
          inlineDeliveredHandoffs = [
            ...delivery.inlineHandoffs.map((handoff) =>
              retryHandoffIds.has(handoff.id)
                ? { ...handoff, status: "superseded" as const }
                : handoff,
            ),
            ...(pendingSideChatHandoff === undefined ? [] : [pendingSideChatHandoff]),
          ];
          const context = [delivery.context, sideChatContext, turnContext]
            .filter((part) => part !== "")
            .join("\n\n");
          const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
          const startInput = noteContinuation ? promptedInput : turnInput;
          const { resume: _resume, ...contextInput } = startInput;
          const { message: resumeMessage, resume: _resumeIntent, ...resumeInput } = startInput;
          const missedAttachments =
            compact || slashCommand
              ? []
              : pendingAttachments(retryHandoff).filter(
                  (missed) =>
                    !turnInput.message.attachments.some((current) => current.id === missed.id),
                );
          // Like pending history, pending images need a prompt; native resume carries none.
          const prompted = context !== "" || missedAttachments.length > 0;
          // A resume that must be prompted still needs a request, or the agent has nothing to do.
          // A resume has no text of its own; any other start may have steers joined to it.
          const ownText = turnInput.resume ? userText : turnInput.message.text;
          const requestText =
            turnInput.resume && prompted && ownText === "" ? RESUME_PROMPT : ownText;
          const text = slashCommand ? ownText : withInlineContext(context, requestText);
          let ranBareCommand = false;
          // A command may ignore its arguments, so anything added to the user's words (a file, a
          // joined steer, context) needs the full prompt.
          const commandName =
            prompted &&
            !turnInput.resume &&
            !compact &&
            turnInput.message.attachments.length === 0 &&
            ownText === harnessMessage.text
              ? groupedCommandName(ownText)
              : undefined;
          // The cached list only spares a path the adapter's live lookup, which has the final say.
          const bareCommand =
            commandName !== undefined && (yield* isCachedCommand(commandName))
              ? {
                  text: ownText,
                  onSend: Effect.sync(() => {
                    ranBareCommand = true;
                    inlineDeliveredHandoffs =
                      pendingSideChatHandoff === undefined ? [] : [pendingSideChatHandoff];
                  }),
                }
              : undefined;
          let offerRecorded = false;
          const onPromptOffer = Effect.suspend(() => {
            // An adapter can send the same prompt again, also after its delivery was recorded.
            if (offerRecorded) return Effect.void;
            return inlineDeliveryLock.withPermits(1)(
              Effect.suspend(() => (promptDroppedOnTerminal ? Effect.void : delivery.offered)).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    offerRecorded = true;
                  }),
                ),
                // Sent without this mark, a lost acceptance would send the history twice.
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterTurnStartError({
                      driver: session.driver,
                      threadId: projection.thread.id,
                      harnessThreadId: targetThread.id,
                      runId: run.id,
                      cause,
                      refusedBeforePrompt: true,
                    }),
                ),
              ),
            );
          });
          const operation =
            turnInput.resume && !prompted
              ? (guardedSession.resumeTurn?.({
                  ...resumeInput,
                  messageId: resumeMessage.messageId,
                }) ??
                Effect.fail(
                  new HarnessAdapter.HarnessResumeUnsupportedError({
                    driver: session.driver,
                    harnessThreadId: harnessThread.id,
                  }),
                ))
              : start({
                  ...(prompted ? contextInput : startInput),
                  message: {
                    ...turnInput.message,
                    text,
                    ...(missedAttachments.length === 0
                      ? {}
                      : { attachments: [...missedAttachments, ...turnInput.message.attachments] }),
                  },
                  ...(text === ownText
                    ? {}
                    : { inlineContextLength: text.length - ownText.length }),
                  ...(delivery.inlineHandoffs.length === 0 ? {} : { onPromptOffer }),
                  ...(bareCommand === undefined ? {} : { bareCommand }),
                });
          yield* operation.pipe(
            // Clear pending handoff markers for refused prompts so the next turn retains the native session.
            Effect.tapError((error) =>
              refusedBeforePrompt(error) || nativeSessionLoadFailed(error)
                ? Effect.all(
                    [
                      delivery.unsent,
                      ...(redeliveredSideChatHandoff === undefined
                        ? []
                        : [persistHandoff(redeliveredSideChatHandoff)]),
                    ],
                    { discard: true },
                  ).pipe(
                    Effect.catchCause(() =>
                      Effect.logWarning("Failed to restore unsent context handoffs", {
                        runId: run.id,
                      }),
                    ),
                  )
                : Effect.void,
            ),
          );
          // Serialize acceptance writes against dropped-terminal restoration so neither overwrites the other.
          yield* inlineDeliveryLock.withPermits(1)(
            Effect.gen(function* () {
              if (promptDroppedOnTerminal) return;
              // After provider acceptance, failed delivery bookkeeping must not stop live ingestion.
              const nativeThreadId = targetThread.nativeThreadRef?.nativeId;
              yield* Effect.forEach(
                [
                  ...(ranBareCommand ? [] : [delivery.delivered]),
                  ...((deferSideChatContext || ranBareCommand) &&
                  redeliveredSideChatHandoff !== undefined
                    ? [persistHandoff(redeliveredSideChatHandoff)]
                    : sideChatContext === "" ||
                        ranBareCommand ||
                        activeSideChatHandoff === undefined ||
                        nativeThreadId == null
                      ? []
                      : [
                          persistHandoff({
                            ...activeSideChatHandoff,
                            toHarnessThreadId: targetThread.id,
                            delivery: {
                              nativeThreadId,
                              status: "inline" as const,
                              runId: run.id,
                              itemIds: [],
                            },
                          }),
                        ]),
                ],
                (record) =>
                  record.pipe(
                    Effect.catchCause(() =>
                      Effect.logWarning("Failed to record accepted context handoff delivery", {
                        runId: run.id,
                        deliveryStatus: "pending",
                      }),
                    ),
                  ),
                { discard: true },
              );
            }),
          );
        },
        Effect.mapError((cause) =>
          cause._tag === "HarnessAdapterTurnStartError"
            ? cause
            : new HarnessAdapter.HarnessAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                harnessThreadId: harnessThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      // The start, not the resume, found the native session gone (resume was skipped for a loaded
      // thread), and nothing was prompted. Recover as a failed resume does, within this run.
      const recoverLostNativeSession = Effect.fn(
        "HarnessTurnStartService.recoverLostNativeSession",
      )(
        function* (
          turnInput: HarnessAdapter.HarnessAdapterTurnInput,
          error: HarnessAdapter.HarnessAdapterError,
        ) {
          if (
            resumeFellBack ||
            requireExistingSession ||
            !nativeSessionLoadFailed(error) ||
            outcomeUnknown(error) ||
            !(yield* isCurrentAttemptInStatus("running")) ||
            (yield* hasPendingWork(runningHarnessThread))
          )
            return undefined;
          yield* Effect.logWarning("Recovering provider context in a fresh native session", {
            driver: session.driver,
            harnessThreadId: harnessThread.id,
            runId,
            reason: "native_session_lost_on_start",
            errorTag: error._tag,
          });
          const replacement = yield* session.ensureThread({
            threadId: projection.thread.id,
            title: projection.thread.title,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
            harnessSessionId,
            existingHarnessThread: { ...harnessThread, nativeThreadRef: null },
            ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
            forceNewNativeThread: true,
          });
          if (
            replacement.nativeThreadRef?.nativeId == null ||
            replacement.nativeThreadRef.nativeId === runningHarnessThread.nativeThreadRef?.nativeId
          )
            return undefined;
          const freshContext = handoffContextForThread(replacement);
          const { nativeMetadata: _lostMetadata, ...running } = turnInput.harnessThread;
          const recoveredThread: OrchestrationV2HarnessThread = {
            ...running,
            ...(replacement.nativeMetadata === undefined
              ? {}
              : { nativeMetadata: replacement.nativeMetadata }),
            nativeThreadRef: replacement.nativeThreadRef,
            nativeConversationHeadRef: replacement.nativeConversationHeadRef,
            contextUsage: freshContext.handoffUsage,
            updatedAt: yield* DateTime.now,
          };
          const { handoff, turnItem, events: recoveryEventList } = yield* recoveryRecords();
          const recoveryWrite = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "running",
            events: [
              ...recoveryEventList,
              ...(yield* Effect.forEach(
                [
                  ...(turnItem === undefined
                    ? []
                    : [{ type: "turn-item.updated" as const, payload: turnItem }]),
                  { type: "harness-thread.updated" as const, payload: recoveredThread },
                  {
                    type: "run-attempt.updated" as const,
                    payload: {
                      ...runningAttempt,
                      nativeThreadId: replacement.nativeThreadRef.nativeId,
                    },
                  },
                ],
                (event) =>
                  Effect.map(
                    idAllocator.allocate.event({ threadId: projection.thread.id }),
                    (id): OrchestrationV2DomainEvent => ({
                      id,
                      threadId: projection.thread.id,
                      runId: run.id,
                      nodeId: rootNode.id,
                      driver: session.driver,
                      harnessInstanceId: run.harnessInstanceId,
                      occurredAt: recoveredThread.updatedAt,
                      ...event,
                    }),
                  ),
              )),
            ],
          });
          if (!recoveryWrite.committed) return undefined;
          resumeFellBack = true;
          effectiveHandoffs = withRecoveryHandoff(handoff);
          deliveryTarget = {
            harnessThread: recoveredThread,
            budget: freshContext.budget,
            deliveredItemIds: freshContext.deliveredItemIds,
            retryHandoff: yield* prepareRetryHandoff(freshContext),
          };
          yield* startWithHandoffs({ ...turnInput, harnessThread: recoveredThread });
          return recoveredThread;
        },
        Effect.mapError((cause) =>
          cause._tag === "HarnessAdapterTurnStartError"
            ? cause
            : new HarnessAdapter.HarnessAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                harnessThreadId: harnessThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      const deliverySession = carriesPendingContext
        ? makeDeliverySession(guardedSession, startWithHandoffs)
        : guardedSession;
      // Read last, so a steer edited or cancelled during startup is not sent as it was.
      const alone = { steers: [], promptText: userText, attachments: promptAttachments };
      const prompt =
        attempt.reason === "initial" &&
        !manualResume &&
        run.outputSchema === undefined &&
        run.restartContinuationOfRunId === undefined
          ? yield* joinWaitingSteers({
              run,
              harnessMessage,
              promptText: userText,
              attachments: promptAttachments,
              session,
            }).pipe(
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore),
              // The run is already running; left queued, they are steered in once its turn starts.
              Effect.orElseSucceed(() => alone),
            )
          : alone;
      yield* checkAdmission();
      const launch = runExecution.startRootRun({
        commandId: CommandId.make(`command:effect:harness-turn.start:${run.id}`),
        appThread: projection.thread,
        harnessSessionId,
        session: deliverySession,
        run: runningRun,
        rootNode: runningRootNode,
        checkpointScope,
        harnessThread: { ...runningHarnessThread, pendingBackgroundTasks },
        attempt: runningAttempt,
        attemptId: attempt.id,
        baseline: harnessSessions.holdForTurnStart(
          {
            harnessSessionId,
            harnessThreadId: runningHarnessThread.id,
            runOrdinal: runningRun.ordinal,
          },
          baseline,
        ),
        recoverLostNativeSession,
        loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
        ...(!pendingBackgroundTasks?.length
          ? {}
          : {
              loadPendingBackgroundTasks: () =>
                runControls.loadPendingBackgroundTasks(pendingBackgroundTasks),
            }),
        relatedThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
        relatedHarnessThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.harnessThreadId === null ? [] : [subagent.harnessThreadId],
        ),
        harnessTurnOrdinal: nextHarnessTurnOrdinal(projection, harnessThread.id, attempt.id),
        resume: manualResume && unsentResumeMessage === undefined,
        nativeThreadHasTurns:
          acceptedAttempts.some(
            (source) =>
              source.nativeThreadId !== undefined &&
              source.nativeThreadId === loadedHarnessThread.nativeThreadRef?.nativeId,
          ) ||
          (acceptedAttempts.length > 0 &&
            sameNativeThread &&
            !acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
        readLatestHarnessTurnOrdinal: runControls.readLatestHarnessTurnOrdinal,
        shouldStartHarnessTurn: runControls.shouldStartHarnessTurn,
        shouldFinalizeRun: runControls.shouldFinalizeRun,
        hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
        loadRunInterruptReason: runControls.loadRunInterruptReason,
        hasWorkspaceMoved: runControls.hasWorkspaceMoved,
        loadWorktreeHandoffTool: runControls.loadWorktreeHandoffTool,
        loadDroppedInlineHandoffs: () =>
          inlineDeliveryLock.withPermits(1)(
            Effect.sync(() => {
              promptDroppedOnTerminal = true;
              return inlineDeliveredHandoffs;
            }),
          ),
        loadUnsettledWork: runControls.loadUnsettledWork,
        loadOpenStreamedSteps: runControls.loadOpenStreamedSteps,
        ...(prompt.steers.length === 0
          ? {}
          : { onPromptAccepted: settleJoinedSteers(run, prompt.steers) }),
        message: {
          messageId: message.id,
          text: prompt.promptText,
          attachments: prompt.attachments,
          ...(carriedSteerMessageIds.length === 0 ? {} : { carriedSteerMessageIds }),
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
      });
      return launch.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // Harness startup and its one native-session retry are done. Event consumers
            // can outlive the turn and only need the handoffs that were actually offered.
            projection = { ...projection, contextHandoffs: [] };
          }),
        ),
      );
    });

    const sharedCheckoutRoots = Effect.fn("HarnessTurnStartService.sharedCheckoutRoots")(function* (
      project: ProjectStore.ProjectRow,
      policyPaths: ReadonlyArray<string>,
    ) {
      const folders = yield* projectFolders(project).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const paths = new Set([
        project.workspaceRoot,
        ...folders.map((folder) => folder.path),
        ...policyPaths,
      ]);
      const roots = yield* Effect.forEach(
        paths,
        (folder) => {
          const cwd = path.resolve(folder);
          return gitWorkflow.repositoryRoot(cwd).pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((root) => root ?? cwd),
          );
        },
        { concurrency: 8 },
      );
      return { paths, roots };
    });

    const startWithWorkspaceLease: HarnessTurnStartServiceV2Shape["start"] = Effect.fn(
      "HarnessTurnStartService.start",
    )(
      function* (input) {
        let startingRun: OrchestrationV2Run | undefined;
        const captureStartingRun = (run: OrchestrationV2Run) => {
          startingRun = run;
        };
        let releaseRestoredSetup: Effect.Effect<void> = Effect.void;
        const captureRestoredSetup = (setup: RestoredWorktreeSetup) => {
          releaseRestoredSetup = setup.release;
        };
        return yield* Effect.gen(function* () {
          // Storage cleanup removes worktrees under the same lease. Only startup
          // holds it; the provider turn runs after it is released.
          let { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
          let admission;
          if (input.launchSlot && isDelegatedAppThread(thread)) {
            const { runs, messages } = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["runs", "messages"],
              {
                runIds: [input.runId],
                messageRunIds: [input.runId],
                messageRoles: ["user"],
              },
            );
            const run = runs[0];
            if (
              run?.status === "starting" &&
              run.activeAttemptId !== null &&
              messages.some(
                (message) => message.id === run.userMessageId && message.createdBy === "agent",
              )
            ) {
              admission = yield* launches.acquire(
                run.harnessInstanceId,
                thread.delegatedFrom?.threadId ?? thread.lineage.parentThreadId ?? thread.id,
                run.activeAttemptId,
                input.launchSlot,
                run.modelSelection.model,
                thread.worktreePath === null ? undefined : path.resolve(thread.worktreePath),
              );
            }
          }
          const admissionValid = admission?.valid;
          let policyPaths: ReadonlyArray<string> = [];
          const nativeFork = yield* makeNativeFork(harnessSessions.holdForTurnStart);
          const withLease = Effect.gen(function* () {
            const project =
              thread.worktreePath === null
                ? yield* projects
                    .get(thread.projectId, { includeDeleted: true })
                    .pipe(Effect.map(Option.getOrUndefined))
                : undefined;
            const cwd = thread.worktreePath ?? project?.workspaceRoot;
            const shared = project ? yield* sharedCheckoutRoots(project, policyPaths) : undefined;
            const startAttempt = Effect.suspend(() => releaseRestoredSetup).pipe(
              Effect.andThen(
                start(
                  input,
                  captureStartingRun,
                  captureRestoredSetup,
                  admissionValid,
                  shared?.paths,
                  nativeFork,
                ),
              ),
            );
            // These outcomes change what a start reads, so it starts again. Each repeat settles a
            // stopped turn, follows an earlier turn's reported end or uses up a prepared
            // compaction, so the thread's turns bound it.
            const startSettled = Effect.gen(function* () {
              let started = yield* startAttempt;
              while (started === EARLIER_TURN_ENDED || started === CUT_TURN_SETTLED) {
                started = yield* startAttempt;
              }
              return started;
            });
            if (cwd === undefined) return yield* startSettled;
            const resolvedCwd = path.resolve(cwd);
            return yield* withTurnStartReservation(
              fileSystem,
              path,
              resolvedCwd,
              withTurnStartLeases(shared?.roots ?? [resolvedCwd], startSettled),
            );
          });
          // Keep the checkout's queue position across setup, without holding the git lease.
          let harnessTurn = yield* withLease;
          while (
            harnessTurn === RETRY_ADMISSION ||
            harnessTurn === NATIVE_FORK_PENDING ||
            (harnessTurn && ("retryCheckout" in harnessTurn || "worktreeSetup" in harnessTurn))
          ) {
            if (harnessTurn === RETRY_ADMISSION) {
              if (!admission) return;
              yield* admission.retry;
            } else if (harnessTurn === NATIVE_FORK_PENDING) {
              yield* nativeFork.settled;
              thread = (yield* projectionStore.getThreadRecords(input.threadId, [])).thread;
            } else if (harnessTurn.retryCheckout !== undefined) {
              thread = harnessTurn.retryCheckout.thread;
              // A policy override can name a cwd outside the project. Lease it on retry, but
              // resolve grants again under the new leases in case a folder was removed.
              policyPaths = harnessTurn.retryCheckout.policyPaths;
            } else if (!(yield* harnessTurn.worktreeSetup)) return;
            harnessTurn = yield* withLease;
          }
          if (harnessTurn !== undefined) {
            // Run execution owns finalization after the running write. A later
            // failure must not settle a replacement attempt committed by steering.
            yield* harnessTurn.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning(
                    "Run execution failed after starting",
                    { runId: input.runId },
                    cause,
                  ),
              ),
            );
          }
        }).pipe(
          Effect.ensuring(Effect.suspend(() => releaseRestoredSetup)),
          Effect.scoped,
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.fail(
                new HarnessTurnStartError({
                  runId: input.runId,
                  cause: Cause.squash(cause),
                  ...(startingRun?.activeAttemptId == null || startingRun.rootNodeId == null
                    ? {}
                    : {
                        attemptId: startingRun.activeAttemptId,
                        rootNodeId: startingRun.rootNodeId,
                      }),
                }),
              ),
          ),
        );
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isHarnessTurnStartError(cause)
              ? cause
              : new HarnessTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    );
    return HarnessTurnStartServiceV2.of({
      start: startWithWorkspaceLease,
      failStartingRun: Effect.fn("HarnessTurnStartService.failStartingRun")(
        function* ({ threadId, runId, attemptId, rootNodeId, message, unreleasedHarnessThread }) {
          const projection = yield* projectionStore.getTurnStartContext(threadId, runId);
          const run = projection.runs.find((candidate) => candidate.id === runId);
          if (
            run === undefined ||
            run.status !== "starting" ||
            run.activeAttemptId !== attemptId ||
            run.rootNodeId !== rootNodeId
          )
            return;
          const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
          const attempt = projection.attempts.find(
            (candidate) => candidate.id === run.activeAttemptId,
          );
          if (rootNode === undefined || attempt === undefined) {
            return yield* new HarnessTurnStartRunStateMissingError({ runId });
          }
          const now = yield* DateTime.now;
          const harnessThread =
            unreleasedHarnessThread === undefined
              ? undefined
              : projection.harnessThreads.find(
                  (candidate) => candidate.id === unreleasedHarnessThread.id,
                );
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: "harness-turn-start-failure",
            status: "failed",
            now,
            ...(unreleasedHarnessThread === undefined || harnessThread === undefined
              ? {}
              : {
                  harnessThreadUpdate: {
                    ...harnessThread,
                    harnessInstanceId: unreleasedHarnessThread.harnessInstanceId,
                    harnessSessionId: unreleasedHarnessThread.harnessSessionId,
                    updatedAt: now,
                  },
                }),
            harnessInstanceId: run.harnessInstanceId,
            itemHarnessThreadId: run.harnessThreadId,
            item: {
              type: "error",
              title: "Turn failed to start",
              failure: makeHarnessFailure({ message: message ?? START_GAVE_UP_MESSAGE }),
            },
          });
        },
        (effect, { runId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isHarnessTurnStartRunStateMissingError(cause)
                ? cause
                : new HarnessTurnStartError({ runId, cause }),
            ),
          ),
      ),
    });
  }),
);
