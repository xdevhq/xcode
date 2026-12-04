import type { OrchestrationV2HistoricalMessage } from "@xcode/contracts";
import {
  type AgentFeedbackMode,
  ChatAttachment,
  CheckpointId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2InstructionSnapshot,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2HarnessSession,
  OrchestrationV2PlanArtifact,
  OrchestrationV2HarnessCapabilities,
  OrchestrationV2HarnessFailure,
  OrchestrationV2HarnessRetry,
  OrchestrationV2HarnessThread,
  OrchestrationV2HarnessTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  HarnessApprovalDecision,
  HarnessInteractionMode,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessMcpSignInError,
  PositiveInt,
  HarnessUserInputAnswers,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RuntimeMode,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type {
  HarnessSelectionTransitionInput,
  HarnessSelectionTransitionPlan,
} from "./selectionTransition.ts";

/** The folders of a multi-folder thread besides `cwd`. Single-folder threads omit it. */
export const HarnessAdapterV2RuntimeWorkspace = Schema.Struct({
  folders: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      isGitRepository: Schema.Boolean,
    }),
  ),
  /** Folder paths outside `cwd`. Adapters grant them as writable roots where the provider can. */
  extraRoots: Schema.Array(Schema.String),
});
export type HarnessAdapterV2RuntimeWorkspace = typeof HarnessAdapterV2RuntimeWorkspace.Type;

export const HarnessAdapterV2RuntimePolicy = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: HarnessInteractionMode,
  cwd: Schema.NullOr(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  /**
   * The administrator's ceiling, when a managed policy sets one. `runtimeMode` is already under
   * it; adapters use it to refuse native mode choices a user makes beside X Code's own.
   */
  maxRuntimeMode: Schema.optional(RuntimeMode),
  workspace: Schema.optional(HarnessAdapterV2RuntimeWorkspace),
});
export type HarnessAdapterV2RuntimePolicy = typeof HarnessAdapterV2RuntimePolicy.Type;

export const HarnessAdapterV2TurnMessage = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  createdBy: OrchestrationV2ConversationMessage.fields.createdBy,
  creationSource: OrchestrationV2ConversationMessage.fields.creationSource,
  scheduledTaskId: OrchestrationV2ConversationMessage.fields.scheduledTaskId,
  senderThreadId: OrchestrationV2ConversationMessage.fields.senderThreadId,
});
export type HarnessAdapterV2TurnMessage = typeof HarnessAdapterV2TurnMessage.Type;

export const HarnessAdapterV2SessionStatus = Schema.Literals([
  "starting",
  "ready",
  "running",
  "waiting",
  "stopped",
  "error",
]);
export type HarnessAdapterV2SessionStatus = typeof HarnessAdapterV2SessionStatus.Type;

