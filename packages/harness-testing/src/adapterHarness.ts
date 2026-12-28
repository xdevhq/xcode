import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2HarnessTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  type RuntimeMode,
  type HarnessInteractionMode,
  ThreadId,
} from "@xcode/contracts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as TestHarnessHost from "./TestHarnessHost.ts";

export class AdapterHarnessWaitError extends Schema.TaggedError<AdapterHarnessWaitError>()(
  "AdapterHarnessWaitError",
  {
    waitingFor: Schema.String,
    reason: Schema.String,
    eventSummary: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `AdapterHarness timed out or stopped while waiting for ${this.waitingFor}: ${this.reason}\nEvents seen:\n${this.eventSummary}`;
  }
}

export class AdapterHarnessInvariantError extends Schema.TaggedError<AdapterHarnessInvariantError>()(
  "AdapterHarnessInvariantError",
  {
    violations: Schema.Array(Schema.String),
    eventSummary: Schema.String,
  },
) {
  override get message(): string {
    return `Adapter canonical contract violations:\n- ${this.violations.join("\n- ")}\nEvents seen:\n${this.eventSummary}`;
  }
}

/**
 * Standard host + harness-core test layer with zero mocks:
 * `IdAllocator`, `McpHarnessSessions`, `TestHarnessHost`, `NodeServices`, `NodeCrypto`.
 */
export const testLayer = (options?: TestHarnessHost.TestHarnessHostOptions) =>
  Layer.mergeAll(IdAllocator.layer, McpHarnessSessions.layer, TestHarnessHost.layer(options)).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

export type TestServices = Layer.Success<ReturnType<typeof testLayer>>;

export type TurnTerminalEvent = Extract<
  HarnessAdapter.HarnessAdapterEvent,
  { readonly type: "turn.terminal" }
>;

const runtimePolicy = (
  overrides: Partial<HarnessAdapter.HarnessAdapterRuntimePolicy> = {},
): HarnessAdapter.HarnessAdapterRuntimePolicy => ({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: process.cwd(),
  ...overrides,
});

export const turnMessage = (
  text: string,
  overrides: Partial<HarnessAdapter.HarnessAdapterTurnMessage> = {},
): HarnessAdapter.HarnessAdapterTurnMessage => ({
  messageId: overrides.messageId ?? MessageId.make("message:adapter-harness:1"),
  text,
  attachments: overrides.attachments ?? [],
  createdBy: overrides.createdBy ?? "user",
  creationSource: overrides.creationSource ?? "web",
  ...(overrides.scheduledTaskId === undefined
    ? {}
    : { scheduledTaskId: overrides.scheduledTaskId }),
  ...(overrides.senderThreadId === undefined ? {} : { senderThreadId: overrides.senderThreadId }),
  ...(overrides.carriedSteerMessageIds === undefined
    ? {}
    : { carriedSteerMessageIds: overrides.carriedSteerMessageIds }),
});

