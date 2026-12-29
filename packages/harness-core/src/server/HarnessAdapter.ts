// oxlint-disable-next-line effecttsgo/node-builtin-import -- reuse keys need a synchronous SHA-256; Crypto.digest is effectful.
import * as NodeCrypto from "node:crypto";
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
  type ServerHarnessAuth,
  ThreadId,
  TurnItemId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type {
  HarnessSelectionTransitionInput,
  HarnessSelectionTransitionPlan,
} from "./selectionTransition.ts";

/** The folders of a multi-folder thread besides `cwd`. Single-folder threads omit it. */
export const HarnessAdapterRuntimeWorkspace = Schema.Struct({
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
export type HarnessAdapterRuntimeWorkspace = typeof HarnessAdapterRuntimeWorkspace.Type;

export const HarnessAdapterRuntimePolicy = Schema.Struct({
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
  workspace: Schema.optional(HarnessAdapterRuntimeWorkspace),
  /**
   * Variables the workspace adds to the agent's processes, such as `GH_TOKEN` for the GitHub
   * login Settings chose for its repository. Secret until the adapter hands them to a process.
   * A `Redacted` label names the account, so a renewed token is not taken for another login.
   */
  environment: Schema.optional(Schema.Record(Schema.String, Schema.Redacted(Schema.String))),
});
export type HarnessAdapterRuntimePolicy = typeof HarnessAdapterRuntimePolicy.Type;

/** The policy's workspace variables as plain values, for a process's environment. */
export function runtimePolicyEnvironment(
  policy: Pick<HarnessAdapterRuntimePolicy, "environment"> | null | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(policy?.environment ?? {}).map(([name, value]) => [name, Redacted.value(value)]),
  );
}

const secretDigest = (value: Redacted.Redacted<string>) =>
  NodeCrypto.createHash("sha256").update(Redacted.value(value)).digest("hex");

/** Tells processes started with different workspace variables apart, without holding a secret. */
export function runtimePolicyEnvironmentKey(
  policy: Pick<HarnessAdapterRuntimePolicy, "environment"> | null | undefined,
): string {
  return JSON.stringify(
    Object.entries(policy?.environment ?? {})
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => [name, secretDigest(value)]),
  );
}

/**
 * Whose variables these are, by `Redacted` label: unchanged when an account's token is renewed.
 * Without a label the account is unknown, so any other value counts as another account.
 */
export function runtimePolicyEnvironmentAccountKey(
  policy: Pick<HarnessAdapterRuntimePolicy, "environment"> | null | undefined,
): string {
  return JSON.stringify(
    Object.entries(policy?.environment ?? {})
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => [name, value.label ?? secretDigest(value)]),
  );
}

export const HarnessAdapterTurnMessage = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  createdBy: OrchestrationV2ConversationMessage.fields.createdBy,
  creationSource: OrchestrationV2ConversationMessage.fields.creationSource,
  delegatedCompletion: OrchestrationV2ConversationMessage.fields.delegatedCompletion,
  scheduledTaskId: OrchestrationV2ConversationMessage.fields.scheduledTaskId,
  senderThreadId: OrchestrationV2ConversationMessage.fields.senderThreadId,
  /** Pending steers included in this prompt, in delivery order. */
  carriedSteerMessageIds: Schema.optional(Schema.Array(MessageId)),
});
export type HarnessAdapterTurnMessage = typeof HarnessAdapterTurnMessage.Type;

export const HarnessAdapterSessionStatus = Schema.Literals([
  "starting",
  "ready",
  "running",
  "waiting",
  "stopped",
  "error",
]);
export type HarnessAdapterSessionStatus = typeof HarnessAdapterSessionStatus.Type;