export const HarnessAdapterV2Event = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("app_thread.created"),
    driver: HarnessDriverKind,
    appThread: OrchestrationV2AppThread,
    createOnly: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("harness_session.updated"),
    driver: HarnessDriverKind,
    harnessSession: OrchestrationV2HarnessSession,
  }),
  Schema.Struct({
    type: Schema.Literal("harness_thread.updated"),
    driver: HarnessDriverKind,
    harnessThread: OrchestrationV2HarnessThread,
    /** Work remaining at this point in the event stream, including native continuations. */
    pendingBackgroundWork: Schema.optional(Schema.Boolean),
    /** Persist idle background snapshots before a run subscriber exists. */
    sessionScoped: Schema.optional(Schema.Boolean),
    retainedNativeTurnIds: Schema.optional(Schema.Array(Schema.String)),
  }),
  /** The agent changed selected options itself, such as leaving plan mode once its plan ran. */
  Schema.Struct({
    type: Schema.Literal("thread_model_selection.updated"),
    driver: HarnessDriverKind,
    threadId: ThreadId,
    instanceId: HarnessInstanceId,
    /** Applies only where the thread still holds `from`, so newer user picks win. */
    changes: Schema.Array(
      Schema.Struct({ id: Schema.String, from: Schema.String, to: Schema.String }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("harness_turn.updated"),
    driver: HarnessDriverKind,
    threadId: Schema.optional(ThreadId),
    harnessTurn: OrchestrationV2HarnessTurn,
    /** Questions the adapter keeps open after this turn ends; the rest of the turn's are dismissed. */
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("node.updated"),
    driver: HarnessDriverKind,
    node: OrchestrationV2ExecutionNode,
  }),
  Schema.Struct({
    type: Schema.Literal("subagent.updated"),
    driver: HarnessDriverKind,
    subagent: OrchestrationV2Subagent,
  }),
  Schema.Struct({
    type: Schema.Literal("message.updated"),
    driver: HarnessDriverKind,
    message: OrchestrationV2ConversationMessage,
  }),
  Schema.Struct({
    type: Schema.Literal("turn_item.updated"),
    driver: HarnessDriverKind,
    turnItem: OrchestrationV2TurnItem,
    /** Persist recovered activity independently of a run subscription. */
    sessionScoped: Schema.optional(Schema.Boolean),
  }),
  /** A steer the provider queued stays `pending` until the agent reads it; `cancelled` if dropped unread. */
  Schema.Struct({
    type: Schema.Literal("steer.updated"),
    driver: HarnessDriverKind,
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    status: Schema.Literals(["pending", "completed", "cancelled"]),
    /** Acceptance arrived before the provider emitted the reply to the steer. */
    atPromptStart: Schema.optional(Schema.Literal(true)),
  }),
  // Start before the root terminal; clear only after the final covered projection.
  // Consumer lifetime cannot depend on a producer probe that runs ahead of its queue.
  Schema.Struct({
    type: Schema.Literal("background_work.updated"),
    driver: HarnessDriverKind,
    harnessTurnId: HarnessTurnId,
    pending: Schema.Boolean,
  }),
  // The query process exited under a live session before this work reported back.
  Schema.Struct({
    type: Schema.Literal("background_work.lost"),
    driver: HarnessDriverKind,
    threadId: ThreadId,
    harnessThreadId: HarnessThreadId,
    tasks: Schema.Array(OrchestrationV2PendingBackgroundTask),
  }),
  /** Unpersisted deltas go only to clients showing the row; final output arrives in turn_item.updated. */
  Schema.Struct({
    type: Schema.Literal("command_output.delta"),
    driver: HarnessDriverKind,
    threadId: ThreadId,
    itemId: TurnItemId,
    chunk: Schema.String,
  }),
  /** Unpersisted predicted next prompt; arrives after the run's root terminal. */
  Schema.Struct({
    type: Schema.Literal("prompt_suggestion.updated"),
    driver: HarnessDriverKind,
    threadId: ThreadId,
    runId: RunId,
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("runtime_request.updated"),
    driver: HarnessDriverKind,
    threadId: Schema.optional(ThreadId),
    runtimeRequest: OrchestrationV2RuntimeRequest,
  }),
  Schema.Struct({
    type: Schema.Literal("plan.updated"),
    driver: HarnessDriverKind,
    plan: OrchestrationV2PlanArtifact,
  }),
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    harnessTurnId: HarnessTurnId,
    runOrdinal: PositiveInt,
    status: Schema.Literals(["completed", "interrupted", "cancelled"]),
    failure: Schema.Null,
    reason: Schema.optional(Schema.String),
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    /** The provider dropped this turn's request before persisting it to native history. */
    promptDropped: Schema.optional(Schema.Literal(true)),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    harnessTurnId: HarnessTurnId,
    runOrdinal: PositiveInt,
    failureItemOrdinal: PositiveInt,
    /** The row the failure lands on; defaults to the turn's `terminal-failure` row. */
    failureItemId: Schema.optional(TurnItemId),
    status: Schema.Literal("failed"),
    failure: OrchestrationV2HarnessFailure,
    retry: Schema.optional(OrchestrationV2HarnessRetry),
    retryStartedAt: Schema.optional(Schema.DateTimeUtc),
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    /** The provider dropped this turn's request before persisting it to native history. */
    promptDropped: Schema.optional(Schema.Literal(true)),
    /** Child turns outlive root failure and report their own terminals; otherwise open children settle. */
    childTurnsContinue: Schema.optional(Schema.Literal(true)),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
]);
export type HarnessAdapterV2Event = typeof HarnessAdapterV2Event.Type;