export const appThread = (input: {
  readonly threadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly title?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: HarnessInteractionMode;
  readonly worktreePath?: string | null;
  readonly activeHarnessThreadId?: OrchestrationV2AppThread["activeHarnessThreadId"];
}): OrchestrationV2AppThread => ({
  id: input.threadId,
  createdBy: "user",
  creationSource: "web",
  projectId: input.projectId ?? ProjectId.make("project:adapter-harness"),
  title: input.title ?? "Adapter harness thread",
  harnessInstanceId: input.modelSelection.instanceId,
  modelSelection: input.modelSelection,
  runtimeMode: input.runtimeMode ?? "approval-required",
  interactionMode: input.interactionMode ?? "default",
  branch: null,
  worktreePath: input.worktreePath ?? null,
  activeHarnessThreadId: input.activeHarnessThreadId ?? null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: input.threadId,
  },
  forkedFrom: null,
  createdAt: input.now,
  updatedAt: input.now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

function summarizeAdapterEvents(events: ReadonlyArray<HarnessAdapter.HarnessAdapterEvent>): string {
  if (events.length === 0) return "  (none)";
  return events
    .map((event, index) => {
      switch (event.type) {
        case "turn.terminal":
          return `  [${index}] turn.terminal status=${event.status} turn=${event.harnessTurnId} disp=${event.threadDisposition}${event.failure ? ` failure=${event.failure.class}:${event.failure.message}` : ""}`;
        case "message.updated":
          return `  [${index}] message.updated role=${event.message.role} streaming=${event.message.streaming} text=${JSON.stringify(event.message.text.slice(0, 60))}`;
        case "turn_item.updated":
          return `  [${index}] turn_item.updated type=${event.turnItem.type} status=${event.turnItem.status} id=${event.turnItem.id}`;
        case "runtime_request.updated":
          return `  [${index}] runtime_request.updated kind=${event.runtimeRequest.kind} status=${event.runtimeRequest.status} id=${event.runtimeRequest.id}`;
        case "harness_turn.updated":
          return `  [${index}] harness_turn.updated status=${event.harnessTurn.status} id=${event.harnessTurn.id}`;
        case "harness_session.updated":
          return `  [${index}] harness_session.updated status=${event.harnessSession.status} phase=${event.harnessSession.startupPhase ?? "none"}`;
        case "harness_thread.updated":
          return `  [${index}] harness_thread.updated status=${event.harnessThread.status} native=${event.harnessThread.nativeThreadRef?.nativeId ?? "none"}`;
        case "subagent.updated":
          return `  [${index}] subagent.updated status=${event.subagent.status} id=${event.subagent.id}`;
        case "steer.updated":
          return `  [${index}] steer.updated status=${event.status} message=${event.messageId}`;
        default:
          return `  [${index}] ${event.type}`;
      }
    })
    .join("\n");
}

export interface OpenHarnessOptions {
  readonly threadId?: ThreadId;
  readonly harnessSessionId?: HarnessSessionId;
  readonly model?: string;
  readonly modelSelection?: ModelSelection;
  readonly cwd?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: HarnessInteractionMode;
  readonly runtimePolicy?: Partial<HarnessAdapter.HarnessAdapterRuntimePolicy>;
  readonly initialTurnAllowsPromptSuggestions?: boolean;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly backgroundCompaction?: Effect.Effect<boolean>;
  readonly resumeFromSession?: HarnessAdapter.HarnessAdapterOpenSessionInput["resumeFromSession"];
  readonly initialNativeThreadId?: string;
  readonly requireExistingSession?: boolean;
  readonly initialHarnessItemIdentityVersion?: 2;
}

export interface StartTurnOptions {
  readonly runId?: RunId;
  readonly attemptId?: RunAttemptId;
  readonly rootNodeId?: NodeId;
  readonly messageId?: MessageId;
  readonly runOrdinal?: number;
  readonly harnessTurnOrdinal?: number;
  readonly attachments?: HarnessAdapter.HarnessAdapterTurnMessage["attachments"];
  readonly createdBy?: HarnessAdapter.HarnessAdapterTurnMessage["createdBy"];
  readonly creationSource?: HarnessAdapter.HarnessAdapterTurnMessage["creationSource"];
  readonly scheduledTaskId?: HarnessAdapter.HarnessAdapterTurnMessage["scheduledTaskId"];
  readonly senderThreadId?: HarnessAdapter.HarnessAdapterTurnMessage["senderThreadId"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<HarnessAdapter.HarnessAdapterRuntimePolicy>;
  readonly appContext?: HarnessAdapter.HarnessAdapterTurnInput["appContext"];
  readonly inlineContextLength?: number;
  readonly onPromptOffer?: HarnessAdapter.HarnessAdapterTurnInput["onPromptOffer"];
  readonly bareCommand?: HarnessAdapter.HarnessAdapterTurnInput["bareCommand"];
  readonly nativeThreadHasTurns?: boolean;
  readonly restartContinuationOfRunId?: RunId;
  readonly carriedSteerMessageIds?: ReadonlyArray<MessageId>;
}

export interface TurnHandle {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly messageId: MessageId;
  readonly runOrdinal: number;
  readonly harnessTurnOrdinal: number;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly input: HarnessAdapter.HarnessAdapterTurnInput;
  /** Resolves the adapter's `HarnessTurnId` once emitted on `harness_turn.updated` or `turn.terminal`. */
  readonly harnessTurnId: Effect.Effect<HarnessTurnId | undefined>;
  /** Waits until the adapter emits `harness_turn.updated` for this turn attempt. */
  readonly awaitStarted: () => Effect.Effect<OrchestrationV2HarnessTurn, AdapterHarnessWaitError>;
  readonly awaitTerminal: () => Effect.Effect<TurnTerminalEvent, AdapterHarnessWaitError>;
  readonly interrupt: (options?: {
    readonly harnessTurnId?: HarnessTurnId;
    readonly requestRuntimeRestart?: boolean;
  }) => Effect.Effect<void, HarnessAdapter.HarnessAdapterError | AdapterHarnessWaitError>;
  readonly steer: (
    text: string,
    options?: {
      readonly messageId?: MessageId;
      readonly requeuedIfUnread?: boolean;
      readonly harnessTurnId?: HarnessTurnId;
      readonly modelSelection?: ModelSelection;
      readonly appContext?: HarnessAdapter.HarnessAdapterTurnInput["appContext"];
    },
  ) => Effect.Effect<MessageId, HarnessAdapter.HarnessAdapterError | AdapterHarnessWaitError>;
  readonly awaitRequest: (
    predicate?: (request: OrchestrationV2RuntimeRequest) => boolean,
  ) => Effect.Effect<OrchestrationV2RuntimeRequest, AdapterHarnessWaitError>;
  readonly respond: (
    response: HarnessAdapter.HarnessAdapterRuntimeRequestResponseInput,
  ) => Effect.Effect<void, HarnessAdapter.HarnessAdapterError>;
}

export interface ThreadHandle {
  readonly threadId: ThreadId;
  readonly currentHarnessThread: () => OrchestrationV2HarnessThread;
  readonly appThread: OrchestrationV2AppThread;
  readonly startTurn: (
    text: string,
    options?: StartTurnOptions,
  ) => Effect.Effect<TurnHandle, HarnessAdapter.HarnessAdapterError>;
  /** Starts a turn and waits for its `turn.terminal` event. */
  readonly turn: (
    text: string,
    options?: StartTurnOptions,
  ) => Effect.Effect<
    { readonly turn: TurnHandle; readonly terminal: TurnTerminalEvent },
    HarnessAdapter.HarnessAdapterError | AdapterHarnessWaitError
  >;
  readonly resume: (options?: {
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: Partial<HarnessAdapter.HarnessAdapterRuntimePolicy>;
    readonly importedNativeSession?: boolean;
    readonly restartContinuationRunId?: RunId;
  }) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapter.HarnessAdapterError>;
  readonly rollback: (
    target?: HarnessAdapter.HarnessAdapterRollbackTarget,
    harnessThreadTurns?: ReadonlyArray<OrchestrationV2HarnessTurn>,
  ) => Effect.Effect<
    HarnessAdapter.HarnessAdapterThreadSnapshot,
    HarnessAdapter.HarnessAdapterError
  >;
  readonly fork: (options?: {
    readonly targetThreadId?: ThreadId;
    readonly harnessTurnId?: HarnessTurnId;
    readonly sourceHarnessTurns?: ReadonlyArray<OrchestrationV2HarnessTurn>;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: Partial<HarnessAdapter.HarnessAdapterRuntimePolicy>;
  }) => Effect.Effect<OrchestrationV2HarnessThread, HarnessAdapter.HarnessAdapterError>;
  readonly applyModel: (
    model: string | ModelSelection,
  ) => Effect.Effect<void, HarnessAdapter.HarnessAdapterError>;
  readonly applyTitle: (title: string) => Effect.Effect<void, HarnessAdapter.HarnessAdapterError>;
  readonly compact: (
    text?: string,
    options?: StartTurnOptions,
  ) => Effect.Effect<TurnHandle, HarnessAdapter.HarnessAdapterError>;
  readonly readSnapshot: () => Effect.Effect<
    HarnessAdapter.HarnessAdapterThreadSnapshot,
    HarnessAdapter.HarnessAdapterError
  >;
}

export interface AdapterHarness {
  readonly adapter: HarnessAdapter.HarnessAdapter["Service"];
  readonly session: HarnessAdapter.HarnessAdapterSessionRuntime;
  readonly capabilities: HarnessAdapter.HarnessAdapterSessionRuntime["harnessSession"]["capabilities"];
  readonly defaultThreadId: ThreadId;
  readonly defaultModelSelection: ModelSelection;
  readonly defaultRuntimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy;
  readonly ensureThread: (options?: {
    readonly threadId?: ThreadId;
    readonly title?: string;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: Partial<HarnessAdapter.HarnessAdapterRuntimePolicy>;
    readonly existingHarnessThread?: OrchestrationV2HarnessThread;
    readonly forceNewNativeThread?: boolean;
  }) => Effect.Effect<ThreadHandle, HarnessAdapter.HarnessAdapterError>;
  readonly events: () => ReadonlyArray<HarnessAdapter.HarnessAdapterEvent>;
  readonly eventsOf: <Type extends HarnessAdapter.HarnessAdapterEvent["type"]>(
    type: Type,
  ) => ReadonlyArray<Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }>>;
  readonly assistantText: (turn?: Pick<TurnHandle, "runId" | "threadId">) => string;
  readonly turnItems: (
    turn?: Pick<TurnHandle, "runId" | "threadId">,
  ) => ReadonlyArray<OrchestrationV2TurnItem>;
  readonly requests: () => ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly subagents: () => ReadonlyArray<OrchestrationV2Subagent>;
  readonly terminals: () => ReadonlyArray<TurnTerminalEvent>;
  readonly harnessTurns: () => ReadonlyArray<OrchestrationV2HarnessTurn>;
  readonly awaitEvent: <
    A extends HarnessAdapter.HarnessAdapterEvent = HarnessAdapter.HarnessAdapterEvent,
  >(
    predicate: (event: HarnessAdapter.HarnessAdapterEvent) => event is A,
    label?: string,
  ) => Effect.Effect<A, AdapterHarnessWaitError>;
  readonly awaitEventOf: <Type extends HarnessAdapter.HarnessAdapterEvent["type"]>(
    type: Type,
    predicate?: (
      event: Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }>,
    ) => boolean,
    label?: string,
  ) => Effect.Effect<
    Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }>,
    AdapterHarnessWaitError
  >;
  readonly awaitMatchingEvent: (
    predicate: (event: HarnessAdapter.HarnessAdapterEvent) => boolean,
    label?: string,
  ) => Effect.Effect<HarnessAdapter.HarnessAdapterEvent, AdapterHarnessWaitError>;
  readonly awaitTerminal: (
    turn: Pick<TurnHandle, "runOrdinal" | "harnessThread">,
  ) => Effect.Effect<TurnTerminalEvent, AdapterHarnessWaitError>;
  readonly awaitRequest: (
    predicate?: (request: OrchestrationV2RuntimeRequest) => boolean,
  ) => Effect.Effect<OrchestrationV2RuntimeRequest, AdapterHarnessWaitError>;
  readonly awaitStreamExit: () => Effect.Effect<
    Exit.Exit<void, HarnessAdapter.HarnessAdapterError>
  >;
  readonly assertCanonicalInvariants: (options?: {
    readonly allowUnsettledRequests?: boolean;
  }) => Effect.Effect<void, AdapterHarnessInvariantError>;
  readonly formatEventLog: () => string;
}