export const HarnessAdapterEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("app_thread.created"),
    driver: HarnessDriverKind,
    appThread: OrchestrationV2AppThread,
    createOnly: Schema.optional(Schema.Boolean),
    /** The run that shows this child, which takes it in even after its root turn ended. */
    runId: Schema.optional(RunId),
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
  /** The agent changed its model or options itself: a refusal fallback, or leaving plan mode. */
  Schema.Struct({
    type: Schema.Literal("thread_model_selection.updated"),
    driver: HarnessDriverKind,
    threadId: ThreadId,
    instanceId: HarnessInstanceId,
    /** Applies only where the thread still holds `from`, so newer user picks win. */
    modelChange: Schema.optional(Schema.Struct({ from: Schema.String, to: Schema.String })),
    changes: Schema.Array(
      Schema.Struct({ id: Schema.String, from: Schema.String, to: Schema.String }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("harness_turn.updated"),
    driver: HarnessDriverKind,
    threadId: Schema.optional(ThreadId),
    harnessTurn: OrchestrationV2HarnessTurn,
    /** Questions and approvals the adapter keeps open after this turn ends. */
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
    /** Persist a change seen after the run settled, when no run subscriber receives it. */
    sessionScoped: Schema.optional(Schema.Boolean),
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
    /** A transient 429 can still be a transport error without proof of exhausted quota. */
    rateLimited: Schema.optional(Schema.Boolean),
    /** Native children can retry against a different upstream than their parent. */
    retryModel: Schema.optional(Schema.String),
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
    /** Replace any retained live tail before appending (e.g., cursor-zero shell recovery). */
    replace: Schema.optional(Schema.Boolean),
    /** In-process recovery after hub eviction. Includes this chunk, never sent to clients. */
    snapshot: Schema.optional(
      Schema.declare<() => string>((value): value is () => string => typeof value === "function"),
    ),
  }),
  /** Unpersisted predicted next prompt for the run; empty `text` withdraws it. */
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
  /** Ends a root turn. The server ends its stored provider turn too; no terminal harness_turn.updated is needed. */
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: HarnessDriverKind,
    harnessThreadId: HarnessThreadId,
    harnessTurnId: HarnessTurnId,
    runOrdinal: PositiveInt,
    status: Schema.Literals(["completed", "interrupted", "cancelled"]),
    failure: Schema.Null,
    reason: Schema.optional(Schema.String),
    /** An answer-only interrupt leaves background agents reporting to this run. */
    childTurnsContinue: Schema.optional(Schema.Literal(true)),
    /** The turn ended on tool calls the harness blocked without asking the user. */
    permissionDenied: Schema.optional(Schema.Literal(true)),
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
    rateLimited: Schema.optional(Schema.Boolean),
    modelCooldown: Schema.optional(
      Schema.Struct({
        resetAt: Schema.NullOr(Schema.String),
        windowId: Schema.optional(Schema.String),
        // Absent for a model-only limit, null for an account rejection with no reset time.
        accountResetAt: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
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
export type HarnessAdapterEvent = typeof HarnessAdapterEvent.Type;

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

export const HarnessAdapterError = Schema.Union([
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
export type HarnessAdapterError = typeof HarnessAdapterError.Type;

export interface HarnessAdapterOpenSessionInput {
  readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
  readonly threadId: ThreadId;
  readonly harnessSessionId: HarnessSessionId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: HarnessAdapterRuntimePolicy;
  /** Providers that negotiate suggestions at initialization need the opening turn's eligibility. */
  readonly initialTurnAllowsPromptSuggestions?: boolean;
  /** Labs flag, read live: emit `prompt_suggestion.updated` after completed turns, where the provider can. */
  readonly promptSuggestions?: Effect.Effect<boolean>;
  /** Labs flag, read live: compact a thread's context beside the turn, where the provider can. */
  readonly backgroundCompaction?: Effect.Effect<boolean>;
  readonly resumeFromSession?: OrchestrationV2HarnessSession;
  readonly initialNativeThreadId?: string;
  /**
   * Fail when `initialNativeThreadId` cannot be loaded instead of opening another session. For a
   * caller with nothing to carry into a replacement: a history read, or an import X Code holds no copy of.
   */
  readonly requireExistingSession?: boolean;
  readonly initialHarnessItemIdentityVersion?: 2;
}

export interface HarnessAdapterEnsureThreadInput {
  readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
  readonly threadId: ThreadId;
  readonly title?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: HarnessAdapterRuntimePolicy;
  readonly harnessSessionId?: HarnessSessionId;
  readonly existingHarnessThread?: OrchestrationV2HarnessThread;
  readonly forceNewNativeThread?: boolean;
}

export interface HarnessAdapterV2InstructionDelivery {
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly snapshot: OrchestrationV2InstructionSnapshot;
}

export interface HarnessAdapterTurnInput {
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
  readonly message: HarnessAdapterTurnMessage;
  /** Leading characters of `message.text` that are inline handoff context, not the user's words. */
  readonly inlineContextLength?: number;
  /**
   * Run right before the prompt can first reach the harness, after every wait that sends nothing.
   * A start interrupted before this delivered nothing, so the native session stays usable. If it
   * fails, fail the start without sending the prompt.
   */
  readonly onPromptOffer?: Effect.Effect<void, HarnessAdapterTurnStartError>;
  /**
   * Set when `message` carries pending context and the user's own text probably names a grouped
   * command such as `/git/hello`. An adapter whose harness has that command now sends this text
   * with no files instead, marks its harness turn `contextDeferred`, and runs `onSend` in place of
   * `onPromptOffer`. Otherwise it sends `message` as usual.
   */
  readonly bareCommand?: {
    readonly text: string;
    readonly onSend: Effect.Effect<void>;
  };
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: HarnessAdapterRuntimePolicy;
  readonly appContext?: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    /** ISO time the note was last set, so a resent note reads as earlier state, not news. */
    readonly updatedAt?: string;
  }>;
  /** The highest stored turn ordinal of a provider thread in an app thread, or 0. */
  readonly readLatestHarnessTurnOrdinal?: (input: {
    readonly threadId: ThreadId;
    readonly harnessThreadId: HarnessThreadId;
  }) => Effect.Effect<number>;
}

export type HarnessAdapterResumeTurnInput = Omit<HarnessAdapterTurnInput, "message" | "resume"> & {
  readonly messageId: MessageId;
};

export function resumeTurnInput(input: HarnessAdapterResumeTurnInput): HarnessAdapterTurnInput {
  const { messageId, ...turn } = input;
  return {
    ...turn,
    resume: true,
    message: { messageId, text: "", attachments: [], createdBy: "user", creationSource: "server" },
  };
}

export interface HarnessAdapterSteerInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly harnessTurnId: HarnessTurnId;
  readonly message: HarnessAdapterTurnMessage;
  /** The selection sent with the message when it differs from the running turn's. */
  readonly modelSelection?: ModelSelection;
  /** The thread's MCP app notes; the adapter sends those the agent has not seen yet. */
  readonly appContext?: HarnessAdapterTurnInput["appContext"];
  /**
   * The orchestrator sends this steer again as a turn if the provider never reads it. Report one
   * that could not be submitted as `cancelled`, and tell nobody to resend one dropped unread.
   */
  readonly requeuedIfUnread?: boolean;
}

export interface HarnessAdapterInterruptInput {
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly harnessTurnId: HarnessTurnId;
  readonly requestRuntimeRestart?: boolean;
}

export interface HarnessAdapterRuntimeRequestResponseInput {
  readonly requestId: RuntimeRequestId;
  readonly decision?: HarnessApprovalDecision;
  readonly feedback?: string;
  readonly answers?: HarnessUserInputAnswers;
}

export interface HarnessAdapterThreadSnapshot {
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  /** Ids in `messages` that hold the agent's reasoning, not its reply. */
  readonly reasoningMessageIds?: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly harnessPayload?: unknown;
}

export interface HarnessAdapterReadThreadSnapshotInput {
  readonly harnessThread: OrchestrationV2HarnessThread;
}

export type HarnessAdapterRollbackTarget =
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

export interface HarnessAdapterRollbackThreadInput {
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly target: HarnessAdapterRollbackTarget;
  readonly harnessThreadTurns: ReadonlyArray<OrchestrationV2HarnessTurn>;
  /** Whether files are restored next, which background work left running could overwrite. */
  readonly restoreFiles?: boolean;
}

export interface HarnessAdapterForkThreadInput {
  readonly sourceHarnessThread: OrchestrationV2HarnessThread;
  readonly sourceHarnessTurns?: ReadonlyArray<OrchestrationV2HarnessTurn>;
  readonly harnessTurnId?: HarnessTurnId;
  /** Whether the boundary run saved a reply. Omitted means unknown, so adapters must not skip it. */
  readonly sourceRunHasAssistantMessage?: Effect.Effect<boolean>;
  /** The message that started the run `harnessTurnId` belongs to. */
  readonly message?: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "attachments"> &
    Partial<Pick<OrchestrationV2ConversationMessage, "createdBy" | "creationSource">>;
  readonly targetThreadId: ThreadId;
  readonly ownerNodeId?: NodeId;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: HarnessAdapterRuntimePolicy;
}

/** A native compaction run on a copy of a session while the session kept working. */
export interface HarnessAdapterPreparedCompaction {
  /** The native session holding the compacted copy. */
  readonly nativeThreadId: string;
  /** The native session it was copied from. */
  readonly sourceNativeThreadId: string;
  /** The last completed native item of the source the copy holds; what follows it is the tail. */
  readonly cutPoint: string;
  /** The copy's context size right after compaction, before the tail. Left out only by a provider that checks the fit itself at apply. */
  readonly afterTokenCount?: number;
  /** The source's context size at the cut, when the provider can tell; the tail is counted from it. */
  readonly tokensAtCut?: number;
  /** A harness that consumes its own copy can also release it without compacting. */
  readonly isInstalled?: () => boolean;
}

export interface HarnessAdapterEventSubscription {
  readonly events: Stream.Stream<HarnessAdapterEvent, HarnessAdapterError>;
  readonly close: Effect.Effect<void>;
}

export interface HarnessAdapterHistoricalContext {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly context: string;
}

export interface HarnessAdapterMcpTool {
  readonly name: string;
  // Apps reject a `hostContext.toolInfo.tool` without one.
  readonly inputSchema: unknown;
  readonly _meta?: unknown;
  readonly annotations?: unknown;
}

export interface HarnessAdapterMcpCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
  readonly _meta?: unknown;
}

export interface HarnessAdapterMcpApps {
  readonly listTools: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
  }) => Effect.Effect<ReadonlyArray<HarnessAdapterMcpTool>, HarnessAdapterError>;
  readonly callTool: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<HarnessAdapterMcpCallToolResult, HarnessAdapterError>;
  readonly readResource: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, HarnessAdapterError>;
}

/**
 * Signs one of the session's MCP servers in. `start` returns the page to approve
 * on; `complete` takes the address the browser was sent back to afterwards,
 * usually a localhost page that may sit on another machine, and finishes here.
 */
export interface HarnessAdapterMcpSignIn {
  readonly start: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
  }) => Effect.Effect<
    { readonly authorizationUrl: string | null },
    HarnessMcpSignInError | HarnessAdapterError
  >;
  readonly complete: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly server: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<void, HarnessMcpSignInError | HarnessAdapterError>;
}