export class HarnessAdapterCapabilitiesError extends Schema.TaggedError<HarnessAdapterCapabilitiesError>()(
  "HarnessAdapterCapabilitiesError",
  {
    driver: HarnessDriverKind,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider capabilities.`;
  }
}

export class HarnessAdapterOpenSessionError extends Schema.TaggedError<HarnessAdapterOpenSessionError>()(
  "HarnessAdapterOpenSessionError",
  {
    driver: HarnessDriverKind,
    harnessSessionId: HarnessSessionId,
    requiresSignIn: Schema.optional(Schema.Literal(true)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open ${this.driver} provider session ${this.harnessSessionId}.`;
  }
}

export class HarnessAdapterCloseSessionError extends Schema.TaggedError<HarnessAdapterCloseSessionError>()(
  "HarnessAdapterCloseSessionError",
  {
    driver: HarnessDriverKind,
    harnessSessionId: HarnessSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close ${this.driver} provider session ${this.harnessSessionId}.`;
  }
}

export class HarnessAdapterResumeThreadError extends Schema.TaggedError<HarnessAdapterResumeThreadError>()(
  "HarnessAdapterResumeThreadError",
  {
    driver: HarnessDriverKind,
    harnessSessionId: HarnessSessionId,
    harnessThreadId: HarnessThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resume ${this.driver} provider thread ${this.harnessThreadId}.`;
  }
}

/**
 * The native thread is live in another process that owns its writes. Starting
 * a replacement would split the conversation, so callers must not fall back.
 */
export class HarnessAdapterThreadInUseError extends Schema.TaggedError<HarnessAdapterThreadInUseError>()(
  "HarnessAdapterThreadInUseError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    detail: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The user sent `/compact` to a driver whose session has no native compaction.
 */
export class HarnessResumeUnsupportedError extends Schema.TaggedError<HarnessResumeUnsupportedError>()(
  "HarnessResumeUnsupportedError",
  { driver: HarnessDriverKind, harnessThreadId: HarnessThreadId },
) {
  override get message(): string {
    return "This provider cannot resume without a new message. Send a message to continue.";
  }
}

export class HarnessCompactionUnsupportedError extends Schema.TaggedError<HarnessCompactionUnsupportedError>()(
  "HarnessCompactionUnsupportedError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
  },
) {
  override get message(): string {
    return "This provider does not support /compact. Start a new thread to continue with a fresh context.";
  }
}

export class HarnessAdapterEnsureThreadError extends Schema.TaggedError<HarnessAdapterEnsureThreadError>()(
  "HarnessAdapterEnsureThreadError",
  {
    driver: HarnessDriverKind,
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ensure ${this.driver} provider thread for app thread ${this.threadId}.`;
  }
}

export class HarnessAdapterReadThreadSnapshotError extends Schema.TaggedError<HarnessAdapterReadThreadSnapshotError>()(
  "HarnessAdapterReadThreadSnapshotError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider thread snapshot ${this.harnessThreadId}.`;
  }
}

export class HarnessAdapterRollbackThreadError extends Schema.TaggedError<HarnessAdapterRollbackThreadError>()(
  "HarnessAdapterRollbackThreadError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    checkpointId: Schema.optional(CheckpointId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to roll back ${this.driver} provider thread ${this.harnessThreadId}.`;
  }
}

