import { modelSelectionsEqual } from "@xcode/shared/model";
import {
  CommandId,
  type OrchestrationV2Run,
  OrchestrationV2DomainEvent,
  OrchestrationV2HarnessThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  OrchestrationV2StoredEvent,
  HarnessThreadId,
  type HarnessSessionId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  NodeId,
  type ProjectId,
  HarnessUserInputAnswers,
  ThreadId,
  ThreadTokenUsageSnapshot,
  HarnessTurnId,
  OrchestrationV2HarnessGoal,
  OrchestrationV2HarnessSession,
  OrchestrationV2HarnessThreadNativeMetadata,
} from "@xcode/contracts";
import * as HarnessCommitBatch from "./HarnessCommitBatch.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as NodeSqliteClient from "@xcode/shared/nodeSqliteClient";
import type * as Statement from "effect/sql/Statement";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { validateHistoryArchiveCommit } from "./ThreadHistoryArchiveCommitGuard.ts";
import { replayAndBufferProjectedLiveEvents } from "./LiveStreamBudget.ts";
import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import { projectStoredEventForWire } from "./WireProjection.ts";
import { makeRunOutcomeRecorder, type RunOutcome } from "./RunMetrics.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as NodeUtil from "node:util";
import * as Struct from "effect/Struct";

const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ThreadId)));