interface PendingWaiter {
  readonly label: string;
  readonly predicate: (event: HarnessAdapter.HarnessAdapterEvent) => boolean;
  readonly deferred: Deferred.Deferred<HarnessAdapter.HarnessAdapterEvent, AdapterHarnessWaitError>;
}

/**
 * Opens an adapter session inside the current Scope, attaches a reactive event
 * collector before returning, and exposes ergonomic thread/turn handles plus
 * canonical contract invariant checks.
 */
export const open = Effect.fn("AdapterHarness.open")(function* (
  adapter: HarnessAdapter.HarnessAdapter["Service"],
  options: OpenHarnessOptions = {},
): Effect.fn.Return<AdapterHarness, HarnessAdapter.HarnessAdapterError, Scope.Scope> {
  const now = yield* DateTime.now;
  const defaultThreadId = options.threadId ?? ThreadId.make(`thread:harness:${adapter.driver}`);
  const harnessSessionId =
    options.harnessSessionId ?? HarnessSessionId.make(`session:harness:${adapter.driver}`);
  const defaultModelSelection: ModelSelection = options.modelSelection ?? {
    instanceId: adapter.instanceId ?? HarnessInstanceId.make(adapter.driver),
    model: options.model ?? "test-model",
  };
  const defaultRuntimePolicy = runtimePolicy({
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.runtimeMode === undefined ? {} : { runtimeMode: options.runtimeMode }),
    ...(options.interactionMode === undefined ? {} : { interactionMode: options.interactionMode }),
    ...options.runtimePolicy,
  });

  const session = yield* adapter.openSession({
    threadId: defaultThreadId,
    harnessSessionId,
    modelSelection: defaultModelSelection,
    runtimePolicy: defaultRuntimePolicy,
    initialTurnAllowsPromptSuggestions: options.initialTurnAllowsPromptSuggestions === true,
    ...(options.promptSuggestions === undefined
      ? {}
      : { promptSuggestions: options.promptSuggestions }),
    ...(options.backgroundCompaction === undefined
      ? {}
      : { backgroundCompaction: options.backgroundCompaction }),
    ...(options.resumeFromSession === undefined
      ? {}
      : { resumeFromSession: options.resumeFromSession }),
    ...(options.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: options.initialNativeThreadId }),
    ...(options.requireExistingSession === true ? { requireExistingSession: true } : {}),
    ...(options.initialHarnessItemIdentityVersion === undefined
      ? {}
      : { initialHarnessItemIdentityVersion: options.initialHarnessItemIdentityVersion }),
  });

  const recorded: Array<HarnessAdapter.HarnessAdapterEvent> = [];
  const waiters: Array<PendingWaiter> = [];
  const streamExitDeferred =
    yield* Deferred.make<Exit.Exit<void, HarnessAdapter.HarnessAdapterError>>();
  let streamExit: Exit.Exit<void, HarnessAdapter.HarnessAdapterError> | undefined;

  const notifyWaiters = (event: HarnessAdapter.HarnessAdapterEvent) =>
    Effect.suspend(() => {
      const remaining: Array<PendingWaiter> = [];
      const matched: Array<PendingWaiter> = [];
      for (const waiter of waiters) {
        if (waiter.predicate(event)) {
          matched.push(waiter);
        } else {
          remaining.push(waiter);
        }
      }
      waiters.length = 0;
      waiters.push(...remaining);
      return Effect.forEach(matched, (waiter) => Deferred.succeed(waiter.deferred, event), {
        discard: true,
      });
    });

  const failPendingWaiters = (exit: Exit.Exit<void, HarnessAdapter.HarnessAdapterError>) =>
    Effect.suspend(() => {
      const pending = waiters.splice(0, waiters.length);
      const reason = Exit.isFailure(exit)
        ? `event stream failed with ${Cause.pretty(exit.cause)}`
        : "event stream ended cleanly before a matching event arrived";
      const summary = summarizeAdapterEvents(recorded);
      return Effect.forEach(
        pending,
        (waiter) =>
          Deferred.fail(
            waiter.deferred,
            new AdapterHarnessWaitError({
              waitingFor: waiter.label,
              reason,
              eventSummary: summary,
              ...(Exit.isFailure(exit) ? { cause: Cause.squash(exit.cause) } : {}),
            }),
          ),
        { discard: true },
      );
    });

  const latestHarnessThreadById = new Map<string, OrchestrationV2HarnessThread>();
  const latestTurnItemsById = new Map<string, OrchestrationV2TurnItem>();
  const latestRequestsById = new Map<string, OrchestrationV2RuntimeRequest>();
  const latestSubagentsById = new Map<string, OrchestrationV2Subagent>();
  const latestHarnessTurnsById = new Map<string, OrchestrationV2HarnessTurn>();
  const respondedRequestIds = new Set<string>();
  let derivedSyncedCount = 0;

  const applyDerivedEvent = (event: HarnessAdapter.HarnessAdapterEvent) => {
    switch (event.type) {
      case "harness_thread.updated":
        latestHarnessThreadById.set(event.harnessThread.id, event.harnessThread);
        break;
      case "turn_item.updated":
        latestTurnItemsById.set(event.turnItem.id, event.turnItem);
        break;
      case "runtime_request.updated":
        latestRequestsById.set(event.runtimeRequest.id, event.runtimeRequest);
        break;
      case "subagent.updated":
        latestSubagentsById.set(event.subagent.id, event.subagent);
        break;
      case "harness_turn.updated":
        latestHarnessTurnsById.set(event.harnessTurn.id, event.harnessTurn);
        break;
    }
  };

  const syncDerivedMaps = () => {
    while (derivedSyncedCount < recorded.length) {
      applyDerivedEvent(recorded[derivedSyncedCount]!);
      derivedSyncedCount += 1;
    }
  };

  const collectorFiber = yield* Stream.runForEach(session.events, (event) =>
    Effect.sync(() => {
      recorded.push(event);
      syncDerivedMaps();
      if (event.type === "turn_item.updated") session.onTurnItemDelivered?.(event.turnItem);
    }).pipe(Effect.andThen(notifyWaiters(event))),
  ).pipe(
    Effect.exit,
    Effect.flatMap((exit) =>
      Effect.sync(() => {
        streamExit = exit;
      }).pipe(
        Effect.andThen(Deferred.succeed(streamExitDeferred, exit)),
        Effect.andThen(failPendingWaiters(exit)),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  yield* Effect.addFinalizer(() => Fiber.interrupt(collectorFiber));

  const streamEndedError = (
    exit: Exit.Exit<void, HarnessAdapter.HarnessAdapterError>,
    label: string,
  ): AdapterHarnessWaitError =>
    new AdapterHarnessWaitError({
      waitingFor: label,
      reason: Exit.isFailure(exit)
        ? `event stream already failed with ${Cause.pretty(exit.cause)}`
        : "event stream already ended before a matching event arrived",
      eventSummary: summarizeAdapterEvents(recorded),
      ...(Exit.isFailure(exit) ? { cause: Cause.squash(exit.cause) } : {}),
    });

  const awaitMatchingEvent = (
    predicate: (event: HarnessAdapter.HarnessAdapterEvent) => boolean,
    label = "matching adapter event",
  ): Effect.Effect<HarnessAdapter.HarnessAdapterEvent, AdapterHarnessWaitError> =>
    Effect.suspend(() => {
      const existing = recorded.find(predicate);
      if (existing !== undefined) return Effect.succeed(existing);
      if (streamExit !== undefined) {
        return Effect.fail(streamEndedError(streamExit, label));
      }
      return Deferred.make<HarnessAdapter.HarnessAdapterEvent, AdapterHarnessWaitError>().pipe(
        Effect.flatMap((deferred) => {
          const raced = recorded.find(predicate);
          if (raced !== undefined) return Effect.succeed(raced);
          if (streamExit !== undefined) {
            return Effect.fail(streamEndedError(streamExit, label));
          }
          waiters.push({ label, predicate, deferred });
          return Deferred.await(deferred);
        }),
      );
    });

  const awaitEvent = <
    A extends HarnessAdapter.HarnessAdapterEvent = HarnessAdapter.HarnessAdapterEvent,
  >(
    predicate: (event: HarnessAdapter.HarnessAdapterEvent) => event is A,
    label?: string,
  ): Effect.Effect<A, AdapterHarnessWaitError> =>
    awaitMatchingEvent(predicate, label) as Effect.Effect<A, AdapterHarnessWaitError>;

  const awaitEventOf: AdapterHarness["awaitEventOf"] = <
    Type extends HarnessAdapter.HarnessAdapterEvent["type"],
  >(
    type: Type,
    predicate?: (
      event: Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }>,
    ) => boolean,
    label?: string,
  ) =>
    awaitEvent(
      (event): event is Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }> =>
        event.type === type &&
        (predicate === undefined ||
          predicate(event as Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }>)),
      label ?? type,
    );

  const awaitTerminal = (
    turn: Pick<TurnHandle, "runOrdinal" | "harnessThread">,
  ): Effect.Effect<TurnTerminalEvent, AdapterHarnessWaitError> =>
    awaitEvent(
      (event): event is TurnTerminalEvent =>
        event.type === "turn.terminal" &&
        event.harnessThreadId === turn.harnessThread.id &&
        event.runOrdinal === turn.runOrdinal,
      `turn.terminal (thread=${turn.harnessThread.id}, runOrdinal=${turn.runOrdinal})`,
    );

  const awaitRequest = (
    predicate: (
      request: OrchestrationV2RuntimeRequest,
      eventThreadId: ThreadId | undefined,
    ) => boolean = () => true,
  ): Effect.Effect<OrchestrationV2RuntimeRequest, AdapterHarnessWaitError> =>
    awaitEvent(
      (
        event,
      ): event is Extract<
        HarnessAdapter.HarnessAdapterEvent,
        { readonly type: "runtime_request.updated" }
      > =>
        event.type === "runtime_request.updated" &&
        event.runtimeRequest.status === "pending" &&
        predicate(event.runtimeRequest, event.threadId),
      "pending runtime_request.updated",
    ).pipe(Effect.map((event) => event.runtimeRequest));

  const eventsOf = <Type extends HarnessAdapter.HarnessAdapterEvent["type"]>(
    type: Type,
  ): ReadonlyArray<Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }>> =>
    recorded.filter(
      (event): event is Extract<HarnessAdapter.HarnessAdapterEvent, { readonly type: Type }> =>
        event.type === type,
    );

  const assistantText = (turn?: Pick<TurnHandle, "runId" | "threadId">): string => {
    const latestMessages = new Map<string, string>();
    for (const event of recorded) {
      if (event.type !== "message.updated" || event.message.role !== "assistant") continue;
      if (turn !== undefined) {
        if (event.message.threadId !== turn.threadId) continue;
        if (event.message.runId !== null && event.message.runId !== turn.runId) continue;
      }
      latestMessages.set(event.message.id, event.message.text);
    }
    if (latestMessages.size > 0) return [...latestMessages.values()].join("\n");
    syncDerivedMaps();
    const itemTexts: Array<string> = [];
    for (const item of latestTurnItemsById.values()) {
      if (item.type !== "assistant_message") continue;
      if (turn !== undefined && item.runId !== turn.runId) continue;
      itemTexts.push(item.text);
    }
    return itemTexts.join("\n");
  };

  let nextThreadIndex = 0;

  const ensureThread: AdapterHarness["ensureThread"] = Effect.fn("AdapterHarness.ensureThread")(
    function* (threadOptions = {}) {
      const index = ++nextThreadIndex;
      const threadId =
        threadOptions.threadId ??
        (index === 1 ? defaultThreadId : ThreadId.make(`${defaultThreadId}:${index}`));
      const modelSelection = threadOptions.modelSelection ?? defaultModelSelection;
      const policy = runtimePolicy({
        ...defaultRuntimePolicy,
        ...threadOptions.runtimePolicy,
      });
      const initialHarnessThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
        harnessSessionId,
        ...(threadOptions.title === undefined ? {} : { title: threadOptions.title }),
        ...(threadOptions.existingHarnessThread === undefined
          ? {}
          : { existingHarnessThread: threadOptions.existingHarnessThread }),
        ...(threadOptions.forceNewNativeThread === undefined
          ? {}
          : { forceNewNativeThread: threadOptions.forceNewNativeThread }),
      });

      let currentHarnessThread = initialHarnessThread;
      let appliedHarnessThreadEventIndex = recorded.length - 1;
      const setAuthoritativeHarnessThread = (next: OrchestrationV2HarnessThread) => {
        currentHarnessThread = next;
        appliedHarnessThreadEventIndex = recorded.length - 1;
      };
      const refreshHarnessThread = () => {
        syncDerivedMaps();
        for (let i = appliedHarnessThreadEventIndex + 1; i < recorded.length; i += 1) {
          const event = recorded[i]!;
          if (
            event.type === "harness_thread.updated" &&
            event.harnessThread.id === currentHarnessThread.id
          ) {
            currentHarnessThread = event.harnessThread;
          }
        }
        appliedHarnessThreadEventIndex = recorded.length - 1;
        return currentHarnessThread;
      };

      const thread = appThread({
        threadId,
        modelSelection,
        now,
        ...(threadOptions.title === undefined ? {} : { title: threadOptions.title }),
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        worktreePath: policy.cwd,
        activeHarnessThreadId: initialHarnessThread.id,
      });

      let ordinalCounter = 0;
      let steerCounter = 0;

      const buildTurnInput = (
        text: string,
        turnOptions: StartTurnOptions = {},
      ): {
        readonly input: HarnessAdapter.HarnessAdapterTurnInput;
        readonly runOrdinal: number;
        readonly harnessTurnOrdinal: number;
      } => {
        const latest = refreshHarnessThread();
        const ordinal = turnOptions.runOrdinal ?? ++ordinalCounter;
        if (ordinal > ordinalCounter) {
          ordinalCounter = ordinal;
        }
        const harnessTurnOrdinal = turnOptions.harnessTurnOrdinal ?? ordinal;
        const runId = turnOptions.runId ?? RunId.make(`run:${threadId}:${ordinal}`);
        const attemptId =
          turnOptions.attemptId ?? RunAttemptId.make(`attempt:${threadId}:${ordinal}`);
        const rootNodeId = turnOptions.rootNodeId ?? NodeId.make(`node:${threadId}:${ordinal}`);
        const messageId = turnOptions.messageId ?? MessageId.make(`message:${threadId}:${ordinal}`);
        const turnModel = turnOptions.modelSelection ?? modelSelection;
        const turnPolicy = runtimePolicy({ ...policy, ...turnOptions.runtimePolicy });
        const input: HarnessAdapter.HarnessAdapterTurnInput = {
          appThread: thread,
          threadId,
          runId,
          runOrdinal: ordinal,
          harnessTurnOrdinal,
          attemptId,
          rootNodeId,
          harnessThread: latest,
          message: turnMessage(text, {
            messageId,
            ...(turnOptions.attachments === undefined
              ? {}
              : { attachments: turnOptions.attachments }),
            ...(turnOptions.createdBy === undefined ? {} : { createdBy: turnOptions.createdBy }),
            ...(turnOptions.creationSource === undefined
              ? {}
              : { creationSource: turnOptions.creationSource }),
            ...(turnOptions.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: turnOptions.scheduledTaskId }),
            ...(turnOptions.senderThreadId === undefined
              ? {}
              : { senderThreadId: turnOptions.senderThreadId }),
            ...(turnOptions.carriedSteerMessageIds === undefined
              ? {}
              : { carriedSteerMessageIds: turnOptions.carriedSteerMessageIds }),
          }),
          modelSelection: turnModel,
          runtimePolicy: turnPolicy,
          ...(turnOptions.appContext === undefined ? {} : { appContext: turnOptions.appContext }),
          ...(turnOptions.inlineContextLength === undefined
            ? {}
            : { inlineContextLength: turnOptions.inlineContextLength }),
          ...(turnOptions.onPromptOffer === undefined
            ? {}
            : { onPromptOffer: turnOptions.onPromptOffer }),
          ...(turnOptions.bareCommand === undefined
            ? {}
            : { bareCommand: turnOptions.bareCommand }),
          ...(turnOptions.nativeThreadHasTurns === undefined
            ? {}
            : { nativeThreadHasTurns: turnOptions.nativeThreadHasTurns }),
          ...(turnOptions.restartContinuationOfRunId === undefined
            ? {}
            : { restartContinuationOfRunId: turnOptions.restartContinuationOfRunId }),
        };
        return { input, runOrdinal: ordinal, harnessTurnOrdinal };
      };

      const makeTurnHandle = (
        input: HarnessAdapter.HarnessAdapterTurnInput,
        runOrdinal: number,
        harnessTurnOrdinal: number,
      ): TurnHandle => {
        const findTurnIdSync = (): HarnessTurnId | undefined => {
          for (let index = recorded.length - 1; index >= 0; index -= 1) {
            const event = recorded[index]!;
            if (
              event.type === "harness_turn.updated" &&
              event.harnessTurn.harnessThreadId === input.harnessThread.id &&
              event.harnessTurn.runAttemptId === input.attemptId
            ) {
              return event.harnessTurn.id;
            }
            if (
              event.type === "turn.terminal" &&
              event.harnessThreadId === input.harnessThread.id &&
              event.runOrdinal === runOrdinal
            ) {
              return event.harnessTurnId;
            }
          }
          return undefined;
        };
        const resolveTurnId = Effect.sync(findTurnIdSync);

        const awaitStarted = (): Effect.Effect<
          OrchestrationV2HarnessTurn,
          AdapterHarnessWaitError
        > =>
          awaitEvent(
            (
              event,
            ): event is Extract<
              HarnessAdapter.HarnessAdapterEvent,
              { readonly type: "harness_turn.updated" }
            > =>
              event.type === "harness_turn.updated" &&
              event.harnessTurn.harnessThreadId === input.harnessThread.id &&
              event.harnessTurn.runAttemptId === input.attemptId,
            `harness_turn.updated (thread=${input.harnessThread.id}, attempt=${input.attemptId})`,
          ).pipe(Effect.map((event) => event.harnessTurn));

        const resolveOrAwaitTurnId = (
          explicit: HarnessTurnId | undefined,
        ): Effect.Effect<HarnessTurnId, AdapterHarnessWaitError> => {
          if (explicit !== undefined) return Effect.succeed(explicit);
          return resolveTurnId.pipe(
            Effect.filterOrElse(
              (discovered): discovered is HarnessTurnId => discovered !== undefined,
              () => awaitStarted().pipe(Effect.map((turn) => turn.id)),
            ),
          );
        };

        return {
          threadId,
          runId: input.runId,
          attemptId: input.attemptId,
          rootNodeId: input.rootNodeId,
          messageId: input.message.messageId,
          runOrdinal,
          harnessTurnOrdinal,
          harnessThread: input.harnessThread,
          input,
          harnessTurnId: resolveTurnId,
          awaitStarted,
          awaitTerminal: () => awaitTerminal({ runOrdinal, harnessThread: input.harnessThread }),
          interrupt: (interruptOptions = {}) =>
            resolveOrAwaitTurnId(interruptOptions.harnessTurnId).pipe(
              Effect.flatMap((harnessTurnId) =>
                session.interruptTurn({
                  harnessThread: refreshHarnessThread(),
                  harnessTurnId,
                  ...(interruptOptions.requestRuntimeRestart === undefined
                    ? {}
                    : { requestRuntimeRestart: interruptOptions.requestRuntimeRestart }),
                }),
              ),
            ),
          steer: (steerText, steerOptions = {}) =>
            resolveOrAwaitTurnId(steerOptions.harnessTurnId).pipe(
              Effect.flatMap((harnessTurnId) => {
                const messageId =
                  steerOptions.messageId ??
                  MessageId.make(`message:${threadId}:steer:${++steerCounter}`);
                return session
                  .steerTurn({
                    threadId,
                    runId: input.runId,
                    harnessThread: refreshHarnessThread(),
                    harnessTurnId,
                    message: turnMessage(steerText, { messageId }),
                    ...(steerOptions.requeuedIfUnread === undefined
                      ? {}
                      : { requeuedIfUnread: steerOptions.requeuedIfUnread }),
                    ...(steerOptions.modelSelection === undefined
                      ? {}
                      : { modelSelection: steerOptions.modelSelection }),
                    ...(steerOptions.appContext === undefined
                      ? {}
                      : { appContext: steerOptions.appContext }),
                  })
                  .pipe(Effect.as(messageId));
              }),
            ),
          awaitRequest: (predicate) =>
            awaitRequest((request, eventThreadId) => {
              if (eventThreadId !== undefined && eventThreadId !== threadId) return false;
              const knownTurnId = findTurnIdSync();
              const belongsToTurn =
                request.nodeId === input.rootNodeId ||
                (knownTurnId !== undefined && request.harnessTurnId === knownTurnId);
              if (!belongsToTurn) return false;
              syncDerivedMaps();
              const latest = latestRequestsById.get(request.id);
              if ((latest?.status ?? request.status) !== "pending") return false;
              return predicate === undefined || predicate(request);
            }),
          respond: (response) =>
            session.respondToRuntimeRequest(response).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  respondedRequestIds.add(response.requestId);
                }),
              ),
            ),
        };
      };

      const startTurn: ThreadHandle["startTurn"] = Effect.fn("AdapterHarness.startTurn")(function* (
        text,
        turnOptions = {},
      ) {
        const built = buildTurnInput(text, turnOptions);
        yield* session.startTurn(built.input);
        return makeTurnHandle(built.input, built.runOrdinal, built.harnessTurnOrdinal);
      });

      const handle: ThreadHandle = {
        threadId,
        currentHarnessThread: refreshHarnessThread,
        appThread: thread,
        startTurn,
        turn: (text, turnOptions) =>
          startTurn(text, turnOptions).pipe(
            Effect.flatMap((turn) =>
              turn.awaitTerminal().pipe(Effect.map((terminal) => ({ turn, terminal }))),
            ),
          ),
        resume: (resumeOptions = {}) =>
          session
            .resumeThread({
              harnessThread: refreshHarnessThread(),
              threadId,
              modelSelection: resumeOptions.modelSelection ?? modelSelection,
              runtimePolicy: runtimePolicy({ ...policy, ...resumeOptions.runtimePolicy }),
              ...(resumeOptions.importedNativeSession === undefined
                ? {}
                : { importedNativeSession: resumeOptions.importedNativeSession }),
              ...(resumeOptions.restartContinuationRunId === undefined
                ? {}
                : { restartContinuationRunId: resumeOptions.restartContinuationRunId }),
            })
            .pipe(
              Effect.tap((resumed) =>
                Effect.sync(() => {
                  setAuthoritativeHarnessThread(resumed);
                }),
              ),
            ),
        rollback: (target, harnessThreadTurns) => {
          syncDerivedMaps();
          const latest = refreshHarnessThread();
          const turns =
            harnessThreadTurns ??
            [...latestHarnessTurnsById.values()].filter(
              (candidate) => candidate.harnessThreadId === latest.id,
            );
          return session
            .rollbackThread({
              harnessThread: latest,
              target: target ?? {
                type: "thread_start",
                checkpointId: CheckpointId.make(`checkpoint:${threadId}:0`),
                appRunOrdinal: 0,
              },
              harnessThreadTurns: turns,
            })
            .pipe(
              Effect.tap((snapshot) =>
                Effect.sync(() => {
                  setAuthoritativeHarnessThread(snapshot.harnessThread);
                }),
              ),
            );
        },
        fork: (forkOptions = {}) => {
          syncDerivedMaps();
          const latest = refreshHarnessThread();
          const turns =
            forkOptions.sourceHarnessTurns ??
            [...latestHarnessTurnsById.values()].filter(
              (candidate) => candidate.harnessThreadId === latest.id,
            );
          return session.forkThread({
            sourceHarnessThread: latest,
            sourceHarnessTurns: turns,
            targetThreadId:
              forkOptions.targetThreadId ?? ThreadId.make(`${threadId}:fork:${index}`),
            ...(forkOptions.harnessTurnId === undefined
              ? {}
              : { harnessTurnId: forkOptions.harnessTurnId }),
            ...(forkOptions.modelSelection === undefined
              ? {}
              : { modelSelection: forkOptions.modelSelection }),
            ...(forkOptions.runtimePolicy === undefined
              ? {}
              : { runtimePolicy: runtimePolicy({ ...policy, ...forkOptions.runtimePolicy }) }),
          });
        },
        applyModel: (model) => {
          const nextSelection: ModelSelection =
            typeof model === "string" ? { instanceId: modelSelection.instanceId, model } : model;
          if (session.applyModelSelection === undefined) {
            return Effect.fail(
              new HarnessAdapter.HarnessAdapterProtocolError({
                driver: adapter.driver,
                detail: `${adapter.driver} session does not implement applyModelSelection`,
              }),
            );
          }
          return session.applyModelSelection({
            harnessThread: refreshHarnessThread(),
            modelSelection: nextSelection,
          });
        },
        applyTitle: (title) => {
          if (session.applyThreadTitle === undefined) {
            return Effect.fail(
              new HarnessAdapter.HarnessAdapterProtocolError({
                driver: adapter.driver,
                detail: `${adapter.driver} session does not implement applyThreadTitle`,
              }),
            );
          }
          return session.applyThreadTitle({
            harnessThread: refreshHarnessThread(),
            title,
          });
        },
        compact: Effect.fn("AdapterHarness.compact")(function* (
          text = "/compact",
          compactOptions = {},
        ) {
          if (session.compactThread === undefined) {
            return yield* new HarnessAdapter.HarnessAdapterProtocolError({
              driver: adapter.driver,
              detail: `${adapter.driver} session does not implement compactThread`,
            });
          }
          const built = buildTurnInput(text, compactOptions);
          yield* session.compactThread(built.input);
          return makeTurnHandle(built.input, built.runOrdinal, built.harnessTurnOrdinal);
        }),
        readSnapshot: () => session.readThreadSnapshot({ harnessThread: refreshHarnessThread() }),
      };

      return handle;
    },
  );

  const assertCanonicalInvariants: AdapterHarness["assertCanonicalInvariants"] = (
    invariantOptions = {},
  ) =>
    Effect.suspend(() => {
      syncDerivedMaps();
      const violations: Array<string> = [];
      const seenTerminals = new Set<string>();
      const terminalsByHarnessTurnId = new Map<string, TurnTerminalEvent>();
      for (const [index, event] of recorded.entries()) {
        if (event.driver !== adapter.driver) {
          violations.push(
            `event[${index}] (${event.type}) has driver="${event.driver}", expected "${adapter.driver}"`,
          );
        }
        if (event.type === "turn.terminal") {
          const key = `${event.harnessThreadId}:${event.harnessTurnId}`;
          if (seenTerminals.has(key)) {
            violations.push(`duplicate turn.terminal emitted for ${key}`);
          }
          seenTerminals.add(key);
          terminalsByHarnessTurnId.set(event.harnessTurnId, event);
          if (event.status === "failed" && event.failure === null) {
            violations.push(`turn.terminal for ${key} has status="failed" with null failure`);
          }
          if (event.status !== "failed" && event.failure !== null) {
            violations.push(`turn.terminal for ${key} has non-failed status with non-null failure`);
          }
        }
      }
      if (!invariantOptions.allowUnsettledRequests && seenTerminals.size > 0) {
        const harnessTurnIdByNodeId = new Map<string, HarnessTurnId>();
        for (const turn of latestHarnessTurnsById.values()) {
          harnessTurnIdByNodeId.set(turn.nodeId, turn.id);
        }
        for (const request of latestRequestsById.values()) {
          if (request.status !== "pending" || respondedRequestIds.has(request.id)) {
            continue;
          }
          const owningTurnId =
            request.harnessTurnId ?? harnessTurnIdByNodeId.get(request.nodeId) ?? null;
          if (owningTurnId !== null) {
            const owningTerminal = terminalsByHarnessTurnId.get(owningTurnId);
            if (owningTerminal === undefined) {
              continue;
            }
            if ((owningTerminal.retainedRuntimeRequestIds ?? []).includes(request.id)) {
              continue;
            }
          } else {
            const retainedByAnyTerminal = [...terminalsByHarnessTurnId.values()].some((terminal) =>
              (terminal.retainedRuntimeRequestIds ?? []).includes(request.id),
            );
            if (retainedByAnyTerminal) {
              continue;
            }
          }
          violations.push(
            `runtime request ${request.id} (${request.kind}) remained pending and unanswered after turn.terminal without being in retainedRuntimeRequestIds`,
          );
        }
      }
      if (violations.length > 0) {
        return Effect.fail(
          new AdapterHarnessInvariantError({
            violations,
            eventSummary: summarizeAdapterEvents(recorded),
          }),
        );
      }
      return Effect.void;
    });

  return {
    adapter,
    session,
    capabilities: session.harnessSession.capabilities,
    defaultThreadId,
    defaultModelSelection,
    defaultRuntimePolicy,
    ensureThread,
    events: () => recorded.slice(),
    eventsOf,
    assistantText,
    turnItems: (turn) => {
      syncDerivedMaps();
      const items = [...latestTurnItemsById.values()];
      return turn === undefined
        ? items
        : items.filter((item) => item.runId === turn.runId && item.threadId === turn.threadId);
    },
    requests: () => {
      syncDerivedMaps();
      return [...latestRequestsById.values()];
    },
    subagents: () => {
      syncDerivedMaps();
      return [...latestSubagentsById.values()];
    },
    terminals: () => eventsOf("turn.terminal"),
    harnessTurns: () => {
      syncDerivedMaps();
      return [...latestHarnessTurnsById.values()];
    },
    awaitEvent,
    awaitEventOf,
    awaitMatchingEvent,
    awaitTerminal,
    awaitRequest,
    awaitStreamExit: () => Deferred.await(streamExitDeferred),
    assertCanonicalInvariants,
    formatEventLog: () => summarizeAdapterEvents(recorded),
  };
});