export class HarnessAdapterForkThreadError extends Schema.TaggedError<HarnessAdapterForkThreadError>()(
  "HarnessAdapterForkThreadError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to fork ${this.driver} provider thread ${this.harnessThreadId}.`;
  }
}

export class HarnessAdapterTurnStartError extends Schema.TaggedError<HarnessAdapterTurnStartError>()(
  "HarnessAdapterTurnStartError",
  {
    driver: HarnessDriverKind,
    threadId: ThreadId,
    harnessThreadId: HarnessThreadId,
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    /** The agent received no part of the turn, so context staged for it is still unsent. */
    refusedBeforePrompt: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return `Failed to start run ${this.runId} on ${this.driver} provider thread ${this.harnessThreadId}.`;
  }
}

export class HarnessAdapterSteerRunUnsupportedError extends Schema.TaggedError<HarnessAdapterSteerRunUnsupportedError>()(
  "HarnessAdapterSteerRunUnsupportedError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
  },
) {
  override get message(): string {
    return `${this.driver} provider thread ${this.harnessThreadId} does not support active-run steering.`;
  }
}

export class HarnessAdapterSteerDeclinedError extends Schema.TaggedError<HarnessAdapterSteerDeclinedError>()(
  "HarnessAdapterSteerDeclinedError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    harnessTurnId: HarnessTurnId,
  },
) {}

export class HarnessAdapterSteerRunError extends Schema.TaggedError<HarnessAdapterSteerRunError>()(
  "HarnessAdapterSteerRunError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    harnessTurnId: HarnessTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to steer active run ${this.harnessTurnId} on ${this.driver} provider thread ${this.harnessThreadId}.`;
  }
}

export class HarnessAdapterInterruptError extends Schema.TaggedError<HarnessAdapterInterruptError>()(
  "HarnessAdapterInterruptError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    harnessTurnId: HarnessTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to interrupt ${this.driver} provider turn ${this.harnessTurnId}.`;
  }
}

/** The provider did not confirm a stop in time; its processes may still be running. */
export class HarnessAdapterInterruptTimeoutError extends Schema.TaggedError<HarnessAdapterInterruptTimeoutError>()(
  "HarnessAdapterInterruptTimeoutError",
  {
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    harnessTurnId: HarnessTurnId,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `The ${this.driver} provider did not confirm stopping turn ${this.harnessTurnId} within ${this.timeoutMs} ms.`;
  }
}

export class HarnessAdapterRuntimeRequestResponseError extends Schema.TaggedError<HarnessAdapterRuntimeRequestResponseError>()(
  "HarnessAdapterRuntimeRequestResponseError",
  {
    driver: HarnessDriverKind,
    requestId: RuntimeRequestId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to respond to ${this.driver} runtime request ${this.requestId}.`;
  }
}

export class HarnessAdapterEventStreamError extends Schema.TaggedError<HarnessAdapterEventStreamError>()(
  "HarnessAdapterEventStreamError",
  {
    driver: HarnessDriverKind,
    harnessSessionId: HarnessSessionId,
    /** Set when X Code closed the session because this thread detached from it, not the provider. */
    detachedThreadId: Schema.optional(ThreadId),
    /** Set when X Code raised this itself; unset when the adapter reported its runtime failing. */
    raisedByXcode: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while streaming ${this.driver} provider session ${this.harnessSessionId} events.`;
  }
}

// Only fixed reasons reach failure messages; detail can contain private configuration.
const HarnessAdapterFailureReason = Schema.Literals([
  "previous_turn_active",
  "attachment_unreadable",
]);
export type HarnessAdapterFailureReason = typeof HarnessAdapterFailureReason.Type;

export class HarnessAdapterProtocolError extends Schema.TaggedError<HarnessAdapterProtocolError>()(
  "HarnessAdapterProtocolError",
  {
    driver: HarnessDriverKind,
    detail: Schema.String,
    reason: Schema.optional(HarnessAdapterFailureReason),
    cause: Schema.optional(Schema.Defect()),
    payload: Schema.optional(Schema.Unknown),
  },
) {
  override get message(): string {
    return `${this.driver} provider protocol error: ${this.detail}.`;
  }
}