export type HarnessAdapterSubagentOutcome = {
  readonly status: "completed" | "failed" | "cancelled";
  readonly completedAt: NonNullable<OrchestrationV2Subagent["completedAt"]>;
  readonly result: OrchestrationV2Subagent["result"];
};

export interface HarnessAdapterSessionRuntime {
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
  readonly harnessSessionId: HarnessSessionId;
  readonly harnessSession: OrchestrationV2HarnessSession;
  /** False keeps conversations alive when the provider cannot restore them after a restart. */
  readonly canResumeAfterRestart?: boolean;
  /** How long an idle session stays open, when the provider does useful work while idle. */
  readonly idleTimeoutMs?: number;
  /** A running session may outlive the login whose allowance it reports. */
  readonly isUsageLoginCurrent?: (retryLogin?: ServerHarnessAuth) => boolean;
  readonly events: Stream.Stream<HarnessAdapterEvent, HarnessAdapterError>;
  /** Called with the original item after the event pump has persisted or forwarded its update. */
  readonly onTurnItemDelivered?: (item: OrchestrationV2TurnItem) => void;
  /** Manager runtimes broadcast independent subscriptions; adapters may expose only a single-consumer stream. */
  readonly subscribeEvents?: (
    accept?: (event: HarnessAdapterEvent) => boolean,
  ) => Effect.Effect<HarnessAdapterEventSubscription>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  /**
   * Whether the process holds hooks of a skill, which a resume does not restore. Only the idle
   * release waits for them: they are not work, so a thread can still settle or detach.
   */
  readonly holdsSkillHooks?: Effect.Effect<boolean>;
  /** A command can still report its exit after its wait expires. Do not pin idle sessions for it. */
  readonly hasRunningDetachedCommand?: Effect.Effect<boolean>;
  /** Root-subscription probe; replacement checks opt in to subagents owned by the live process. */
  readonly hasPendingBackgroundWorkForThread?: (
    harnessThread: OrchestrationV2HarnessThread,
    options?: { readonly includeSubagents?: boolean },
  ) => Effect.Effect<boolean>;
  /** Snapshot of which native tasks may still be running after Stop, excluding reports in flight. */
  readonly backgroundTaskProbeAfterStop?: (
    harnessThread: OrchestrationV2HarnessThread,
  ) => Effect.Effect<(nativeTaskId: string) => boolean>;
  /** Work ended but its wake turn has not started; the stored roster still lists it as running. */
  readonly owesBackgroundWake?: (
    harnessThread: OrchestrationV2HarnessThread,
  ) => Effect.Effect<boolean>;
  /**
   * Set only if all session background tasks and tool calls end with its process. Releasing the
   * session then clears its task roster and interrupts its open tool calls; otherwise threads
   * must keep Waiting.
   */
  readonly backgroundTasksEndWithProcess?: true;
  /**
   * Whether a network change may now end an idle session before its timeout, or unload the idle
   * thread of a shared one. Set it only if that closes the connection to the model, the agent can
   * resume the conversation, and X sees the background work and dev servers it started.
   */
  readonly releaseOnNetworkChange?: Effect.Effect<boolean>;
  /** Whether something outside X Code deleted or replaced the program this process runs. */
  readonly programReplaced?: Effect.Effect<boolean>;
  /**
   * Called before Force stop closes the session. Set it when the process can outlive its session,
   * so that this one ends with it and serves no later session.
   */
  readonly retireProcess?: Effect.Effect<void>;
  /** A steering interrupt can leave session-owned work that an explicit Stop must end. */
  readonly closeSessionOnStop?: true;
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
  }) => Effect.Effect<boolean, HarnessAdapterError>;
  /** Excludes turn-scoped options from native thread load matching. */
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly ensureThread: (
    input: HarnessAdapterEnsureThreadInput,
  ) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapterError>;
  readonly resumeThread: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly threadId?: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: HarnessAdapterRuntimePolicy;
    /** The native session is the only copy of the thread's imported history: fail when it is gone. */
    readonly importedNativeSession?: boolean;
    /** The run this load is for, when it continues a run a server restart cut off. */
    readonly restartContinuationRunId?: RunId;
  }) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapterError>;
  /**
   * How a native subagent's first run since `startedAt` ended, waiting for it if it still runs.
   * Undefined if the session itself tracks the subagent, is already asked, unloads `harnessThread`,
   * or gets only errors for minutes.
   */
  readonly subagentOutcome?: (input: {
    /** The loaded parent thread. */
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly subagentId: OrchestrationV2Subagent["id"];
    readonly nativeThreadId: string;
    readonly startedAt: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<HarnessAdapterSubagentOutcome | undefined, HarnessAdapterError>;
  /**
   * Stops what a restart load keeps running for `runId`, once that run ended for good before
   * its turn started. A load for another run is left alone.
   */
  readonly endRestartLoad?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly runId: RunId;
  }) => Effect.Effect<void>;
  /**
   * Hands the restart load of `runId` to `retryRunId`, the run that retries its failed start.
   * A session that still has the thread loaded gets no second load to learn this from.
   */
  readonly retryRestartLoad?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly runId: RunId;
    readonly retryRunId: RunId;
  }) => Effect.Effect<void>;
  /** False means the native protocol explicitly does not support history injection. */
  readonly injectHistory?: (
    input: HarnessAdapterHistoricalContext & {
      readonly harnessThread: OrchestrationV2HarnessThread;
    },
  ) => Effect.Effect<boolean, HarnessAdapterError>;
  readonly getAppliedInstructions?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
  }) => Effect.Effect<OrchestrationV2InstructionSnapshot | undefined, HarnessAdapterError>;
  readonly detachThreadPolicy?: "detach" | "interrupt";
  readonly terminateSession?: Effect.Effect<void, HarnessAdapterError>;
  readonly instructionRevisionReplaced?: true | undefined;
  readonly startTurn: (input: HarnessAdapterTurnInput) => Effect.Effect<void, HarnessAdapterError>;
  readonly resumeTurn?: (
    input: HarnessAdapterResumeTurnInput,
  ) => Effect.Effect<void, HarnessAdapterError>;
  readonly compactThread?: (
    input: HarnessAdapterTurnInput,
  ) => Effect.Effect<void, HarnessAdapterError>;
  /** A pinned head means rewind on this provider. Others advance it after every turn. */
  readonly compactionRequiresUnpinnedHead?: boolean;
  /**
   * Copies the native session at its latest completed point and runs the provider's own
   * compaction on the copy, without touching the live session or its turn. Absent when the
   * provider cannot, or compacts in the background by itself. Null means no usable cut yet;
   * retry on later usage in this turn. The prepare scope owns cleanup on failure or interruption.
   */
  readonly prepareCompaction?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<HarnessAdapterPreparedCompaction | null, HarnessAdapterError, Scope.Scope>;
  /** The source still owns work that switching to a copy would end. The caller keeps the copy. */
  readonly preparedCompactionBlocked?: (
    harnessThread: OrchestrationV2HarnessThread,
  ) => Effect.Effect<boolean>;
  /**
   * Called only while no turn runs on the provider thread. Adds what the source session gained
   * after the cut to the copy and returns the same provider thread on the copy, or null when the
   * source moved on (its cut is gone, or work would be lost) and the caller compacts as before.
   */
  readonly applyPreparedCompaction?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly prepared: HarnessAdapterPreparedCompaction;
    /** The selection the copy was prepared with. */
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<OrchestrationV2HarnessThread | null, HarnessAdapterError>;
  /**
   * Where the provider compacts this native session by itself, when it knows and token usage
   * leaves `autoCompactThreshold` out. Only background compaction reads it.
   */
  readonly compactionThreshold?: (nativeThreadId: string) => Effect.Effect<number | undefined>;
  /** Best effort removal of a copy that will not be applied. */
  readonly discardPreparedCompaction?: (
    prepared: HarnessAdapterPreparedCompaction,
  ) => Effect.Effect<void>;
  /**
   * Compaction retains user input verbatim, so delegated results and other threads' messages
   * arrive as references the agent reads with a tool.
   */
  readonly prefersMessageReferences?: boolean;
  /** Whether the running provider can confirm which restart prompt it recorded. */
  readonly supportsRestartSteerReceipts?: () => boolean;
  /** Native steers stay pending from submission until this session reports a receipt. */
  readonly reportsSteerAcceptance?: boolean;
  readonly steerTurn: (input: HarnessAdapterSteerInput) => Effect.Effect<void, HarnessAdapterError>;
  /** Applies a thread's new selection to its running process where the provider can; otherwise it waits for the next turn. */
  readonly applyModelSelection?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<void, HarnessAdapterError>;
  /** Renames the provider's native session while its process is running; otherwise the next turn does. */
  readonly applyThreadTitle?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly title: string;
  }) => Effect.Effect<void, HarnessAdapterError>;
  readonly stopTask?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly taskId: string;
  }) => Effect.Effect<void, HarnessAdapterError>;
  /** Stops one pending background task by its `taskId`; false when none is running. */
  readonly stopBackgroundTask?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly taskId: string;
  }) => Effect.Effect<boolean, HarnessAdapterError>;
  /**
   * Marks or unmarks background tasks the agent will resume from, using the ids the agent saw.
   * Ids not running on this provider thread come back unmatched and change nothing. Each mark
   * replaces the last, so `needsUserAction` is set only while `awaited` is, and a plain mark clears it.
   */
  readonly awaitBackgroundTasks?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly taskIds: ReadonlyArray<string>;
    readonly awaited: boolean;
    /** Only a person can end this work, so the thread asks for input instead of showing Working. */
    readonly needsUserAction?: boolean;
  }) => Effect.Effect<
    {
      readonly matched: ReadonlyArray<string>;
      /**
       * Why nothing matched. `foreground_subagent`: the tasks run and were marked, but stop when the
       * subagent that owns them ends its turn, so they cannot wake it. The others are for analytics:
       * whether this session ever listed one of the ids.
       */
      readonly unmatchedKind?: "finished" | "never_listed" | "foreground_subagent";
    },
    HarnessAdapterError
  >;
  /**
   * Set when an awaited task holds the provider turn open, so the run stays active and the
   * thread cannot leave Working. Marks with `needsUserAction` are then refused.
   */
  readonly holdsTurnForBackgroundWait?: true;
  readonly interruptTurn: (
    input: HarnessAdapterInterruptInput,
  ) => Effect.Effect<void, HarnessAdapterError>;
  readonly stopSubagent?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly nativeTaskId: string;
    /** A delayed Stop must not interrupt a task resumed after this request. */
    readonly requestedAt?: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<void | HarnessAdapterSubagentOutcome, HarnessAdapterError>;
  readonly unloadThread?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    /** Wait for native unload before another runtime takes over this thread. */
    readonly awaitClosed?: boolean;
    /** Also hide it from the provider's own clients where it can; resuming it must restore it. */
    readonly archive?: boolean;
  }) => Effect.Effect<void, HarnessAdapterError>;
  /** True while an archive by `unloadThread` holds, so the thread is unloaded and asking again is futile. */
  readonly isThreadArchived?: (harnessThread: OrchestrationV2HarnessThread) => boolean;
  readonly respondToRuntimeRequest: (
    input: HarnessAdapterRuntimeRequestResponseInput,
  ) => Effect.Effect<void, HarnessAdapterError>;
  readonly readThreadSnapshot: (
    input: HarnessAdapterReadThreadSnapshotInput,
  ) => Effect.Effect<HarnessAdapterThreadSnapshot, HarnessAdapterError>;
  readonly uploadFeedback?: (input: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly reason?: string;
  }) => Effect.Effect<{ readonly feedbackId: string }, HarnessAdapterError>;
  /** Absent means non-interactive apps with plain tool rows. */
  readonly mcpApps?: HarnessAdapterMcpApps;
  /** Absent when the agent has no way to sign an MCP server in. */
  readonly mcpSignIn?: HarnessAdapterMcpSignIn;
  readonly rollbackThread: (
    input: HarnessAdapterRollbackThreadInput,
  ) => Effect.Effect<HarnessAdapterThreadSnapshot, HarnessAdapterError>;
  readonly forkThread: (
    input: HarnessAdapterForkThreadInput,
  ) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapterError>;
}