export class EventSinkWriteError extends Schema.TaggedError<EventSinkWriteError>()(
  "EventSinkWriteError",
  {
    eventCount: Schema.Number,
    commandId: Schema.optional(CommandId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to write ${this.eventCount} orchestration V2 event(s).`;
  }
}

export class EventSinkStreamError extends Schema.TaggedError<EventSinkStreamError>()(
  "EventSinkStreamError",
  {
    threadId: Schema.optional(ThreadId),
    afterSequence: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to stream orchestration V2 events."
      : `Failed to stream orchestration V2 events for thread ${this.threadId}.`;
  }
}

export const EventSinkV2Error = Schema.Union([EventSinkWriteError, EventSinkStreamError]);
export type EventSinkV2Error = typeof EventSinkV2Error.Type;

interface HarnessEventOrigin {
  readonly threadId: ThreadId;
  readonly harnessSessionId: HarnessSessionId;
  readonly runId?: RunId;
}

export interface ExactRunStopTarget {
  readonly runId: RunId;
  readonly runAttemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly harnessThreadId: HarnessThreadId;
  readonly harnessSessionId: HarnessSessionId;
}

interface HarnessBatchPublication {
  readonly publish: Array<Effect.Effect<void>>;
  readonly projection: ProjectionStore.HarnessBatchProjection;
  eventCount: number;
}
const CurrentHarnessBatch = Context.Reference<HarnessBatchPublication | undefined>(
  "xcode/orchestration-v2/EventSink/CurrentHarnessBatch",
  { defaultValue: () => undefined },
);
// Projecting `harness-thread.updated` also rewrites its app thread's row.
const projectedThreadIds = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  events.flatMap((event) =>
    event.type === "harness-thread.updated" && event.payload.appThreadId !== null
      ? [event.threadId, event.payload.appThreadId]
      : [event.threadId],
  );

type EffectCancellation = Omit<
  Parameters<EffectOutbox.EffectOutboxV2Shape["cancelUnsettled"]>[0],
  "threadId"
>;

export interface EventSinkV2Shape {
  /** Items that are not provider snapshots, such as a consumer's own control items, never batch. */
  readonly consumeHarnessEvents: <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    canBatch: Effect.Effect<boolean, never, R2> | ((event: A) => Effect.Effect<boolean, never, R2>),
    priority?: HarnessCommitBatch.StreamPriority,
  ) => Effect.Effect<
    void,
    E | E2 | HarnessCommitBatch.CommitBatchError | Schema.SchemaError,
    R | R2
  >;

  /** Normalize and persist an ordered group against one transaction; publish after its commit. */
  readonly withHarnessBatch: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | EventSinkV2Error, R>;

  readonly write: (input: {
    readonly advanceHarnessSessionRuntime?: HarnessSessionId;
    readonly expectedHarnessSessionRuntime?: {
      readonly harnessSessionId: HarnessSessionId;
      readonly runtimeId: string;
    };
    readonly skipUnchangedNode?: boolean;
    /** Every event was just decoded with the domain schema, so the store may skip encoding it again. */
    readonly decoded?: boolean;
    /** Return no events if another thread owns this native session at commit time. */
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2HarnessThread,
      "driver" | "harnessInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    /** Return no events unless this holds at commit time. */
    readonly onlyIf?: Effect.Effect<boolean>;
    readonly guardPendingRequestCancellations?: boolean;
    readonly harnessEventOrigin?: HarnessEventOrigin;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly moveTurnItemToEnd?: OrchestrationV2TurnItem["id"];
    /** Superseded harness-session.updated sequences deleted in the same transaction after insert. */
    readonly replaceHarnessSessionSequences?: ReadonlyArray<number>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeWithEffects: (input: {
    readonly advanceHarnessSessionRuntime?: HarnessSessionId;
    readonly expectedHarnessSessionRuntime?: {
      readonly harnessSessionId: HarnessSessionId;
      readonly runtimeId: string;
    };
    readonly instructionReceipt?: {
      readonly runtimeId?: string;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly runAttemptId: RunAttemptId;
      readonly harnessThreadId: HarnessThreadId;
      readonly harnessSessionId: HarnessSessionId;
      readonly snapshotJson: string;
      readonly appliedAt: string;
    };
    /**
     * Rebuilds each run.updated from the stored row with only its delegatedCompletion replaced.
     * The batch must not also change that run's lifecycle.
     */
    readonly updateDelegatedCompletionOnly?: boolean;
    /** Each harness-thread.updated keeps the stored row's contextUsage. */
    readonly keepStoredContextUsage?: boolean;
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2HarnessThread,
      "driver" | "harnessInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    readonly onlyIf?: Effect.Effect<boolean>;
    readonly guardPendingRequestCancellations?: boolean;
    readonly harnessEventOrigin?: HarnessEventOrigin;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeIfRunCurrent: (input: {
    readonly guardPendingRequestCancellations?: boolean;
    readonly harnessEventOrigin?: HarnessEventOrigin;
    readonly commandId?: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedStatus: OrchestrationV2Run["status"];
    /** Also refuse while this run interrupt request is stored without its result. */
    readonly unlessInterruptRequested?: {
      readonly requestId: OrchestrationV2TurnItem["id"];
      readonly resultId: OrchestrationV2TurnItem["id"];
    };
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: EffectCancellation;
    /**
     * The roster the harness loaded this thread with, for a write in "starting". What the load
     * added or dropped is applied to the stored roster; without it the stored roster stays.
     */
    readonly loadedFromBackgroundTasks?: OrchestrationV2HarnessThread["pendingBackgroundTasks"];
    /** Like writeWithEffects' keepStoredContextUsage. */
    readonly keepStoredContextUsage?: boolean;
    /** Leaves out each harness-turn.updated whose stored turn has already ended. */
    readonly keepEndedHarnessTurns?: boolean;
    /** Let pending completions settle, then refuse unless each turn is still cancelled or interrupted. */
    readonly whileHarnessTurnsStopped?: ReadonlyArray<HarnessTurnId>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /**
   * Commits only if the expected attempt and ordinal still own the harness thread, protecting newer attempts.
   * Until a newer run that claimed the thread has a harness turn, only the older run hears about
   * background work, so its roster still commits, onto the newer run's row.
   */
  readonly writeIfHarnessThreadOwner: (input: {
    readonly guardPendingRequestCancellations?: boolean;
    readonly harnessEventOrigin?: HarnessEventOrigin;
    readonly commandId?: CommandId;
    readonly harnessThreadId: HarnessThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedLastRunOrdinal: number;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Compare the full row with missing defaults filled in. Some writers do not advance updatedAt. */
  readonly writeIfHarnessThreadUnchanged: (input: {
    readonly expected: OrchestrationV2HarnessThread;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored turn item still equals expected. */
  readonly writeIfTurnItemUnchanged: (input: {
    readonly expected: OrchestrationV2TurnItem;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored subagent still equals expected. */
  readonly writeIfSubagentUnchanged: (input: {
    readonly expected: OrchestrationV2Subagent;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  readonly commitCommand: (input: {
    readonly retainedOwner?: RunAdmission.RetainedOwnerConstraint | null;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly ownerDeadline?: RunAdmission.OwnerDeadlineControl;
    readonly exactRunStop?: ExactRunStopTarget;
    readonly acceptedAt: DateTime.Utc;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: EffectCancellation;
    /** Like writeWithEffects' updateDelegatedCompletionOnly, for this run's run.updated only. */
    readonly updateDelegatedCompletionOnlyRunId?: RunId;
  }) => Effect.Effect<
    {
      readonly receipt: CommandReceiptStore.CommandReceiptV2;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly committed: boolean;
      readonly cancelledEffectCount: number;
    },
    EventSinkV2Error
  >;
  readonly commitRejectedCommand: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.CommandReceiptV2, EventSinkV2Error>;
  readonly assertProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
  }) => Effect.Effect<void, EventSinkV2Error>;
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
    /** Runs before a new command commits, outside the transaction; a failure commits nothing. */
    readonly beforeCommit?: Effect.Effect<void, unknown>;
  }) => Effect.Effect<
    { readonly receipt: CommandReceiptStore.ProjectCommandReceiptV2; readonly committed: boolean },
    EventSinkV2Error
  >;
  readonly commitRejectedProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.ProjectCommandReceiptV2, EventSinkV2Error>;
  readonly stream: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    /** Ends at this sequence instead of following live events. */
    readonly throughSequence?: number;
    /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
    readonly bounded?: boolean;
    /** Skips streaming progress that background reactors never read. */
    readonly reactor?: ReactorEventStream;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventSinkV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
}

/**
 * `withTurnItems` drops message and node streaming updates; `lifecycle` also drops
 * turn-item updates. Both keep every other event in commit order.
 */
export type ReactorEventStream = "withTurnItems" | "lifecycle";

const reactorEventStreamIncludes = (
  reactor: ReactorEventStream,
  stored: OrchestrationV2StoredEvent,
) =>
  stored.event.type !== "message.updated" &&
  stored.event.type !== "node.updated" &&
  (reactor === "withTurnItems" || stored.event.type !== "turn-item.updated");

// Reuses the batch when nothing is skipped, the common case outside streaming.
const reactorBatch = (
  reactor: ReactorEventStream,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) =>
  events.every((stored) => reactorEventStreamIncludes(reactor, stored))
    ? events
    : events.filter((stored) => reactorEventStreamIncludes(reactor, stored));

export class EventSinkV2 extends Context.Service<EventSinkV2, EventSinkV2Shape>()(
  "xcode/orchestration-v2/EventSink/EventSinkV2",
) {}

// Cancellation notifications are deferred until the surrounding SQL transaction commits.
class CommitCancellations extends Context.Reference<Array<string> | undefined>(
  "xcode/orchestration-v2/EventSink/CommitCancellations",
  { defaultValue: () => undefined },
) {}

class AdmissionDenied extends Schema.TaggedError<AdmissionDenied>()("AdmissionDenied", {
  reason: Schema.String,
}) {}

// Decode only the defaults. Decoding a stored row can discard unknown fields
// or turn a newer task kind into "background_task".
const harnessThreadDefaults = Schema.decodeSync(
  OrchestrationV2HarnessThread.mapFields(
    Struct.pick(["pendingBackgroundTasks", "contextUsage", "nativeMetadata", "goal"]),
  ),
)({});

const harnessThreadWithDefaults = (json: string) => ({
  ...harnessThreadDefaults,
  ...(JSON.parse(json) as Record<string, unknown>),
});

const matchesHarnessThreadWithDefaults = (stored: string, expected: string) => {
  try {
    return NodeUtil.isDeepStrictEqual(
      harnessThreadWithDefaults(stored),
      harnessThreadWithDefaults(expected),
    );
  } catch {
    return false;
  }
};

const layerBase: Layer.Layer<
  EventSinkV2,
  never,
  | RunAdmission.RunAdmission
  | CommandReceiptStore.CommandReceiptStoreV2
  | EffectOutbox.EffectOutboxV2
  | EventStore.EventStoreV2
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | SqlClient.SqlClient
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | ThreadViewers.ThreadViewers
> = Layer.effect(
  EventSinkV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAdmission = yield* RunAdmission.RunAdmission;
    const threadViewers = yield* ThreadViewers.ThreadViewers;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    const liveReactorEvents: Record<
      ReactorEventStream,
      PubSub.PubSub<OrchestrationV2StoredEvent>
    > = {
      withTurnItems: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
      lifecycle: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
    };
    // Channels per thread, counted rather than set: a released channel can close after its replacement opens.
    const threadChannelCounts = new Map<ThreadId, number>();
    const liveEventsByThread = yield* RcMap.make({
      lookup: (threadId: ThreadId) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            threadChannelCounts.set(threadId, (threadChannelCounts.get(threadId) ?? 0) + 1);
          }).pipe(Effect.andThen(PubSub.unbounded<OrchestrationV2StoredEvent>())),
          (pubsub) =>
            Effect.sync(() => {
              const count = (threadChannelCounts.get(threadId) ?? 1) - 1;
              if (count > 0) threadChannelCounts.set(threadId, count);
              else threadChannelCounts.delete(threadId);
            }).pipe(Effect.andThen(PubSub.shutdown(pubsub))),
        ),
    });
    const liveEventsByType = new Map<
      OrchestrationV2DomainEvent["type"],
      PubSub.PubSub<OrchestrationV2StoredEvent>
    >();
    const publishLiveEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
        if (events.length === 0) return;
        yield* PubSub.publishAll(liveEvents, events);
        const withTurnItems = reactorBatch("withTurnItems", events);
        if (withTurnItems.length > 0) {
          yield* PubSub.publishAll(liveReactorEvents.withTurnItems, withTurnItems);
          const lifecycle = reactorBatch("lifecycle", withTurnItems);
          if (lifecycle.length > 0)
            yield* PubSub.publishAll(liveReactorEvents.lifecycle, lifecycle);
        }
        for (const [type, pubsub] of liveEventsByType) {
          const matched = events.filter((stored) => stored.event.type === type);
          if (matched.length > 0) yield* PubSub.publishAll(pubsub, matched);
        }
        if (!events.some((stored) => threadChannelCounts.has(stored.event.threadId))) return;
        // Only subscribers create a channel. Borrow it for this publication if it exists.
        yield* Effect.scoped(
          Effect.gen(function* () {
            for (const [threadId, batch] of Map.groupBy(
              events,
              (stored) => stored.event.threadId,
            )) {
              if (!threadChannelCounts.has(threadId)) continue;
              const channel = yield* RcMap.getOption(liveEventsByThread, threadId);
              if (Option.isSome(channel)) yield* PubSub.publishAll(channel.value, batch);
            }
          }),
        );
      });
    const runOutcomes = makeRunOutcomeRecorder((threadId) =>
      // One payload row; unlike the shell, it still resolves a deleted child thread.
      projectionStore
        .getThread(threadId)
        .pipe(Effect.map((thread) => thread.lineage.relationshipToParent === "subagent")),
    );
    // Recorded before publication, so an interrupted publish cannot lose a committed outcome.
    const publishStoredEvents = (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: ReadonlyArray<RunOutcome>,
    ) =>
      runOutcomes
        .record(outcomes)
        .pipe(
          Effect.andThen(eventStore.publishCommitted(events)),
          Effect.andThen(publishLiveEvents(events)),
          Effect.andThen(
            events.some((stored) => stored.event.type === "harness-turn.updated")
              ? effectOutbox.notifyAvailable()
              : Effect.void,
          ),
        );

    // Serialize commit and publish; reordered publication makes clients drop earlier sequences.
    const publishLane = yield* Semaphore.make(1);
    const publishInOrder = <A, E, R>(
      commit: (
        takeLane: Effect.Effect<void>,
        restore: typeof Effect.interruptible,
      ) => Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        const cancellations: Array<string> = [];
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        return commit(takeLane, restore).pipe(
          Effect.provideService(CommitCancellations, cancellations),
          Effect.tap(() => effectOutbox.signalCancellations(cancellations)),
          Effect.tap(publish),
          Effect.ensuring(Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void))),
        );
      });

    const commitThenPublishNow = <A, E, R>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      publishInOrder(
        (takeLane, restore) =>
          sql.withTransaction(Effect.tap(restore(transaction), () => takeLane)),
        publish,
      );

    // A user can answer after terminal normalization reads the pending request.
    // Recheck inside the write transaction so stale cleanup cannot erase answers.
    const guardRequestCancellations =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
        const staleRequests = new Set<RuntimeRequestId>();
        const staleNodes = new Set<NodeId>();
        for (const event of events) {
          if (event.type !== "runtime-request.updated" || event.payload.status !== "cancelled")
            continue;
          const current = yield* projectionStore.getRuntimeRequest(
            event.threadId,
            event.payload.id,
          );
          if (
            current?.status !== "pending" ||
            current.kind !== event.payload.kind ||
            current.harnessTurnId !== event.payload.harnessTurnId ||
            current.responseCapability.type === "message"
          ) {
            staleRequests.add(event.payload.id);
            staleNodes.add(event.payload.nodeId);
          }
        }
        return events.filter((event) => {
          switch (event.type) {
            case "runtime-request.updated":
              return event.payload.status !== "cancelled" || !staleRequests.has(event.payload.id);
            case "node.updated":
              return event.payload.status !== "cancelled" || !staleNodes.has(event.payload.id);
            case "turn-item.updated":
              return (
                (event.payload.type !== "user_input_request" &&
                  event.payload.type !== "approval_request") ||
                event.payload.status !== "cancelled" ||
                !staleRequests.has(event.payload.requestId)
              );
            default:
              return true;
          }
        });
      });

    const matchesHarnessSessionRuntimes = Effect.fn("EventSink.matchesHarnessSessionRuntimes")(
      function* (events: ReadonlyArray<OrchestrationV2DomainEvent>, advance?: HarnessSessionId) {
        for (const event of events) {
          if (
            (event.type !== "harness-session.attached" &&
              event.type !== "harness-session.updated") ||
            event.payload.instructionRuntimeId === undefined
          )
            continue;
          if (event.type === "harness-session.attached" && event.payload.id === advance) continue;
          const rows = yield* sql<{
            runtime_id: string | null;
          }>`SELECT json_extract(payload_json,'$.instructionRuntimeId') AS runtime_id FROM orchestration_v2_projection_harness_sessions WHERE harness_session_id=${event.payload.id}`;
          if (rows[0]?.runtime_id !== event.payload.instructionRuntimeId) return false;
        }
        return true;
      },
    );

    const captureNotificationProjects = Effect.fn("EventSink.captureNotificationProjects")(
      function* (
        events: ReadonlyArray<OrchestrationV2DomainEvent>,
        createdThreads: ReadonlySet<ThreadId>,
      ) {
        const notifications = new Set(
          events.filter((event) => {
            switch (event.type) {
              case "message.updated":
                return event.payload.notification !== undefined && !event.payload.streaming;
              case "turn-item.updated":
                return event.payload.type === "notification";
              case "runtime-request.updated":
                return (
                  event.payload.status === "pending" &&
                  event.payload.kind !== "dynamic_tool_call" &&
                  event.payload.kind !== "auth_refresh"
                );
              case "run.updated":
                return (
                  event.payload.startedAt !== null &&
                  event.payload.completedAt !== null &&
                  event.payload.delegatedTaskId === undefined &&
                  (event.payload.status === "completed" ||
                    event.payload.status === "interrupted" ||
                    event.payload.status === "failed" ||
                    event.payload.status === "cancelled")
                );
              default:
                return false;
            }
          }),
        );
        if (notifications.size === 0) return events;
        const existingThreads = Array.from(
          new Set([...notifications].map(({ threadId }) => threadId)),
        ).filter((threadId) => !createdThreads.has(threadId));
        const rows =
          existingThreads.length === 0
            ? []
            : yield* sql<{ readonly thread_id: ThreadId; readonly project_id: ProjectId }>`
              SELECT thread_id, project_id FROM orchestration_v2_projection_threads
              WHERE thread_id IN (SELECT value FROM json_each(${encodeThreadIds(existingThreads)}))
            `;
        const projectByThread = new Map(rows.map((row) => [row.thread_id, row.project_id]));
        return events.map((event) => {
          // Project adoption can be part of the same batch as a notification.
          if (event.type === "thread.created" || event.type === "thread.metadata-updated") {
            projectByThread.set(event.threadId, event.payload.projectId);
          }
          if (!notifications.has(event)) return event;
          const projectId = projectByThread.get(event.threadId);
          return projectId === undefined ? event : { ...event, projectId };
        });
      },
    );

    // Live adapters report a resolved question from their own pending copy, which
    // never carries the user's answer. Keep the answer the orchestrator recorded.
    const decodeStoredAnswers = Schema.decodeUnknownEffect(
      Schema.fromJsonString(HarnessUserInputAnswers),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepRecordedAnswer = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (
        event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.answers === undefined
      ) {
        const rows = yield* sql<{ readonly answers: string | null }>`
          SELECT json_extract(payload_json, '$.answers') AS answers
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${event.threadId} AND runtime_request_id = ${event.payload.id}
        `;
        const stored = rows[0]?.answers;
        if (stored != null) {
          const answers = yield* decodeStoredAnswers(stored);
          return { ...event, payload: { ...event.payload, answers } };
        }
      }
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request" &&
        event.payload.questionAnswer === undefined
      ) {
        const current = yield* projectionStore.getTurnItem({
          threadId: event.payload.threadId,
          itemId: event.payload.id,
        });
        if (
          current?.type === "user_input_request" &&
          current.questionAnswer?.requestId === event.payload.requestId
        ) {
          return {
            ...event,
            payload: { ...event.payload, questionAnswer: current.questionAnswer },
          };
        }
      }
      return event;
    });

    // Some agents report usage after their turn settles. The adapter publishes that report
    // session-scoped, so it is stored while the run's own older snapshots of the thread are
    // still queued. A run's snapshot never replaces usage stored from a newer report.
    const decodeStoredContextUsage = Schema.decodeUnknownEffect(
      Schema.fromJsonString(ThreadTokenUsageSnapshot),
    );
    const decodeStoredDeliveredInstructions = Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        OrchestrationV2HarnessThreadNativeMetadata.fields.deliveredInstructions,
      ),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepNewerContextUsage = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      keepStored: boolean,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "harness-thread.updated" || (!keepStored && event.runId == null)) {
        return event;
      }
      const rows = yield* sql<{
        readonly context_usage: string | null;
        readonly delivered_instructions: string | null;
        readonly updated_at: string | null;
      }>`
        SELECT
          json_extract(payload_json, '$.contextUsage') AS context_usage,
          json_extract(payload_json, '$.nativeMetadata.deliveredInstructions')
            AS delivered_instructions,
          json_extract(payload_json, '$.updatedAt') AS updated_at
        FROM orchestration_v2_projection_harness_threads
        WHERE harness_thread_id = ${event.payload.id}
        LIMIT 1
      `;
      const stored = rows[0];
      if (stored === undefined) return event;
      const storedUpdatedAt =
        stored.updated_at === null ? null : DateTime.makeUnsafe(stored.updated_at);
      const olderSnapshot =
        storedUpdatedAt !== null &&
        DateTime.isGreaterThan(storedUpdatedAt, event.payload.updatedAt);
      if (!keepStored && !olderSnapshot) return event;
      const contextUsage =
        stored.context_usage === null
          ? null
          : yield* decodeStoredContextUsage(stored.context_usage);
      const { deliveredInstructions: snapshotInstructions, ...nativeMetadata } =
        event.payload.nativeMetadata ?? {};
      // A compaction reported after the turn settled drops this record; an older one must not return.
      const deliveredInstructions =
        stored.delivered_instructions === null
          ? undefined
          : yield* decodeStoredDeliveredInstructions(stored.delivered_instructions);
      return {
        ...event,
        payload: {
          ...event.payload,
          contextUsage,
          ...(snapshotInstructions === undefined && deliveredInstructions === undefined
            ? {}
            : {
                nativeMetadata: {
                  ...nativeMetadata,
                  ...(deliveredInstructions === undefined ? {} : { deliveredInstructions }),
                },
              }),
          // Keep the stored report's time, or the next older snapshot would look newer.
          ...(olderSnapshot && storedUpdatedAt !== null ? { updatedAt: storedUpdatedAt } : {}),
        },
      };
    });

    const readStoredHarnessThread = Effect.fnUntraced(function* (id: HarnessThreadId) {
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_harness_threads
        WHERE harness_thread_id = ${id}
        LIMIT 1
      `;
      return rows[0] === undefined
        ? undefined
        : yield* ProjectionStore.decodeHarnessThreadPayload(rows[0].payload_json);
    });

    const decodeStoredHarnessSession = Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2HarnessSession)),
    );
    const decodeStoredGoal = Schema.decodeUnknownEffect(
      Schema.fromJsonString(OrchestrationV2HarnessGoal),
    );
    // Stop settles from a snapshot it read before the agent's goal change was stored. Only the
    // agent knows whether its goal survives Stop, so the stored goal wins.
    const keepStoredGoal = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "harness-thread.updated" || event.payload.goal == null) return event;
      const rows = yield* sql<{ readonly goal: string | null }>`
        SELECT json_extract(payload_json, '$.goal') AS goal
        FROM orchestration_v2_projection_harness_threads
        WHERE harness_thread_id = ${event.payload.id}
        LIMIT 1
      `;
      const stored = rows[0];
      if (stored === undefined) return event;
      const goal = stored.goal === null ? null : yield* decodeStoredGoal(stored.goal);
      return { ...event, payload: { ...event.payload, goal } };
    });

    // Before a run's turn starts, an older run can still store the roster, so the snapshot that
    // the starting run read earlier must not put ended work back.
    const keepStoredBackgroundTasks = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      loadedFrom: OrchestrationV2HarnessThread["pendingBackgroundTasks"],
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "harness-thread.updated") return event;
      const loaded = event.payload.pendingBackgroundTasks ?? [];
      const stored = yield* readStoredHarnessThread(event.payload.id);
      if (stored === undefined) return event;
      const storedTasks = stored.pendingBackgroundTasks ?? [];
      if (loaded.length === 0 && storedTasks.length === 0) return event;
      const idsOf = (tasks: typeof loaded) => new Set(tasks.map((task) => task.taskId));
      const before = idsOf(loadedFrom ?? loaded);
      const loadedIds = idsOf(loaded);
      const storedIds = idsOf(storedTasks);
      return {
        ...event,
        payload: {
          ...event.payload,
          pendingBackgroundTasks: [
            ...storedTasks.filter((task) => !before.has(task.taskId) || loadedIds.has(task.taskId)),
            ...loaded.filter((task) => !before.has(task.taskId) && !storedIds.has(task.taskId)),
          ],
        },
      };
    });

    const isStoredHarnessTurnEnded = Effect.fnUntraced(function* (id: HarnessTurnId) {
      const rows = yield* sql<{ readonly status: string }>`
        SELECT status
        FROM orchestration_v2_projection_harness_turns
        WHERE harness_turn_id = ${id}
          AND status NOT IN ('pending', 'running')
        LIMIT 1
      `;
      return rows.length > 0;
    });

    const normalizeEvents = (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      moveTurnItemToEnd?: OrchestrationV2TurnItem["id"],
      keepStoredContextUsage = false,
    ) => {
      const createdThreads = new Set(
        events.flatMap((event) => (event.type === "thread.created" ? [event.threadId] : [])),
      );
      const runOrdinals = new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );
      return Effect.forEach(
        events,
        (input) =>
          Effect.gen(function* (): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
            const event = yield* keepNewerContextUsage(
              yield* keepRecordedAnswer(input),
              keepStoredContextUsage,
            );
            if (event.type === "turn-item.updated") {
              const payload = yield* turnItemPositions.normalize(
                event.payload,
                event.payload.runId === null ? undefined : runOrdinals.get(event.payload.runId),
                event.payload.id === moveTurnItemToEnd,
              );
              return { ...event, payload };
            }
            if (createdThreads.has(event.threadId)) return event;
            if (event.type === "run.updated") {
              const { runs } = yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
                runIds: [event.payload.id],
              });
              const current = runs[0];
              if (
                current !== undefined &&
                current.activeAttemptId !== event.payload.activeAttemptId
              ) {
                const { effectiveInstructions: _previousInstructions, ...payload } = event.payload;
                return { ...event, payload };
              }
              return current?.effectiveInstructions !== undefined &&
                event.payload.effectiveInstructions === undefined
                ? {
                    ...event,
                    payload: {
                      ...event.payload,
                      effectiveInstructions: current.effectiveInstructions,
                    },
                  }
                : event;
            }
            if (event.type === "harness-session.updated") {
              // By id: a thread still joining a shared session isn't bound to it yet, and its update
              // must not drop what the other threads rely on.
              const rows = yield* sql<{
                readonly payload_json: string;
              }>`SELECT payload_json FROM orchestration_v2_projection_harness_sessions WHERE harness_session_id=${event.payload.id}`;
              if (rows[0] === undefined) return event;
              const current = yield* decodeStoredHarnessSession(rows[0].payload_json);
              return {
                ...event,
                payload: {
                  ...event.payload,
                  ...(event.payload.effectiveInstructions === undefined &&
                  current.effectiveInstructions !== undefined
                    ? { effectiveInstructions: current.effectiveInstructions }
                    : {}),
                  ...(event.payload.instructionRuntimeId !== undefined ||
                  current.instructionRuntimeId === undefined
                    ? {}
                    : { instructionRuntimeId: current.instructionRuntimeId }),
                },
              };
            }
            return event;
          }),
        { concurrency: 1 },
      ).pipe(
        Effect.flatMap((normalized) => captureNotificationProjects(normalized, createdThreads)),
      );
    };

    const applyStoredEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (
        storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
        origin?: HarnessEventOrigin,
      ) {
        yield* projectionStore.applyStoredEvents(storedEvents);
        // Native acceptance can arrive after V2 cancelled a start. Keep recording
        // the old turn, and stop that exact native destination without touching a successor.
        for (const { event } of storedEvents) {
          if (
            event.type !== "harness-turn.updated" ||
            origin === undefined ||
            event.threadId !== origin.threadId ||
            event.payload.runAttemptId === null
          )
            continue;
          const { attempts } = yield* projectionStore.getThreadRecords(event.threadId, [
            "attempts",
          ]);
          const attempt = attempts.find((candidate) => candidate.id === event.payload.runAttemptId);
          if (
            attempt === undefined ||
            attempt.harnessThreadId !== event.payload.harnessThreadId ||
            attempt.rootNodeId !== event.payload.nodeId ||
            (origin.runId !== undefined && origin.runId !== attempt.runId) ||
            (event.runId !== undefined && event.runId !== attempt.runId)
          )
            continue;
          const now = DateTime.formatIso(yield* DateTime.now);
          const terminal = ["completed", "interrupted", "failed", "cancelled"].includes(
            event.payload.status,
          );
          if (
            terminal &&
            (event.payload.completedAt === null || event.payload.nativeTurnRef?.nativeId == null)
          )
            continue;
          const observed = yield* runAdmission.observeNativeTurn({
            threadId: event.threadId,
            runId: attempt.runId,
            runAttemptId: attempt.id,
            now,
            terminal,
          });
          if (observed.cancelControlIds.length > 0) {
            const cancelled = yield* effectOutbox.cancelByIds({
              effectIds: observed.cancelControlIds,
              reason: "Owned native turn settled.",
            });
            (yield* CommitCancellations)?.push(...cancelled);
          }
          if (observed.stop && !terminal) {
            const commandId = CommandId.make(
              `command:owner-native-stop:${attempt.id}:${event.payload.id}`,
            );
            yield* effectOutbox.enqueue([
              {
                id: `effect:${commandId}`,
                commandId,
                threadId: event.threadId,
                request: {
                  type: "harness-turn.interrupt",
                  harnessSessionId: origin.harnessSessionId,
                  harnessThreadId: event.payload.harnessThreadId,
                  harnessTurnId: event.payload.id,
                },
              },
            ]);
          }
        }
        for (const { event } of storedEvents) {
          if (
            event.type !== "run.updated" ||
            !["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
              event.payload.status,
            )
          )
            continue;
          const controlIds = yield* runAdmission.settle({
            threadId: event.threadId,
            runId: event.payload.id,
            now: DateTime.formatIso(yield* DateTime.now),
          });
          if (controlIds.length > 0) {
            const cancelled = yield* effectOutbox.cancelByIds({
              effectIds: controlIds,
              reason: "Owned run settled.",
            });
            (yield* CommitCancellations)?.push(...cancelled);
          }
        }
        // Read lineage here, on the connection this transaction holds; see makeRunOutcomeRecorder.
        return yield* runOutcomes.prepare(storedEvents);
      });

    // The enclosing write or commit span already traces this per-event projection merge.
    const updateDelegatedCompletionOnly = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      includesRun: (runId: RunId) => boolean,
    ) {
      return yield* Effect.forEach(events, (event) =>
        Effect.gen(function* () {
          if (event.type !== "run.updated" || !includesRun(event.payload.id)) return event;
          const { runs } = yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
            runIds: [event.payload.id],
          });
          const current = runs[0];
          return current === undefined
            ? event
            : {
                ...event,
                payload: { ...current, delegatedCompletion: event.payload.delegatedCompletion },
              };
        }),
      );
    });

    interface ProgressWrite {
      readonly event: OrchestrationV2DomainEvent;
      readonly prefix: ReadonlyArray<Statement.Statement<unknown>>;
      readonly insert: Statement.Statement<{
        readonly sequence: number;
        readonly ordinal?: number;
      }>;
      readonly projections: ReadonlyArray<Statement.Statement<unknown>>;
      readonly payloadLength: number;
    }
    type ProgressResult = OrchestrationV2StoredEvent | undefined | SqlError.SqlError;
    interface ProgressGroup {
      readonly writes: ProgressWrite[];
      length: number;
      readonly done: Deferred.Deferred<ReadonlyArray<ProgressResult>, SqlError.SqlError>;
    }
    let waiting: ProgressGroup | undefined;
    const commitProgress = (group: ProgressGroup) =>
      publishInOrder(
        (takeLane) =>
          NodeSqliteClient.withAtomicBatches(sql, (batch) =>
            Effect.gen(function* () {
              if (waiting === group) waiting = undefined;
              const highWater = yield* ProjectionStore.finishProgress(sql);
              const execute = (writes: ProgressWrite[]) => {
                const statements: Statement.Statement<unknown>[] = [];
                const rows: number[] = [];
                for (const write of writes) {
                  statements.push(...write.prefix);
                  rows.push(statements.length);
                  statements.push(write.insert);
                  statements.push(...write.projections);
                }
                statements.push(highWater);
                return batch(statements).pipe(
                  Effect.map((results) =>
                    writes.map(({ event }, i) => {
                      const row = results[rows[i]!]![0] as
                        | { sequence: number; ordinal?: number }
                        | undefined;
                      if (!row) return undefined;
                      const normalized =
                        event.type === "turn-item.updated" && row.ordinal !== undefined
                          ? { ...event, payload: { ...event.payload, ordinal: row.ordinal } }
                          : event;
                      return { sequence: row.sequence, commandId: null, event: normalized };
                    }),
                  ),
                );
              };
              yield* takeLane;
              // Only a definite constraint rollback is safe to retry. Keep the writer
              // until every member settles so a newer snapshot cannot overtake it.
              return yield* execute(group.writes).pipe(
                Effect.catchIf(
                  (error) =>
                    group.writes.length > 1 &&
                    (error.reason._tag === "UniqueViolation" ||
                      error.reason._tag === "ConstraintError"),
                  () =>
                    Effect.forEach(group.writes, (write) =>
                      execute([write]).pipe(
                        Effect.match({
                          onFailure: (error) => error,
                          onSuccess: (events) => events[0],
                        }),
                      ),
                    ),
                ),
              );
            }),
          ),
        (events: ReadonlyArray<ProgressResult>) => {
          const committed = events.filter((event) => event !== undefined && "sequence" in event);
          return committed.length > 0 ? publishStoredEvents(committed, []) : Effect.void;
        },
      );

    // Only join writes already waiting for SQLite. A large group wakes every
    // producer in the same event loop turn, delaying interactive commands.
    const writeProgress = Effect.fnUntraced(function* (write: ProgressWrite) {
      let group = waiting;
      if (!group || group.writes.length >= 16 || group.length + write.payloadLength > 256 * 1024) {
        group = { writes: [], length: 0, done: Deferred.makeUnsafe() };
        waiting = group;
      }
      const index = group.writes.push(write) - 1;
      group.length += write.payloadLength;
      if (index === 0) {
        const exit = yield* Effect.exit(commitProgress(group));
        if (waiting === group) waiting = undefined;
        Deferred.doneUnsafe(group.done, exit);
      }
      const result = (yield* Deferred.await(group.done))[index];
      if (SqlError.isSqlError(result)) return yield* result;
      return result === undefined ? [] : [result];
    }, Effect.uninterruptible);

    const writeEffect = Effect.fn("orchestrationV2.EventSink.write")(function* (
      input: Parameters<EventSinkV2Shape["writeWithEffects"]>[0] &
        Pick<
          Parameters<EventSinkV2Shape["write"]>[0],
          "moveTurnItemToEnd" | "skipUnchangedNode" | "decoded" | "replaceHarnessSessionSequences"
        >,
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.thread_id": input.events[0]?.threadId ?? null,
      });

      const batch = yield* CurrentHarnessBatch;
      if (batch !== undefined) batch.eventCount += input.events.length;
      const event = input.events[0];
      const prepareInsert = eventStore.prepareProgressInsert;
      if (
        batch === undefined &&
        event !== undefined &&
        input.events.length === 1 &&
        input.effects.length === 0 &&
        input.onlyIf === undefined &&
        input.replaceHarnessSessionSequences === undefined &&
        input.commandId === undefined &&
        input.unlessNativeThreadOwned === undefined &&
        input.expectedHarnessSessionRuntime === undefined &&
        input.instructionReceipt === undefined &&
        prepareInsert &&
        projectionStore.prepareProgress &&
        Option.isNone(yield* Effect.serviceOption(sql.transactionService))
      ) {
        const position =
          event.type === "turn-item.updated" &&
          (event.payload.type === "dynamic_tool" || event.payload.type === "command_execution") &&
          input.moveTurnItemToEnd === undefined
            ? TurnItemPositionStore.preparePosition(sql, {
                threadId: event.payload.threadId,
                turnItemId: event.payload.id,
                runId: event.payload.runId,
                keepExisting: event.payload.status === "pending",
              })
            : undefined;
        // A complete snapshot has no dependent reads, answer merge or outbox work.
        if (
          position ||
          event.type === "node.updated" ||
          // A finished notification still needs its project.
          (event.type === "message.updated" &&
            (event.payload.notification === undefined || event.payload.streaming)) ||
          event.type === "plan.updated" ||
          // Run admission observes every turn a provider session reports.
          (event.type === "harness-turn.updated" &&
            event.payload.tokenUsage !== undefined &&
            input.harnessEventOrigin === undefined)
        ) {
          const insert = yield* prepareInsert(
            event,
            position?.ordinal,
            input.skipUnchangedNode,
            input.decoded,
          );
          const projections = yield* projectionStore.prepareProgress(
            event,
            insert.payloadJson,
            position?.ordinal,
          );
          return yield* coordinator.barrier(
            writeProgress({
              event,
              prefix: position?.writes ?? [],
              insert: insert.statement,
              payloadLength: insert.payloadJson.length,
              projections,
            }),
            [event.threadId],
          );
        }
      }
      const { committed } = yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          if (
            input.skipUnchangedNode &&
            event?.type === "node.updated" &&
            input.events.length === 1 &&
            (yield* projectionStore.isNodeStored(event.payload))
          )
            return { committed: [], outcomes: [] };
          if (input.onlyIf !== undefined && !(yield* input.onlyIf)) {
            return { committed: [], outcomes: [] };
          }
          const expectedRuntime = input.expectedHarnessSessionRuntime;
          if (expectedRuntime !== undefined) {
            const sessions = yield* sql<{
              runtime_id: string | null;
            }>`SELECT json_extract(payload_json,'$.instructionRuntimeId') AS runtime_id FROM orchestration_v2_projection_harness_sessions WHERE harness_session_id=${expectedRuntime.harnessSessionId}`;
            if (sessions[0]?.runtime_id !== expectedRuntime.runtimeId)
              return { committed: [], outcomes: [] };
          }
          // Check ownership in the same transaction that claims the native session.
          const imported = input.unlessNativeThreadOwned;
          if (imported?.nativeThreadRef != null) {
            const owners = yield* sql`
              SELECT 1
              FROM orchestration_v2_projection_harness_threads
              WHERE driver = ${imported.driver}
                AND harness_instance_id = ${imported.harnessInstanceId}
                AND thread_id IS NOT ${imported.appThreadId}
                AND (
                  CASE
                    WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
                  END
                ) = ${imported.nativeThreadRef.nativeId}
              LIMIT 1
            `;
            if (owners.length > 0) return { committed: [], outcomes: [] };
          }
          // Checkpoint capture can finish after a cohort writer reads its parent run.
          // Merge in this transaction so the event log and projection keep that completion.
          const events = input.updateDelegatedCompletionOnly
            ? yield* updateDelegatedCompletionOnly(input.events, () => true)
            : input.events;
          let instructionEvents = events;
          if (input.instructionReceipt !== undefined) {
            const receipt = input.instructionReceipt;
            const rows = yield* sql<{
              requested_snapshot_json: string;
              applied_snapshot_json: string | null;
            }>`
              SELECT requested_snapshot_json,applied_snapshot_json FROM xcode_workflow_v2_instruction_deliveries
              WHERE run_attempt_id=${receipt.runAttemptId} AND thread_id=${receipt.threadId}
              AND run_id=${receipt.runId} AND harness_thread_id=${receipt.harnessThreadId}
              AND harness_session_id=${receipt.harnessSessionId}`;
            const retained = rows[0];
            if (
              retained === undefined ||
              retained.requested_snapshot_json !== receipt.snapshotJson ||
              retained.applied_snapshot_json !== null
            )
              return { committed: [], outcomes: [] };
            yield* sql`UPDATE xcode_workflow_v2_instruction_deliveries SET applied_snapshot_json=${receipt.snapshotJson},state='applied',applied_at=${receipt.appliedAt}
              WHERE run_attempt_id=${receipt.runAttemptId}`;
            const records = yield* projectionStore.getThreadRecords(receipt.threadId, [
              "runs",
              "harnessSessions",
              "harnessThreads",
            ]);
            const currentRun = records.runs.find((run) => run.id === receipt.runId);
            const currentSession = records.harnessSessions.find(
              (session) => session.id === receipt.harnessSessionId,
            );
            const currentThread = records.harnessThreads.find(
              (thread) => thread.id === receipt.harnessThreadId,
            );
            const latest = yield* sql<{
              run_attempt_id: string;
            }>`SELECT run_attempt_id FROM xcode_workflow_v2_instruction_deliveries WHERE harness_session_id=${receipt.harnessSessionId} ORDER BY rowid DESC LIMIT 1`;
            instructionEvents = events.flatMap(
              (event): ReadonlyArray<OrchestrationV2DomainEvent> => {
                if (event.type === "run.updated") {
                  return currentRun?.activeAttemptId === receipt.runAttemptId
                    ? [
                        {
                          ...event,
                          payload: {
                            ...currentRun,
                            effectiveInstructions: event.payload.effectiveInstructions,
                          },
                        },
                      ]
                    : [];
                }
                if (event.type === "harness-session.updated") {
                  return currentSession !== undefined &&
                    currentSession.instructionRuntimeId === receipt.runtimeId &&
                    currentThread?.harnessSessionId === receipt.harnessSessionId &&
                    latest[0]?.run_attempt_id === receipt.runAttemptId
                    ? [
                        {
                          ...event,
                          payload: {
                            ...currentSession,
                            effectiveInstructions: event.payload.effectiveInstructions,
                          },
                        },
                      ]
                    : [];
                }
                return [];
              },
            );
          }
          if (
            !(yield* matchesHarnessSessionRuntimes(
              instructionEvents,
              input.advanceHarnessSessionRuntime,
            ))
          )
            return { committed: [], outcomes: [] };
          const normalized = yield* normalizeEvents(
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(instructionEvents)
              : instructionEvents,
            input.moveTurnItemToEnd,
            input.keepStoredContextUsage,
          );
          const committed = yield* eventStore.append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          if (committed.length > 0 && input.replaceHarnessSessionSequences?.length) {
            const minSeq = Math.min(...committed.map((stored) => stored.sequence));
            const threads = [...new Set(committed.map((stored) => stored.event.threadId))];
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence IN ${sql.in(input.replaceHarnessSessionSequences)}
                AND sequence < ${minSeq}
                AND aggregate_kind = 'thread'
                AND stream_id IN ${sql.in(threads)}
                AND event_type = 'harness-session.updated'
            `;
          }
          const outcomes = yield* applyStoredEvents(committed, input.harnessEventOrigin);
          yield* effectOutbox.enqueue(input.effects);
          return { committed, outcomes };
        }).pipe(Effect.withTracerEnabled(false)),
        ({ committed, outcomes }) =>
          Effect.gen(function* () {
            if (input.effects.length > 0) {
              yield* effectOutbox.notifyAvailable(
                EffectOutbox.lanesForEffects(input.effects),
                input.effects.length,
              );
            }
            yield* publishStoredEvents(committed, outcomes);
          }),
      );
      return committed;
    });

    const cancelUnsettledEffects = (threadId: ThreadId, cancellation?: EffectCancellation) =>
      cancellation === undefined
        ? Effect.succeed([])
        : effectOutbox.cancelUnsettled({ threadId, ...cancellation });

    const writeIfRunCurrentEffect = Effect.fn("orchestrationV2.EventSink.writeIfRunCurrent")(
      function* (input: Parameters<EventSinkV2Shape["writeIfRunCurrent"]>[0]) {
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.command_id": input.commandId ?? null,
          "orchestration_v2.event_count": input.events.length,
          "orchestration_v2.run_id": input.runId,
          "orchestration_v2.thread_id": input.threadId,
        });

        const write = commitThenPublish(
          [input.threadId, ...projectedThreadIds(input.events)],
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly status: string;
              readonly active_attempt_id: string | null;
            }>`
            SELECT
              status,
              json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${input.runId}
              AND thread_id = ${input.threadId}
            LIMIT 1
          `;
            const current = rows[0];
            if (
              !(yield* matchesHarnessSessionRuntimes(input.events)) ||
              current === undefined ||
              current.status !== input.expectedStatus ||
              current.active_attempt_id !== input.activeAttemptId
            ) {
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            }
            if (input.unlessInterruptRequested !== undefined) {
              const { requestId, resultId } = input.unlessInterruptRequested;
              const pending = yield* sql<{ readonly pending: number }>`
                SELECT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${requestId}
                ) AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${resultId}
                ) AS pending
              `;
              if (pending[0]?.pending === 1) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              }
            }

            if (input.whileHarnessTurnsStopped !== undefined) {
              const reported = yield* sql`
                SELECT 1
                FROM orchestration_v2_projection_harness_turns
                WHERE harness_turn_id IN ${sql.in(input.whileHarnessTurnsStopped)}
                  AND status NOT IN ('cancelled', 'interrupted')
                LIMIT 1
              `;
              const reports =
                reported.length > 0
                  ? []
                  : coordinator.pendingTurnReports(input.whileHarnessTurnsStopped);
              if (reported.length > 0 || reports.length > 0) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                  reports,
                };
              }
            }

            const requested =
              input.keepEndedHarnessTurns === true
                ? yield* Effect.filter(input.events, (event) =>
                    event.type === "harness-turn.updated"
                      ? Effect.map(isStoredHarnessTurnEnded(event.payload.id), (ended) => !ended)
                      : Effect.succeed(true),
                  )
                : input.events;
            const events =
              input.expectedStatus === "starting"
                ? yield* Effect.forEach(requested, (event) =>
                    keepStoredBackgroundTasks(event, input.loadedFromBackgroundTasks),
                  )
                : requested;
            const normalized = yield* normalizeEvents(
              input.guardPendingRequestCancellations === true
                ? yield* guardRequestCancellations(events)
                : events,
              undefined,
              input.keepStoredContextUsage,
            );
            const storedEvents = yield* eventStore.append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events: normalized,
            });
            const outcomes = yield* applyStoredEvents(storedEvents, input.harnessEventOrigin);
            const cancelledEffectIds = yield* cancelUnsettledEffects(
              input.threadId,
              input.cancelUnsettledEffects,
            );
            yield* effectOutbox.enqueue(input.effects ?? []);
            return { committed: true as const, storedEvents, outcomes, cancelledEffectIds };
          }),
          (result) =>
            Effect.gen(function* () {
              if (!result.committed) return;
              if (result.cancelledEffectIds.length > 0) {
                yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
              }
              if (input.effects !== undefined && input.effects.length > 0) {
                yield* effectOutbox.notifyAvailable(
                  EffectOutbox.lanesForEffects(input.effects),
                  input.effects.length,
                );
              }
              yield* publishStoredEvents(result.storedEvents, result.outcomes);
            }),
        );
        // A completion needs this same writer. Outside the transaction wait for just one
        // report, since a second subscriber may still be processing a copy of the same event.
        let result = yield* write;
        while (result.reports?.length) {
          yield* Effect.raceAll(result.reports);
          result = yield* write;
        }
        return result;
      },
    );

    // The enclosing write span already traces this ownership check.
    const rosterBeforeNewerTurn = Effect.fnUntraced(function* (
      input: Parameters<EventSinkV2Shape["writeIfHarnessThreadOwner"]>[0],
    ): Effect.fn.Return<ReadonlyArray<OrchestrationV2DomainEvent>, unknown> {
      const waiting = yield* sql`
        SELECT 1
        FROM orchestration_v2_projection_harness_threads p
        JOIN orchestration_v2_projection_runs r
          ON r.thread_id = p.thread_id
         AND r.ordinal = p.last_run_ordinal
        WHERE p.harness_thread_id = ${input.harnessThreadId}
          AND p.last_run_ordinal > ${input.expectedLastRunOrdinal}
          AND NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_harness_turns t
            WHERE t.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
          )
        LIMIT 1
      `;
      if (waiting.length === 0) return [];
      const stored = yield* readStoredHarnessThread(input.harnessThreadId);
      if (stored === undefined) return [];
      return input.events.flatMap((event) =>
        event.type === "harness-thread.updated" && event.payload.id === stored.id
          ? [
              {
                ...event,
                payload: {
                  ...stored,
                  pendingBackgroundTasks: event.payload.pendingBackgroundTasks,
                  updatedAt: event.payload.updatedAt,
                },
              },
            ]
          : [],
      );
    });

    const writeIfHarnessThreadOwnerEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfHarnessThreadOwner",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfHarnessThreadOwner"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.harness_thread_id": input.harnessThreadId,
        "orchestration_v2.run_id": input.runId,
        "orchestration_v2.active_attempt_id": input.activeAttemptId,
        "orchestration_v2.expected_last_run_ordinal": input.expectedLastRunOrdinal,
      });

      return yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly active_attempt_id: string | null;
            readonly last_run_ordinal: number | null;
          }>`
            SELECT
              json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt_id,
              p.last_run_ordinal
            FROM orchestration_v2_projection_harness_threads p
            JOIN orchestration_v2_projection_runs r
              ON r.run_id = ${input.runId}
             AND r.thread_id = p.thread_id
            WHERE p.harness_thread_id = ${input.harnessThreadId}
            LIMIT 1
          `;
          const current = rows[0];
          const owned =
            current !== undefined && current.active_attempt_id === input.activeAttemptId;
          const events = !owned
            ? []
            : current.last_run_ordinal === input.expectedLastRunOrdinal
              ? input.events
              : yield* rosterBeforeNewerTurn(input);
          if (events.length === 0) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(events)
              : events,
          );
          const storedEvents = yield* eventStore.append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          const outcomes = yield* applyStoredEvents(storedEvents, input.harnessEventOrigin);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );
    });

    // Appends the events only if the stored payload still matches, in one transaction.
    const writeIfStoredPayloadMatches = <E>(
      readStoredPayload: Effect.Effect<ReadonlyArray<{ readonly payload_json: string }>, E>,
      expectedJson: string,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      matchesWithDefaults?: (stored: string, expected: string) => boolean,
    ) =>
      commitThenPublish(
        projectedThreadIds(events),
        Effect.gen(function* () {
          const rows = yield* readStoredPayload;
          const stored = rows[0]?.payload_json;
          if (
            stored === undefined ||
            (stored !== expectedJson && !matchesWithDefaults?.(stored, expectedJson))
          ) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(events);
          const storedEvents = yield* eventStore.append({ events: normalized });
          const outcomes = yield* applyStoredEvents(storedEvents);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );

    const writeIfHarnessThreadUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfHarnessThreadUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfHarnessThreadUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.harness_thread_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeHarnessThreadPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_harness_threads
          WHERE harness_thread_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
        matchesHarnessThreadWithDefaults,
      );
    });

    const writeIfTurnItemUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfTurnItemUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfTurnItemUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.turn_item_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeTurnItemPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const writeIfSubagentUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfSubagentUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfSubagentUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.subagent_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeSubagentPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const existingCommandResult =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (commandId: CommandId) {
        const existing = yield* commandReceipts.getByCommandId(commandId);
        if (Option.isNone(existing)) {
          const projectExisting = yield* commandReceipts.getProjectByCommandId(commandId);
          if (Option.isSome(projectExisting)) {
            return yield* Effect.fail(
              `Command ${commandId} was already used by a project command.` as const,
            );
          }
          return yield* Effect.die(
            new Error(`Command receipt ${commandId} disappeared during its transaction.`),
          );
        }
        const storedEvents = yield* eventStore.readByCommandId({ commandId }).pipe(
          Stream.runCollect,
          Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
        );
        return { receipt: existing.value, storedEvents };
      });

    // Derive inference from the planned V2 facts, including internal wake commands.
    const admitCommand = Effect.fn("EventSink.admitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
      authorityNow: DateTime.Utc,
      resources?: {
        readonly preparing: boolean;
        readonly candidates: Map<string, RunAdmission.PreparedResourceInstructions>;
      },
    ) {
      const controls: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      if (input.retainedOwner !== undefined && resources?.preparing !== true) {
        const retained = yield* runAdmission.check({
          threadId: input.threadId,
          ...(input.retainedOwner === null ? {} : { runId: input.retainedOwner.runId }),
          now: DateTime.formatIso(authorityNow),
          operation: "completion",
          retainedOwner: input.retainedOwner,
        });
        if (retained._tag !== (input.retainedOwner === null ? "ordinary" : "admitted"))
          return yield* new AdmissionDenied({
            reason: "Retained completion owner changed or expired.",
          });
      }
      const origins = new Map<ThreadId, ThreadId>();
      const proposedWorktrees = new Map<ThreadId, string | null>();
      const admittedRuns = new Set<RunId>();
      const admit = Effect.fn("EventSink.admitOperation")(function* (
        facts: Omit<RunAdmission.CommitInput, "commandId" | "now">,
        run?: OrchestrationV2Run,
      ) {
        const resourceKey = `${facts.operation}:${facts.threadId}:${facts.runId ?? ""}`;
        if (resources?.preparing === true) {
          const prepared = yield* (
            runAdmission.prepareResources?.({
              ...facts,
              ...(input.retainedOwner === undefined ? {} : { retainedOwner: input.retainedOwner }),
              commandId: input.commandId,
              now: DateTime.formatIso(authorityNow),
            }) ?? Effect.void
          );
          if (prepared !== undefined) resources.candidates.set(resourceKey, prepared);
          return;
        }
        const preparedResources = resources?.candidates.get(resourceKey);
        const result = yield* runAdmission.commit({
          ...facts,
          ...(input.retainedOwner === undefined ? {} : { retainedOwner: input.retainedOwner }),
          ...(preparedResources === undefined ? {} : { preparedResources }),
          commandId: input.commandId,
          now: DateTime.formatIso(authorityNow),
        });
        if (result._tag === "denied" || result._tag === "expired") {
          return yield* new AdmissionDenied({
            reason: result._tag === "denied" ? result.reason : "Run owner deadline expired.",
          });
        }
        if (result._tag !== "admitted") return;
        if (
          run !== undefined &&
          (result.owner.configuration.harnessInstanceId !== run.harnessInstanceId ||
            result.owner.configuration.model !== run.modelSelection.model ||
            !modelSelectionsEqual(
              { ...run.modelSelection, options: result.owner.configuration.options ?? [] },
              run.modelSelection,
            ))
        ) {
          return yield* new AdmissionDenied({
            reason: "Run configuration differs from its retained owner configuration.",
          });
        }
        if (result.control !== undefined) {
          controls.push({
            id: result.control.controlId,
            commandId: input.commandId,
            threadId: result.control.controlThreadId,
            availableAt: DateTime.makeUnsafe(result.control.expiresAt),
            request: { type: "owner-deadline.expire", control: result.control },
          });
        }
      });
      for (const event of input.events) {
        if (event.type !== "thread.created") continue;
        const origin = event.payload.lineage.parentThreadId;
        proposedWorktrees.set(event.threadId, event.payload.worktreePath);
        if (origin !== null) origins.set(event.threadId, origin);
        yield* admit({
          operation: "bind-thread",
          threadId: event.threadId,
          projectId: event.payload.projectId,
          proposedWorktreePath: event.payload.worktreePath,
          ...(origin === null ? {} : { originThreadId: origin }),
        });
      }
      for (const event of input.events) {
        if (event.type !== "run.created" && event.type !== "run.updated") continue;
        const run = event.payload;
        const current =
          event.type === "run.created"
            ? undefined
            : (yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
                runIds: [run.id],
              })).runs[0];
        const operation =
          event.type === "run.created"
            ? "create"
            : run.status === "starting" && current?.activeAttemptId !== run.activeAttemptId
              ? "restart"
              : run.status === "starting" && current?.status !== "starting"
                ? "promote"
                : undefined;
        if (operation === undefined || admittedRuns.has(run.id)) continue;
        admittedRuns.add(run.id);
        const originThreadId = origins.get(event.threadId);
        const proposedWorktreePath = proposedWorktrees.get(event.threadId);
        yield* admit(
          {
            operation,
            threadId: event.threadId,
            ...(proposedWorktreePath === undefined ? {} : { proposedWorktreePath }),
            runId: run.id,
            ...(run.activeAttemptId === null ? {} : { runAttemptId: run.activeAttemptId }),
            modelSelection: run.modelSelection,
            queued: run.status === "queued" || run.status === "preparing",
            ...(originThreadId === undefined ? {} : { originThreadId }),
          },
          run,
        );
      }
      for (const effect of input.effects) {
        if (
          effect.request.type === "harness-turn.steer" ||
          (effect.request.type === "runtime-request.respond" &&
            effect.request.decision !== "cancel" &&
            effect.request.decision !== "decline")
        ) {
          let runId: RunId | undefined;
          let runAttemptId: RunAttemptId | undefined;
          if (effect.request.type === "harness-turn.steer") {
            const target = yield* projectionStore.getHarnessControlContext(
              effect.threadId,
              effect.request,
            );
            runId = target.run?.id;
            runAttemptId = target.harnessTurn?.runAttemptId ?? undefined;
          } else {
            const target = yield* projectionStore.getRuntimeResponseContext(
              effect.threadId,
              effect.request.requestId,
            );
            runId = target.node?.runId ?? undefined;
            if (target.request?.harnessTurnId != null) {
              const { harnessTurns } = yield* projectionStore.getThreadRecords(effect.threadId, [
                "harnessTurns",
              ]);
              runAttemptId =
                harnessTurns.find((turn) => turn.id === target.request?.harnessTurnId)
                  ?.runAttemptId ?? undefined;
            }
          }
          yield* admit({
            threadId: effect.threadId,
            operation: effect.request.type === "harness-turn.steer" ? "steer" : "runtime-answer",
            ...(runId === undefined ? {} : { runId }),
            ...(runAttemptId === undefined ? {} : { runAttemptId }),
          });
        }
      }
      return controls;
    });

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
    ) {
      const resourceCandidates = new Map<string, RunAdmission.PreparedResourceInstructions>();
      if (
        runAdmission.prepareResources !== undefined &&
        Option.isNone(yield* commandReceipts.getByCommandId(input.commandId))
      ) {
        // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- the early returns end this check, not the commit
        const requiresPreparation = yield* Effect.gen(function* () {
          for (const event of input.events) {
            if (event.type === "thread.created" || event.type === "run.created") return true;
            if (event.type !== "run.updated" || event.payload.status !== "starting") continue;
            const current = (yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
              runIds: [event.payload.id],
            })).runs[0];
            // Recovery resends the same attempt with its retained instruction snapshot.
            if (
              current?.status === "running" &&
              current.activeAttemptId !== null &&
              current.activeAttemptId === event.payload.activeAttemptId
            ) {
              const admission = yield* runAdmission.check({
                threadId: event.threadId,
                runId: event.payload.id,
                operation: "start",
                now: DateTime.formatIso(yield* DateTime.now),
              });
              if (
                admission._tag !== "admitted" ||
                admission.owner.configuration.instructionSnapshot !== undefined
              )
                continue;
            }
            return true;
          }
          return false;
        });
        if (requiresPreparation)
          yield* admitCommand(input, yield* DateTime.now, {
            preparing: true,
            candidates: resourceCandidates,
          });
      }
      const result = yield* commitThenPublish(
        [input.threadId, ...projectedThreadIds(input.events)],
        Effect.gen(function* () {
          const reserved = yield* commandReceipts.insertIfAbsent({
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          });
          if (!reserved) {
            const existing = yield* existingCommandResult(input.commandId);
            return { ...existing, committed: false as const, cancelledEffectIds: [] };
          }

          // Maintenance can purge a deleted source. Only a fork can reuse a run
          // still shown by another live fork. A merge-back needs a live source.
          if (input.commandType === "thread.fork" || input.commandType === "thread.merge_back") {
            for (const event of input.events) {
              let sourceId: ThreadId;
              let forkRunId: RunId | undefined;
              if (input.commandType === "thread.fork") {
                if (event.type !== "thread.created" || event.payload.forkedFrom?.type !== "run")
                  continue;
                sourceId = event.payload.forkedFrom.threadId;
                forkRunId = event.payload.forkedFrom.runId;
              } else {
                if (
                  event.type !== "context-transfer.created" ||
                  event.payload.type !== "merge_back"
                )
                  continue;
                sourceId = event.payload.sourceThreadId;
              }
              const source = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${sourceId} AND deleted_at IS NULL
              `;
              if (
                source.length === 0 &&
                (forkRunId === undefined ||
                  !(yield* projectionStore.isRunShownByLiveFork(sourceId, forkRunId)))
              ) {
                const receipt: CommandReceiptStore.CommandReceiptV2 = {
                  commandId: input.commandId,
                  threadId: input.threadId,
                  commandType: input.commandType,
                  acceptedAt: input.acceptedAt,
                  resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
                  status: "rejected",
                  error:
                    input.commandType === "thread.fork"
                      ? "Cannot fork a missing or deleted thread."
                      : "Cannot merge back from a missing or deleted thread.",
                };
                yield* commandReceipts.upsert(receipt);
                return {
                  receipt,
                  storedEvents: [],
                  committed: false as const,
                  cancelledEffectIds: [],
                };
              }
            }
          }

          const authorityNow = yield* DateTime.now;
          if (input.exactRunStop !== undefined) {
            const expected = input.exactRunStop;
            const projection = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["runs", "harnessThreads"],
              { runIds: [expected.runId] },
            );
            const run = projection.runs.find((candidate) => candidate.id === expected.runId);
            const harnessThread = projection.harnessThreads.find(
              (candidate) => candidate.id === expected.harnessThreadId,
            );
            if (
              run?.activeAttemptId !== expected.runAttemptId ||
              run.rootNodeId !== expected.rootNodeId ||
              run.harnessThreadId !== expected.harnessThreadId ||
              harnessThread?.harnessSessionId !== expected.harnessSessionId ||
              harnessThread.ownerNodeId !== expected.rootNodeId
            ) {
              const receipt: CommandReceiptStore.CommandReceiptV2 = {
                commandId: input.commandId,
                threadId: input.threadId,
                commandType: input.commandType,
                acceptedAt: input.acceptedAt,
                resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
                status: "rejected",
                error: "Native continuation target is stale.",
              };
              yield* commandReceipts.upsert(receipt);
              return {
                receipt,
                storedEvents: [],
                committed: true as const,
                cancelledEffectIds: [],
              };
            }
          }
          if (
            input.ownerDeadline !== undefined &&
            !(yield* runAdmission.validateDeadlineStop({
              ...input.ownerDeadline,
              now: DateTime.formatIso(authorityNow),
            }))
          ) {
            const receipt: CommandReceiptStore.CommandReceiptV2 = {
              commandId: input.commandId,
              threadId: input.threadId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
              status: "rejected",
              error: "Owner deadline target is stale.",
            };
            yield* commandReceipts.upsert(receipt);
            return { receipt, storedEvents: [], committed: true as const, cancelledEffectIds: [] };
          }
          // The savepoint rolls back earlier bindings if a later child/run is denied,
          // while the outer transaction retains the rejected command receipt.
          const admission = yield* sql
            .withTransaction(
              admitCommand(input, authorityNow, {
                preparing: false,
                candidates: resourceCandidates,
              }),
            )
            .pipe(
              Effect.map((controls) => ({ _tag: "accepted" as const, controls })),
              Effect.catchTags({
                AdmissionDenied: (denial) =>
                  Effect.succeed({ _tag: "rejected" as const, reason: denial.reason }),
              }),
            );
          if (admission._tag === "rejected") {
            const receipt: CommandReceiptStore.CommandReceiptV2 = {
              commandId: input.commandId,
              threadId: input.threadId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
              status: "rejected",
              error: admission.reason,
            };
            yield* commandReceipts.upsert(receipt);
            return { receipt, storedEvents: [], committed: true as const, cancelledEffectIds: [] };
          }
          yield* runAdmission.guardEvents?.(input) ?? Effect.void;
          yield* validateHistoryArchiveCommit().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const runId = input.updateDelegatedCompletionOnlyRunId;
          const events =
            input.commandType === "thread.background-work.settle"
              ? yield* Effect.forEach(input.events, keepStoredGoal)
              : input.events;
          const normalized = yield* normalizeEvents(
            runId === undefined
              ? events
              : yield* updateDelegatedCompletionOnly(events, (id) => id === runId),
          );
          const storedEvents = yield* eventStore.append({
            commandId: input.commandId,
            events: normalized,
          });
          // A Stop that changes nothing can still queue the stop of its delegated tasks.
          const sequence =
            storedEvents.at(-1)?.sequence ??
            (input.effects.length === 0
              ? undefined
              : yield* eventStore.latestSequence({ threadId: input.threadId }));
          if (sequence === undefined) {
            return yield* Effect.die(
              new Error(`Command ${input.commandId} produced no orchestration events.`),
            );
          }
          const outcomes = yield* applyStoredEvents(storedEvents);
          const cancelledEffectIds = yield* cancelUnsettledEffects(
            input.threadId,
            input.cancelUnsettledEffects,
          );
          const enqueuedEffects = [...input.effects, ...admission.controls];
          yield* effectOutbox.enqueue(enqueuedEffects);
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: sequence,
            status: "accepted",
            error: null,
          };
          yield* commandReceipts.upsert(receipt);
          return {
            receipt,
            storedEvents,
            outcomes,
            committed: true as const,
            cancelledEffectIds,
            enqueuedEffects,
          };
        }).pipe(
          // Read in the transaction: a query while publishing would wait on the next writer's
          // transaction, which is itself waiting for this publication's lane.
          Effect.flatMap((result) =>
            (result.committed
              ? runAdmission.committedPublication(input.commandId)
              : Effect.succeed(Effect.void)
            ).pipe(Effect.map((admissionPublication) => ({ ...result, admissionPublication }))),
          ),
        ),
        (result) =>
          Effect.gen(function* () {
            yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
            // Wake workers only for enqueued work; idle wakes let them claim ahead of in-process drains.
            if ("enqueuedEffects" in result && result.enqueuedEffects.length > 0) {
              yield* effectOutbox.notifyAvailable(
                EffectOutbox.lanesForEffects(result.enqueuedEffects),
                result.enqueuedEffects.length,
              );
            }
            if (result.committed) {
              yield* result.admissionPublication;
              yield* publishStoredEvents(result.storedEvents, result.outcomes ?? []);
            }
          }),
        "command",
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
        cancelledEffectCount: result.cancelledEffectIds.length,
      };
    });

    const commitRejectedCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const sequence = yield* eventStore.latestSequence({ threadId: input.threadId });
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: sequence,
            status: "rejected",
            error: input.error,
          };
          const inserted = yield* commandReceipts.insertIfAbsent(receipt);
          if (inserted) {
            return receipt;
          }
          const existing = yield* commandReceipts.getByCommandId(input.commandId);
          return Option.getOrElse(existing, () => receipt);
        }),
      );
    });

    const usedByThreadCommand = (commandId: CommandId) =>
      Effect.fail(`Command ${commandId} was already used by a thread command.` as const);
    const existingProjectReceipt = (commandId: CommandId) =>
      commandReceipts.getProjectByCommandId(commandId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => usedByThreadCommand(commandId),
            onSome: Effect.succeed,
          }),
        ),
      );

    const commitProjectEvent = Effect.fnUntraced(function* (
      input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0],
    ) {
      const result = yield* commitThenPublish(
        [],
        Effect.gen(function* () {
          const reserved: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          };
          if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
            return { receipt: yield* existingProjectReceipt(input.commandId), event: undefined };
          }
          yield* runAdmission.guardProject?.(input) ?? Effect.void;
          const event = yield* eventStore.appendProjectEvent(input.event);
          yield* projectStore.apply(event);
          const receipt = { ...reserved, resultSequence: event.sequence };
          yield* commandReceipts.upsert(receipt);
          return { receipt, event };
        }),
        (result) =>
          result.event === undefined ? Effect.void : eventStore.publishCommitted([result.event]),
        "command",
      );
      return { receipt: result.receipt, committed: result.event !== undefined };
    });

    // Project locks don't serialize one command id sent for two projects, so without this both
    // could run beforeCommit and the one that loses the receipt would still have written.
    const beforeCommitLane = yield* Semaphore.make(1);

    const commitProjectCommandEffect = Effect.fn("orchestrationV2.EventSink.commitProjectCommand")(
      function* (input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0]) {
        const { beforeCommit } = input;
        if (beforeCommit === undefined) return yield* commitProjectEvent(input);
        return yield* beforeCommitLane.withPermit(
          Effect.gen(function* () {
            const existing = yield* commandReceipts.getProjectByCommandId(input.commandId);
            if (Option.isSome(existing)) return { receipt: existing.value, committed: false };
            if (Option.isSome(yield* commandReceipts.getByCommandId(input.commandId))) {
              return yield* usedByThreadCommand(input.commandId);
            }
            yield* beforeCommit;
            return yield* commitProjectEvent(input);
          }),
        );
      },
    );

    const commitRejectedProjectCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedProjectCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedProjectCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const receipt: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: yield* eventStore.latestApplicationSequence,
            status: "rejected",
            error: input.error,
          };
          return (yield* commandReceipts.insertIfAbsent(receipt))
            ? receipt
            : yield* existingProjectReceipt(input.commandId);
        }),
      );
    });

    const catchUp = (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly threadId?: ThreadId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
    }): Stream.Stream<OrchestrationV2StoredEvent, unknown> => {
      const pageSize = 256;
      const loop = (afterSequence: number): Stream.Stream<OrchestrationV2StoredEvent, unknown> =>
        Stream.unwrap(
          eventStore
            .read({
              afterSequence,
              throughSequence: input.throughSequence,
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
              limit: pageSize,
            })
            .pipe(
              Stream.runCollect,
              Effect.map((chunk) => Array.from(chunk)),
              Effect.map((events) => {
                if (events.length === 0) {
                  return Stream.empty;
                }
                const current = Stream.fromIterable(events);
                const last = events.at(-1)?.sequence ?? input.throughSequence;
                return events.length < pageSize || last >= input.throughSequence
                  ? current
                  : Stream.concat(current, loop(last));
              }),
            ),
        );
      return loop(input.afterSequence);
    };

    const stream = (input?: Parameters<EventSinkV2Shape["stream"]>[0]) => {
      const afterSequence = input?.afterSequence ?? 0;
      const reactor = input?.reactor;
      const matches = (stored: OrchestrationV2StoredEvent) =>
        (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
        (input?.eventType === undefined || stored.event.type === input.eventType) &&
        (reactor === undefined || reactorEventStreamIncludes(reactor, stored));
      const replay = (throughSequence: number) =>
        catchUp({
          afterSequence,
          throughSequence,
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
        }).pipe(Stream.filter(matches));
      if (input?.throughSequence !== undefined) {
        const replayed = replay(input.throughSequence);
        return input.bounded === true
          ? replayed.pipe(Stream.map(projectStoredEventForWire))
          : replayed;
      }
      const subscribe = Effect.gen(function* () {
        if (input?.threadId !== undefined) {
          const channel = yield* RcMap.get(liveEventsByThread, input.threadId);
          return yield* PubSub.subscribe(channel);
        }
        if (input?.eventType === undefined) {
          return yield* PubSub.subscribe(
            reactor === undefined ? liveEvents : liveReactorEvents[reactor],
          );
        }
        let pubsub = liveEventsByType.get(input.eventType);
        if (pubsub === undefined) {
          const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
          pubsub = liveEventsByType.get(input.eventType) ?? created;
          liveEventsByType.set(input.eventType, pubsub);
        }
        return yield* PubSub.subscribe(pubsub);
      });
      if (input?.bounded === true) {
        return replayAndBufferProjectedLiveEvents({
          subscribe,
          latestSequence: eventStore.latestSequence(),
          afterSequence,
          filter: matches,
          replay,
          project: projectStoredEventForWire,
        });
      }
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* subscribe;
          const highWater = yield* eventStore.latestSequence();
          const fresh = Stream.fromSubscription(subscription).pipe(
            Stream.filter((stored) => stored.sequence > Math.max(highWater, afterSequence)),
          );
          // Unscoped subscriptions read a channel that already holds exactly what they match.
          const live =
            input?.threadId === undefined && input?.eventType === undefined
              ? fresh
              : fresh.pipe(Stream.filter(matches));
          return Stream.concat(replay(highWater), live);
        }),
      );
    };

    // Waits only for queued provider snapshots of `threadIds`, the threads this write touches.
    const commitThenPublish = <A, E, R>(
      threadIds: ReadonlyArray<ThreadId>,
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
      priority: "command" | "background" = "background",
    ) =>
      Effect.flatMap(CurrentHarnessBatch, (batch) =>
        batch === undefined
          ? Effect.flatMap(Effect.serviceOption(sql.transactionService), (existing) =>
              Option.isSome(existing)
                ? commitThenPublishNow(transaction, publish)
                : coordinator.barrier(
                    commitThenPublishNow(transaction, publish),
                    threadIds,
                    priority,
                  ),
            )
          : transaction.pipe(
              Effect.tap((committed) =>
                Effect.sync(() => {
                  batch.publish.push(publish(committed));
                }),
              ),
            ),
      );

    const withHarnessBatch: EventSinkV2Shape["withHarnessBatch"] = Effect.fn(
      "orchestrationV2.EventSink.harnessBatch",
    )(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      if ((yield* CurrentHarnessBatch) !== undefined) return yield* effect;
      const batch: HarnessBatchPublication = {
        publish: [],
        eventCount: 0,
        projection: {
          nodeReads: new Map(),
          threadTouches: new Map(),
          projectedSequence: undefined,
        },
      };
      let started = false;
      const result = yield* commitThenPublishNow(
        Effect.sync(() => {
          started = true;
        }).pipe(
          Effect.andThen(
            effect.pipe(
              Effect.provideService(CurrentHarnessBatch, batch),
              Effect.provideService(ProjectionStore.HarnessBatchProjectionState, batch.projection),
              Effect.tap(() => ProjectionStore.finishHarnessBatch(sql, batch.projection)),
            ),
          ),
        ),
        () => Effect.forEach(batch.publish, (publish) => publish, { discard: true }),
      ).pipe(
        // Normalization mutates run-local state, so only retry before its transaction body starts.
        Effect.retry({
          while: (cause) =>
            !started && SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError",
          times: 2,
        }),
        Effect.mapError((cause) =>
          SqlError.isSqlError(cause)
            ? new EventSinkWriteError({ eventCount: batch.eventCount, cause })
            : cause,
        ),
      );
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": batch.eventCount,
        "orchestration_v2.batch_writes": batch.publish.length,
      });
      return result;
    });

    const coordinator = yield* HarnessCommitBatch.make(
      (work) =>
        withHarnessBatch(work).pipe(
          Effect.mapError((cause) =>
            HarnessCommitBatch.isCommitBatchError(cause)
              ? cause
              : new HarnessCommitBatch.CommitBatchError({ cause }),
          ),
        ),
      yield* HarnessCommitBatch.enabled,
      // Each snapshot owns a savepoint and its deferred publications within the shared commit.
      Effect.fnUntraced(function* (work: Effect.Effect<void, HarnessCommitBatch.CommitBatchError>) {
        const batch = yield* CurrentHarnessBatch;
        const publicationCount = batch?.publish.length ?? 0;
        const eventCount = batch?.eventCount ?? 0;
        const projectedSequence = batch?.projection.projectedSequence;
        const threadTouches = new Map(batch?.projection.threadTouches);
        return yield* sql.withTransaction(work).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (batch !== undefined) {
                batch.publish.length = publicationCount;
                batch.eventCount = eventCount;
                batch.projection.projectedSequence = projectedSequence;
                batch.projection.nodeReads.clear();
                batch.projection.threadTouches.clear();
                for (const [threadId, updatedAt] of threadTouches)
                  batch.projection.threadTouches.set(threadId, updatedAt);
              }
            }),
          ),
          Effect.mapError((cause) =>
            HarnessCommitBatch.isCommitBatchError(cause)
              ? cause
              : new HarnessCommitBatch.CommitBatchError({ cause }),
          ),
        );
      }),
      threadViewers.isViewed,
    );

    return EventSinkV2.of({
      consumeHarnessEvents: coordinator.consume,
      withHarnessBatch,
      write: (input) =>
        writeEffect({ ...input, effects: [] }).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeWithEffects: (input) =>
        writeEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfRunCurrent: (input) =>
        writeIfRunCurrentEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfHarnessThreadOwner: (input) =>
        writeIfHarnessThreadOwnerEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfHarnessThreadUnchanged: (input) =>
        writeIfHarnessThreadUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfTurnItemUnchanged: (input) =>
        writeIfTurnItemUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfSubagentUnchanged: (input) =>
        writeIfSubagentUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      commitCommand: (input) =>
        commitCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause,
              }),
          ),
        ),
      commitRejectedCommand: (input) =>
        commitRejectedCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause,
              }),
          ),
        ),
      assertProjectCommand: (input) =>
        (runAdmission.guardProject?.(input) ?? Effect.void).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ eventCount: 0, commandId: input.commandId, cause }),
          ),
        ),
      commitProjectCommand: (input) =>
        commitProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 1, cause }),
          ),
        ),
      commitRejectedProjectCommand: (input) =>
        commitRejectedProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 0, cause }),
          ),
        ),
      stream: (input) =>
        stream(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                ...(input?.afterSequence === undefined
                  ? {}
                  : { afterSequence: input.afterSequence }),
                cause,
              }),
          ),
        ),
      latestSequence: (input) =>
        eventStore.latestSequence(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                cause,
              }),
          ),
        ),
      readByCommandId: (input) =>
        eventStore.readByCommandId(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                cause,
              }),
          ),
        ),
    } satisfies EventSinkV2Shape);
  }),
);

/**
 * Keeping the outbox instance shared with the worker is important because enqueue notifications
 * are in-memory wakeups backed by the durable SQL queue.
 */
export const layerWithAdmission = layerBase;
export const layerFromStores = layerBase.pipe(Layer.provide(RunAdmission.layerOrdinary));

export const layer: Layer.Layer<
  EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = layerFromStores.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
      ThreadViewers.layer,
    ),
  ),
);