export class HarnessAdapterSessionStoppedError extends Schema.TaggedError<HarnessAdapterSessionStoppedError>()(
  "HarnessAdapterSessionStoppedError",
  { driver: HarnessDriverKind },
) {
  override get message(): string {
    return `No running ${this.driver} session owns this thread.`;
  }
}

export const HarnessAdapterV2Error = Schema.Union([
  HarnessAdapterCapabilitiesError,
  HarnessAdapterOpenSessionError,
  HarnessAdapterCloseSessionError,
  HarnessAdapterResumeThreadError,
  HarnessAdapterThreadInUseError,
  HarnessAdapterEnsureThreadError,
  HarnessAdapterReadThreadSnapshotError,
  HarnessAdapterRollbackThreadError,
  HarnessAdapterForkThreadError,
  HarnessAdapterTurnStartError,
  HarnessResumeUnsupportedError,
  HarnessAdapterSteerRunUnsupportedError,
  HarnessAdapterSteerRunError,
  HarnessAdapterSteerDeclinedError,
  HarnessAdapterInterruptError,
  HarnessAdapterInterruptTimeoutError,
  HarnessAdapterRuntimeRequestResponseError,
  HarnessAdapterEventStreamError,
  HarnessAdapterProtocolError,
  HarnessAdapterSessionStoppedError,
]);
export type HarnessAdapterV2Error = typeof HarnessAdapterV2Error.Type;

export interface HarnessAdapterV2OpenSessionInput {
  readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
  readonly threadId: ThreadId;
  readonly harnessSessionId: HarnessSessionId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: HarnessAdapterV2RuntimePolicy;
  /** Labs flag, read live: emit `prompt_suggestion.updated` after completed turns, where the provider can. */
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly resumeFromSession?: OrchestrationV2HarnessSession;
  readonly initialNativeThreadId?: string;
  readonly initialHarnessItemIdentityVersion?: 2;
}

export interface HarnessAdapterV2EnsureThreadInput {
  readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
  readonly threadId: ThreadId;
  readonly title?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: HarnessAdapterV2RuntimePolicy;
  readonly harnessSessionId?: HarnessSessionId;
  readonly existingHarnessThread?: OrchestrationV2HarnessThread;
  readonly forceNewNativeThread?: boolean;
}

export interface HarnessAdapterV2InstructionDelivery {
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly snapshot: OrchestrationV2InstructionSnapshot;
}

export interface HarnessAdapterV2TurnInput {
  /** Persisted delivery for the latest accepted native turn, verified again against the provider checkpoint. */
  readonly previousInstructionDelivery?: Effect.Effect<
    HarnessAdapterV2InstructionDelivery | undefined
  >;

  readonly onInstructionsApplied?: (
    snapshot: OrchestrationV2InstructionSnapshot,
  ) => Effect.Effect<void>;
  readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly harnessTurnOrdinal: number;
  readonly restartContinuationOfRunId?: RunId;
  readonly resume?: true;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly message: HarnessAdapterV2TurnMessage;
  /** Leading characters of `message.text` that are inline handoff context, not the user's words. */
  readonly inlineContextLength?: number;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: HarnessAdapterV2RuntimePolicy;
  readonly appContext?: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    /** ISO time the note was last set, so a resent note reads as earlier state, not news. */
    readonly updatedAt?: string;
  }>;
}

export type HarnessAdapterV2ResumeTurnInput = Omit<
  HarnessAdapterV2TurnInput,
  "message" | "resume"
> & {
  readonly messageId: MessageId;
};