export interface ViewedIdlePolicy {
  readonly timeoutMs: number;
  /** Completes when keeping this session warm would reuse stale state. */
  readonly invalidated: Effect.Effect<void>;
}

export class HarnessAdapter extends Context.Service<
  HarnessAdapter,
  {
    readonly instanceId: HarnessInstanceId;
    readonly driver: HarnessDriverKind;
    /**
     * Set when `openSession` rates the version the runtime reports at its handshake. The host then
     * skips its own check, which only knows the version from the last status probe.
     */
    readonly checksVersionAtHandshake?: boolean;
    /**
     * Completes once the provider instance behind this adapter is torn down (settings change,
     * disable, removal). Sessions it opened are dead from then on and must not be reused.
     */
    readonly retired?: Effect.Effect<void>;
    /**
     * Completes when a newer configuration of this instance takes new sessions. Sessions this
     * adapter opened finish their running turn, then are released so the next turn uses the new one.
     */
    readonly superseded?: Effect.Effect<void>;
    /** The running process loads helpers from the installation that an update replaces. */
    readonly requiresInstallationWhileRunning?: boolean;
    /** Start importing code in the background without constructing a session or running the CLI. */
    readonly preload?: Effect.Effect<void>;
    /** Captured before opening each runtime. */
    readonly viewedIdlePolicy?: () => ViewedIdlePolicy;
    readonly getCapabilities: () => Effect.Effect<
      OrchestrationV2HarnessCapabilities,
      HarnessAdapterError
    >;
    readonly planSelectionTransition: (
      input: HarnessSelectionTransitionInput,
    ) => Effect.Effect<HarnessSelectionTransitionPlan, HarnessAdapterError>;
    /**
     * True when `steerTurn` on the provider thread's running turn would decline this text, so
     * promoting it can only run it next. Runs inside a command decision, so it must not do I/O.
     * `text` is the expanded prompt `steerTurn` would receive, not the stored message.
     */
    readonly needsOwnTurn?: (input: {
      readonly text: string;
      readonly harnessThreadId: HarnessThreadId;
    }) => Effect.Effect<boolean>;
    /**
     * The steers the harness's own record shows it read. A server that stopped before it stored
     * the acknowledgement would otherwise send them again.
     */
    readonly readSteers?: (input: {
      readonly cwd: string | null;
      readonly harnessThread: OrchestrationV2HarnessThread;
      readonly steers: ReadonlyArray<{
        readonly harnessTurnId: HarnessTurnId;
        readonly messageId: MessageId;
      }>;
    }) => Effect.Effect<ReadonlyArray<MessageId>>;
    readonly openSession: (
      input: HarnessAdapterOpenSessionInput,
    ) => Effect.Effect<HarnessAdapterSessionRuntime, HarnessAdapterError, Scope.Scope>;
  }
>()("@xcode/harness-core/server/HarnessAdapter") {}