export function resumeTurnInput(input: HarnessAdapterV2ResumeTurnInput): HarnessAdapterV2TurnInput {
  const { messageId, ...turn } = input;
  return {
    ...turn,
    resume: true,
    message: { messageId, text: "", attachments: [], createdBy: "user", creationSource: "server" },
  };
}

export interface HarnessAdapterV2SteerInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly harnessTurnId: HarnessTurnId;
  readonly message: HarnessAdapterV2TurnMessage;
  /** The selection sent with the message when it differs from the running turn's. */
  readonly modelSelection?: ModelSelection;
  /** The thread's MCP app notes; the adapter sends those the agent has not seen yet. */
  readonly appContext?: HarnessAdapterV2TurnInput["appContext"];
}

export interface HarnessAdapterV2InterruptInput {
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly harnessTurnId: HarnessTurnId;
  readonly requestRuntimeRestart?: boolean;
}

export interface HarnessAdapterV2RuntimeRequestResponseInput {
  readonly requestId: RuntimeRequestId;
  readonly decision?: HarnessApprovalDecision;
  readonly feedback?: string;
  readonly answers?: HarnessUserInputAnswers;
}

export interface HarnessAdapterV2ThreadSnapshot {
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  /** Ids in `messages` that hold the agent's reasoning, not its reply. */
  readonly reasoningMessageIds?: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly harnessPayload?: unknown;
}

export interface HarnessAdapterV2ReadThreadSnapshotInput {
  readonly harnessThread: OrchestrationV2HarnessThread;
}

export type HarnessAdapterV2RollbackTarget =
  | {
      readonly type: "thread_start";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: 0;
    }
  | {
      readonly type: "harness_turn";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: number;
      readonly harnessTurn: OrchestrationV2HarnessTurn;
      readonly message?: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "attachments">;
    };

export interface HarnessAdapterV2RollbackThreadInput {
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly target: HarnessAdapterV2RollbackTarget;
  readonly harnessThreadTurns: ReadonlyArray<OrchestrationV2HarnessTurn>;
}

export interface HarnessAdapterV2ForkThreadInput {
  readonly sourceHarnessThread: OrchestrationV2HarnessThread;
  readonly sourceHarnessTurns?: ReadonlyArray<OrchestrationV2HarnessTurn>;
  readonly harnessTurnId?: HarnessTurnId;
  readonly targetThreadId: ThreadId;
  readonly ownerNodeId?: NodeId;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: HarnessAdapterV2RuntimePolicy;
}

export interface HarnessAdapterV2EventSubscription {
  readonly events: Stream.Stream<HarnessAdapterV2Event, HarnessAdapterV2Error>;
  readonly close: Effect.Effect<void>;
}

export interface HarnessAdapterV2HistoricalContext {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly context: string;
}

export interface HarnessAdapterV2McpTool {
  readonly name: string;
  // Apps reject a `hostContext.toolInfo.tool` without one.
  readonly inputSchema: unknown;
  readonly _meta?: unknown;
  readonly annotations?: unknown;
}

export interface HarnessAdapterV2McpCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
  readonly _meta?: unknown;
}

export interface HarnessAdapterV2McpApps {
  readonly listTools: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
  }) => Effect.Effect<ReadonlyArray<HarnessAdapterV2McpTool>, HarnessAdapterV2Error>;
  readonly callTool: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<HarnessAdapterV2McpCallToolResult, HarnessAdapterV2Error>;
  readonly readResource: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, HarnessAdapterV2Error>;
}

/**
 * Signs one of the session's MCP servers in. `start` returns the page to approve
 * on; `complete` takes the address the browser was sent back to afterwards,
 * usually a localhost page that may sit on another machine, and finishes here.
 */
export interface HarnessAdapterV2McpSignIn {
  readonly start: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
  }) => Effect.Effect<
    { readonly authorizationUrl: string | null },
    HarnessMcpSignInError | HarnessAdapterV2Error
  >;
  readonly complete: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<void, HarnessMcpSignInError | HarnessAdapterV2Error>;
}

export type HarnessAdapterV2SubagentOutcome = {
  readonly status: "completed" | "failed" | "cancelled";
  readonly completedAt: NonNullable<OrchestrationV2Subagent["completedAt"]>;
  readonly result: OrchestrationV2Subagent["result"];
};

export interface HarnessAdapterV2SessionRuntime {
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
  readonly harnessSessionId: HarnessSessionId;
  readonly harnessSession: OrchestrationV2HarnessSession;
  /** False keeps conversations alive when the provider cannot restore them after a restart. */
  readonly canResumeAfterRestart?: boolean;
  readonly events: Stream.Stream<HarnessAdapterV2Event, HarnessAdapterV2Error>;
  /** Manager runtimes broadcast independent subscriptions; adapters may expose only a single-consumer stream. */
  readonly subscribeEvents?: Effect.Effect<HarnessAdapterV2EventSubscription>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  /** Root-subscription probe; replacement checks opt in to subagents owned by the live process. */
  readonly hasPendingBackgroundWorkForThread?: (
    harnessThread: OrchestrationV2HarnessThread,
    options?: { readonly includeSubagents?: boolean },
  ) => Effect.Effect<boolean>;
  /**
   * Set only if all session background tasks and tool calls end with its process. Releasing the
   * session then clears its task roster and interrupts its open tool calls; otherwise threads
   * must keep Waiting.
   */
  readonly backgroundTasksEndWithProcess?: true;
  readonly getModelContextWindow?: (
    modelSelection: ModelSelection,
    cwd?: string | null,
  ) => number | undefined;
  readonly canReuseContextUsage?: (previous: ModelSelection, next: ModelSelection) => boolean;
  /**
   * False when the native session no longer holds a cancelled turn's request. Set only by
   * providers that can drop one, so a turn a restart cut off is settled like a Stop.
   */
  readonly nativeTurnKept?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly nativeTurnId: string;
  }) => Effect.Effect<boolean, HarnessAdapterV2Error>;
  /** Excludes turn-scoped options from native thread load matching. */
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly ensureThread: (
    input: HarnessAdapterV2EnsureThreadInput,
  ) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapterV2Error>;
  readonly resumeThread: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly threadId?: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: HarnessAdapterV2RuntimePolicy;
    /** The native session is the only copy of the thread's imported history: fail when it is gone. */
    readonly importedNativeSession?: boolean;
  }) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapterV2Error>;
  /** False means the native protocol explicitly does not support history injection. */
  readonly injectHistory?: (
    input: HarnessAdapterV2HistoricalContext & {
      readonly harnessThread: OrchestrationV2HarnessThread;
    },
  ) => Effect.Effect<boolean, HarnessAdapterV2Error>;
  readonly getAppliedInstructions?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
  }) => Effect.Effect<OrchestrationV2InstructionSnapshot | undefined, HarnessAdapterV2Error>;
  readonly detachThreadPolicy?: "detach" | "interrupt";
  readonly terminateSession?: Effect.Effect<void, HarnessAdapterV2Error>;
  readonly instructionRevisionReplaced?: true | undefined;
  readonly startTurn: (
    input: HarnessAdapterV2TurnInput,
  ) => Effect.Effect<void, HarnessAdapterV2Error>;
  readonly resumeTurn?: (
    input: HarnessAdapterV2ResumeTurnInput,
  ) => Effect.Effect<void, HarnessAdapterV2Error>;
  readonly compactThread?: (
    input: HarnessAdapterV2TurnInput,
  ) => Effect.Effect<void, HarnessAdapterV2Error>;
  readonly steerTurn: (
    input: HarnessAdapterV2SteerInput,
  ) => Effect.Effect<void, HarnessAdapterV2Error>;
  /** Applies a thread's new selection to its running process where the provider can; otherwise it waits for the next turn. */
  readonly applyModelSelection?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<void, HarnessAdapterV2Error>;
  /** Renames the provider's native session while its process is running; otherwise the next turn does. */
  readonly applyThreadTitle?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly title: string;
  }) => Effect.Effect<void, HarnessAdapterV2Error>;
  readonly stopTask?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly taskId: string;
  }) => Effect.Effect<void, HarnessAdapterV2Error>;
  /** Stops one pending background task by its `taskId`; false when none is running. */
  readonly stopBackgroundTask?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly taskId: string;
  }) => Effect.Effect<boolean, HarnessAdapterV2Error>;
  /**
   * Marks or unmarks background tasks the agent will resume from, using the ids the agent saw.
   * Ids not running on this provider thread come back unmatched and change nothing.
   */
  readonly awaitBackgroundTasks?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly taskIds: ReadonlyArray<string>;
    readonly awaited: boolean;
  }) => Effect.Effect<{ readonly matched: ReadonlyArray<string> }, HarnessAdapterV2Error>;
  readonly interruptTurn: (
    input: HarnessAdapterV2InterruptInput,
  ) => Effect.Effect<void, HarnessAdapterV2Error>;
  readonly stopSubagent?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly nativeTaskId: string;
    /** A delayed Stop must not interrupt a task resumed after this request. */
    readonly requestedAt?: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<void | HarnessAdapterV2SubagentOutcome, HarnessAdapterV2Error>;
  readonly unloadThread?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    /** Wait for native unload before another runtime takes over this thread. */
    readonly awaitClosed?: boolean;
    /** Also hide it from the provider's own clients where it can; resuming it must restore it. */
    readonly archive?: boolean;
  }) => Effect.Effect<void, HarnessAdapterV2Error>;
  readonly respondToRuntimeRequest: (
    input: HarnessAdapterV2RuntimeRequestResponseInput,
  ) => Effect.Effect<void, HarnessAdapterV2Error>;
  readonly readThreadSnapshot: (
    input: HarnessAdapterV2ReadThreadSnapshotInput,
  ) => Effect.Effect<HarnessAdapterV2ThreadSnapshot, HarnessAdapterV2Error>;
  readonly uploadFeedback?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly reason?: string;
  }) => Effect.Effect<{ readonly feedbackId: string }, HarnessAdapterV2Error>;
  /** Absent means non-interactive apps with plain tool rows. */
  readonly mcpApps?: HarnessAdapterV2McpApps;
  /** Absent when the agent has no way to sign an MCP server in. */
  readonly mcpSignIn?: HarnessAdapterV2McpSignIn;
  readonly rollbackThread: (
    input: HarnessAdapterV2RollbackThreadInput,
  ) => Effect.Effect<HarnessAdapterV2ThreadSnapshot, HarnessAdapterV2Error>;
  readonly forkThread: (
    input: HarnessAdapterV2ForkThreadInput,
  ) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapterV2Error>;
}

export class HarnessAdapterV2 extends Context.Service<
  HarnessAdapterV2,
  {
    readonly instanceId: HarnessInstanceId;
    readonly driver: HarnessDriverKind;
    /**
     * Set when `openSession` rates the version the runtime reports at its handshake. The host then
     * skips its own check, which only knows the version from the last status probe.
     */
    readonly checksVersionAtHandshake?: boolean;
    readonly getCapabilities: () => Effect.Effect<
      OrchestrationV2HarnessCapabilities,
      HarnessAdapterV2Error
    >;
    readonly planSelectionTransition: (
      input: HarnessSelectionTransitionInput,
    ) => Effect.Effect<HarnessSelectionTransitionPlan, HarnessAdapterV2Error>;
    readonly openSession: (
      input: HarnessAdapterV2OpenSessionInput,
    ) => Effect.Effect<HarnessAdapterV2SessionRuntime, HarnessAdapterV2Error, Scope.Scope>;
  }
>()("@xcode/harness-core/server/HarnessAdapter/HarnessAdapterV2") {}
