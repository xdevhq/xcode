import { assert, it, vi } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as HarnessRuntimeRecovery from "./HarnessRuntimeRecoveryService.ts";
import * as ServerSettings from "../serverSettings.ts";

it.effect("expires orphaned runtime requests before command readiness", () => {
  const threadId = ThreadId.make("thread_recovery_requests");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const committed = vi.fn(
    (input: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]) => {
      committedInput = input;
      return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
    },
  );
  const projection = {
    thread: { id: threadId },
    runtimeRequests: [
      {
        id: RuntimeRequestId.make("request_orphaned"),
        nodeId: NodeId.make("node_orphaned"),
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "old process" },
      },
      {
        id: RuntimeRequestId.make("request_orphaned_question"),
        nodeId: NodeId.make("node_old_question"),
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
      },
    ],
    harnessSessions: [],
    harnessThreads: [],
    runs: [],
    nodes: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = HarnessRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({ commitCommand: committed }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).recover;
    const command = committedInput;
    assert.isNotNull(command);
    if (command === null) return;
    assert.deepEqual(
      command.events.flatMap((event) =>
        event.type === "runtime-request.updated"
          ? [[event.payload.id, event.payload.status, event.payload.responseCapability.type]]
          : [],
      ),
      [
        ["request_orphaned", "expired", "not_resumable"],
        ["request_orphaned_question", "expired", "not_resumable"],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("preserves async questions across startup and shutdown", () => {
  const threadId = ThreadId.make("async-recovery-thread");
  const nodeId = NodeId.make("async-recovery-node");
  const requestId = RuntimeRequestId.make("async-recovery-request");
  const projection = {
    thread: { id: threadId },
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
      },
    ],
    harnessSessions: [],
    harnessThreads: [],
    runs: [],
    nodes: [],
    turnItems: [{ type: "user_input_request", requestId, nodeId, status: "waiting" }],
  } as unknown as OrchestrationV2ThreadProjection;
  const commitCommand = vi.fn(() => Effect.die("an async question needs no process-loss write"));
  const layer = HarnessRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({ commitCommand }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          cancelUnsettled: () => Effect.succeed([]),
          signalCancellations: () => Effect.void,
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const recovery = yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService;
    assert.equal((yield* recovery.reconcile("startup")).closedRequests, 0);
    assert.equal((yield* recovery.reconcile("startup")).closedRequests, 0);
    assert.isFalse(commitCommand.mock.calls.length > 0);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "preserves a replayable waiting run while cancelling its process-bound background work",
  () => {
    const threadId = ThreadId.make("thread_waiting_checkpoint");
    const runId = RunId.make("run_waiting_checkpoint");
    const harnessThreadId = HarnessThreadId.make("harness_thread_waiting_checkpoint");
    const harnessInstanceId = HarnessInstanceId.make("claude");
    const backgroundItemId = TurnItemId.make("turn_item_waiting_checkpoint");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      harnessSessions: [],
      harnessThreads: [
        {
          id: harnessThreadId,
          driver: HarnessDriverKind.make("claude"),
          harnessInstanceId,
          status: "idle",
          pendingBackgroundTasks: [
            { taskId: String(backgroundItemId), description: "Finish background task" },
          ],
        },
      ],
      runs: [{ id: runId, status: "waiting", harnessInstanceId, harnessThreadId }],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: backgroundItemId,
          runId,
          nodeId: null,
          harnessThreadId,
          type: "command_execution",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = HarnessRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({
                committed: true,
                cancelledEffectCount: 0,
              } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () =>
              Effect.succeed([
                {
                  request: { type: "checkpoint.capture", runId },
                  status: "running",
                },
              ] as never),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 1, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 0);
      assert.equal(summary.requeuedEffects, 1);

      const command = committedInput;
      assert.isNotNull(command);
      if (command === null) return;

      assert.isFalse(command.events.some((event) => event.type === "run.updated"));
      const recorded = command.events.flatMap((event) =>
        event.type === "run.background-work-cancelled" ? [event.payload] : [],
      );

      assert.deepEqual(
        recorded.map((entry) => ({
          runId: entry.runId,
          kinds: entry.restartCancelledBackgroundWork.map((work) => work.kind),
        })),
        [{ runId, kinds: ["shell"] }],
      );
      assert.isTrue(
        command.events.some(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.id === backgroundItemId &&
            event.payload.status === "cancelled",
        ),
      );
      assert.isTrue(
        command.events.some(
          (event) =>
            event.type === "harness-thread.updated" &&
            event.payload.id === harnessThreadId &&
            event.payload.pendingBackgroundTasks?.length === 0,
        ),
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "records cancelled work on the provider thread that lost it after a provider switch",
  () => {
    const threadId = ThreadId.make("thread_switch_note");
    const claudeRunId = RunId.make("run_switch_note_claude");
    const codexRunId = RunId.make("run_switch_note_codex");
    const claudeThreadId = HarnessThreadId.make("harness_thread_switch_note_claude");
    const codexThreadId = HarnessThreadId.make("harness_thread_switch_note_codex");
    const claude = HarnessInstanceId.make("claude");
    const codex = HarnessInstanceId.make("codex");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;

    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      harnessSessions: [],
      harnessThreads: [
        {
          id: claudeThreadId,
          ownerNodeId: null,
          driver: HarnessDriverKind.make("claudeAgent"),
          harnessInstanceId: claude,
          status: "idle",
          pendingBackgroundTasks: [{ taskId: "task-claude", description: "Watch the build" }],
        },
        {
          id: codexThreadId,
          ownerNodeId: null,
          driver: HarnessDriverKind.make("codex"),
          harnessInstanceId: codex,
          status: "idle",
        },
      ],
      harnessTurns: [],
      runs: [
        {
          id: claudeRunId,
          ordinal: 1,
          status: "completed",
          harnessInstanceId: claude,
          harnessThreadId: claudeThreadId,
        },
        {
          id: codexRunId,
          ordinal: 2,
          status: "completed",
          harnessInstanceId: codex,
          harnessThreadId: codexThreadId,
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: TurnItemId.make("turn_item_switch_note_subagent"),
          runId: claudeRunId,
          nodeId: null,
          harnessThreadId: claudeThreadId,
          nativeItemRef: null,
          type: "subagent",
          title: "Background subagent",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = HarnessRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
      const recorded = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "run.background-work-cancelled" ? [event.payload] : [],
      );

      assert.deepEqual(
        recorded.map((entry) => ({
          runId: entry.runId,
          kinds: entry.restartCancelledBackgroundWork.map((work) => work.kind),
        })),
        [{ runId: claudeRunId, kinds: ["subagent", "task"] }],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("cancels a stale waiting run when no checkpoint capture can finish it", () => {
  const threadId = ThreadId.make("thread_stale_waiting");
  const runId = RunId.make("run_stale_waiting");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const projection = {
    thread: { id: threadId },
    runtimeRequests: [],
    harnessSessions: [],
    harnessThreads: [],
    harnessTurns: [],
    runs: [
      {
        id: runId,
        status: "waiting",
        harnessInstanceId: HarnessInstanceId.make("codex"),
      },
    ],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = HarnessRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          listByCommandId: () => Effect.succeed([]),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const summary = yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile(
      "startup",
    );
    assert.equal(summary.terminalizedRuns, 1);
    const runEvent = committedInput?.events.find((event) => event.type === "run.updated");
    assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.status : null, "cancelled");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "recovery closes a secret card but leaves link and feedback cards and an unread steer open",
  () => {
    const threadId = ThreadId.make("thread_secret_recovery");
    const runId = RunId.make("run_secret_recovery");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      harnessSessions: [],
      harnessThreads: [],
      harnessTurns: [
        { runAttemptId: RunAttemptId.make("attempt_secret_recovery"), status: "running" },
      ],
      runs: [
        {
          id: runId,
          status: "running",
          activeAttemptId: RunAttemptId.make("attempt_secret_recovery"),
          harnessInstanceId: HarnessInstanceId.make("codex"),
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: "turn-item:secret-request:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "secret_request",
          status: "waiting",
          secretStatus: "pending",
          label: "GitHub token",
          reason: "Used as GH_TOKEN.",
        },
        {
          id: "turn-item:link-request:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "link_request",
          status: "waiting",
          linkStatus: "pending",
          url: "https://box.example.ts.net",
          reason: "Run the suite there.",
        },
        {
          id: "turn-item:feedback-request:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "feedback_request",
          status: "waiting",
          feedbackStatus: "pending",
        },
        {
          id: "turn-item:steer:recovery",
          threadId,
          runId,
          nodeId: null,
          type: "user_message",
          status: "pending",
          inputIntent: "steer",
          messageId: "message:steer:recovery",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = HarnessRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
      const cards = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "turn-item.updated" ? [event.payload] : [],
      );
      const secret = cards.find((card) => card.type === "secret_request");
      assert.equal(secret?.status, "cancelled");
      assert.equal(secret?.type === "secret_request" ? secret.secretStatus : null, "cancelled");
      // Nothing in memory waits on a link or feedback card; the user can still answer it.
      // Claude never reported reading the steer, so the orchestrator queues it.
      assert.deepEqual(
        cards.filter(
          (card) =>
            card.type === "link_request" ||
            card.type === "feedback_request" ||
            card.type === "user_message",
        ),
        [],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  "queued",
  "preparing",
  "starting",
  "starting-other-request",
  "starting-own-request",
  "starting-scheduled",
  "starting-steered",
  "running",
  "running-delegated",
  "running-delegated-capped",
  "running-delegated-snoozed",
  "running-delegated-stopped",
  "running-resume",
] as const)("recovers $0 work after restart", (scenario) => {
  const status = scenario.startsWith("starting")
    ? "starting"
    : scenario.startsWith("running")
      ? "running"
      : scenario;
  const resent = scenario === "starting-scheduled" || scenario === "running-delegated";
  const terminalized =
    status === "preparing" ||
    scenario === "starting-own-request" ||
    scenario === "starting-steered" ||
    scenario === "running-delegated-capped" ||
    scenario === "running-delegated-snoozed" ||
    scenario === "running-delegated-stopped" ||
    scenario === "running-resume";
  const startedAt =
    status === "running" || scenario === "starting-steered"
      ? DateTime.makeUnsafe("2026-11-01T19:34:40.403Z")
      : null;
  const threadId = ThreadId.make("thread_queued_restart");
  const runId = RunId.make("run_queued_restart");
  const attemptId = RunAttemptId.make("attempt_queued_restart");
  const steeredAttemptId = RunAttemptId.make("attempt_queued_restart_steered");
  const rootNodeId = NodeId.make("node_queued_restart");
  const pendingRequestId = RuntimeRequestId.make("pending-recovery-request");
  const pendingRequestNodeId =
    scenario === "starting-own-request" ? rootNodeId : NodeId.make("other-run-request");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const written: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
  const projection = {
    thread: {
      id: threadId,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil:
        scenario === "running-delegated-snoozed"
          ? DateTime.makeUnsafe("2099-07-25T09:00:00.000Z")
          : null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      ...(scenario === "running-resume"
        ? {
            limitRecovery: {
              runId: RunId.make("run_queued_restart_limited"),
              resetAt: "2026-11-01T19:34:00.000Z",
              autoResume: true,
            },
          }
        : {}),
    },
    runtimeRequests: scenario.endsWith("request")
      ? [
          {
            id: pendingRequestId,
            nodeId: pendingRequestNodeId,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
          },
        ]
      : [],
    harnessSessions: [],
    harnessThreads: [],
    harnessTurns:
      scenario === "starting-steered"
        ? [
            {
              id: HarnessTurnId.make("harness_turn_queued_restart_steered"),
              runAttemptId: steeredAttemptId,
              status: "interrupted",
            },
          ]
        : [],
    runs: [
      {
        id: runId,
        status,
        startedAt,
        rootNodeId,
        activeAttemptId: attemptId,
        userMessageId: MessageId.make("message_queued_restart"),
        queuePosition: 1,
        harnessInstanceId: HarnessInstanceId.make("codex"),
        ...(scenario === "running-resume"
          ? { usageLimitContinuationOfRunId: RunId.make("run_queued_restart_limited") }
          : {}),
        ...(status === "preparing"
          ? {
              workspacePreparation: {
                type: "worktree",
                baseRef: "parent-local-commit",
                startFromOrigin: false,
              },
            }
          : {}),
      },
    ],
    attempts: [
      ...(scenario === "starting-steered"
        ? [{ id: steeredAttemptId, runId, rootNodeId, status: "interrupted" }]
        : []),
      {
        id: attemptId,
        runId,
        rootNodeId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    nodes: [
      ...(scenario === "starting-other-request"
        ? [
            {
              id: NodeId.make("other-run-request"),
              runId: RunId.make("earlier-run"),
              status: "waiting",
            },
          ]
        : []),
      {
        id: rootNodeId,
        runId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    subagents: [],
    messages:
      status === "starting" || status === "running"
        ? [
            {
              id: MessageId.make("message_queued_restart"),
              ...(scenario.startsWith("running-delegated")
                ? { createdBy: "agent", creationSource: "mcp" }
                : scenario === "running-resume"
                  ? { createdBy: "agent", creationSource: "server" }
                  : { createdBy: "user" }),
              ...(scenario === "starting-scheduled" ? { scheduledTaskId: "scheduled-task" } : {}),
            },
          ]
        : [],
    turnItems:
      scenario === "running-delegated-stopped"
        ? [
            {
              id: TurnItemId.make("turn_item_queued_restart_stop"),
              type: "run_interrupt_request",
              runId,
              nodeId: rootNodeId,
              status: "completed",
            },
          ]
        : scenario.endsWith("-request")
          ? [
              {
                id: TurnItemId.make("pending-recovery-question"),
                type: "user_input_request",
                requestId: pendingRequestId,
                runId: scenario === "starting-own-request" ? runId : RunId.make("earlier-run"),
                nodeId: pendingRequestNodeId,
                status: "waiting",
              },
            ]
          : [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = HarnessRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          // Like the store, recovery state carries only provider turns that have not ended.
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({
              ...projection,
              harnessTurns: projection.harnessTurns.filter((turn) => turn.status === "running"),
            }),
          getMessagesById: (requestedThreadId, messageIds) =>
            Effect.succeed(
              new Map(
                projection.messages
                  .filter(
                    (message) => requestedThreadId === threadId && messageIds.includes(message.id),
                  )
                  .map((message) => [message.id, message]),
              ),
            ),
          getThreadRecords: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
          writeWithEffects: (input) => {
            written.push(...input.effects);
            return Effect.succeed([]);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          // Three earlier restarts each cut a resend the worker had claimed.
          listByCommandId: () =>
            Effect.succeed(
              scenario === "running-delegated-capped"
                ? ([1, 1, 1].map((attemptCount) => ({ attemptCount })) as never)
                : [],
            ),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const summary = yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile(
      "startup",
    );
    assert.equal(summary.terminalizedRuns, terminalized ? 1 : 0);
    const command = committedInput;
    assert.isNotNull(command);
    if (command === null) return;
    const runEvent = command.events.find((event) => event.type === "run.updated");
    const attemptEvent = command.events.find((event) => event.type === "run-attempt.updated");
    const nodeEvent = command.events.find((event) => event.type === "node.updated");
    assert.deepInclude(runEvent?.type === "run.updated" ? runEvent.payload : null, {
      status: terminalized ? "cancelled" : resent ? "starting" : "queued",
      startedAt: scenario === "starting-steered" ? startedAt : null,
    });
    assert.isEmpty(command.effects);
    assert.deepEqual(
      written.map((effect) => effect.request),
      resent ? [{ type: "harness-turn.start", runId }] : [],
    );
    if (terminalized) {
      assert.equal(
        attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload.status : null,
        "cancelled",
      );
      assert.equal(
        nodeEvent?.type === "node.updated" ? nodeEvent.payload.status : null,
        scenario === "starting-own-request" ? null : "cancelled",
      );
    } else {
      if (!resent) {
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queuePosition : null, 1);
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queueHeld : false, true);
      }
      if (status === "running") {
        assert.deepInclude(
          attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload : null,
          { status: "pending", startedAt: null },
        );
        assert.deepInclude(nodeEvent?.type === "node.updated" ? nodeEvent.payload : null, {
          status: "pending",
          startedAt: null,
        });
      } else {
        assert.isUndefined(attemptEvent);
        assert.isUndefined(nodeEvent);
      }
    }
    // The unsent auto-resume gets a fresh request id so the limit worker sends it again.
    if (scenario === "running-resume") {
      const rearmed = command.events.find((event) => event.type === "thread.metadata-updated");
      assert.equal(
        rearmed?.type === "thread.metadata-updated"
          ? rearmed.payload.limitRecovery?.requestId
          : null,
        command.commandId,
      );
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "cancels the complete in-flight subtree and stops its persisted session without reopening it",
  () => {
    const threadId = ThreadId.make("thread_recovery_cancel");
    const runId = RunId.make("run_recovery_cancel");
    const attemptId = RunAttemptId.make("attempt_recovery_cancel");
    const rootNodeId = NodeId.make("node_recovery_cancel");
    const harnessThreadId = HarnessThreadId.make("harness_thread_recovery_cancel");
    const harnessTurnId = HarnessTurnId.make("harness_turn_recovery_cancel");
    const harnessSessionId = HarnessSessionId.make("harness_session_recovery_cancel");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      harnessSessions: [
        {
          id: harnessSessionId,
          driver: HarnessDriverKind.make("codex"),
          harnessInstanceId: HarnessInstanceId.make("codex"),
          status: "ready",
          extensionStatuses: [{ key: "watch", text: "Watching" }],
        },
      ],
      harnessThreads: [
        {
          id: harnessThreadId,
          driver: HarnessDriverKind.make("codex"),
          harnessInstanceId: HarnessInstanceId.make("codex"),
          status: "active",
        },
      ],
      harnessTurns: [
        {
          id: harnessTurnId,
          runAttemptId: attemptId,
          nodeId: rootNodeId,
          status: "running",
        },
      ],
      runs: [
        {
          id: runId,
          status: "starting",
          activeAttemptId: attemptId,
          harnessThreadId,
          harnessInstanceId: HarnessInstanceId.make("codex"),
        },
      ],
      attempts: [
        {
          id: attemptId,
          runId,
          rootNodeId,
          status: "running",
        },
      ],
      nodes: [{ id: rootNodeId, runId, status: "running" }],
      subagents: [],
      messages: [{ id: MessageId.make("message_recovery_cancel"), runId, streaming: true }],
      turnItems: [
        {
          id: TurnItemId.make("turn_item_recovery_cancel"),
          runId,
          nodeId: rootNodeId,
          status: "running",
        },
        ...(["assistant_message", "reasoning", "proposed_plan"] as const).map((type) => ({
          id: TurnItemId.make(`turn_item_recovery_cancel_${type}`),
          runId,
          nodeId: rootNodeId,
          type,
          status: "running",
          streaming: true,
        })),
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = HarnessRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 2 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary = yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).recover;
      assert.equal(summary.terminalizedRuns, 1);
      assert.equal(summary.stoppedSessions, 1);
      assert.equal(summary.retiredEffects, 2);
      assert.deepEqual(committedInput?.cancelUnsettledEffects?.effectTypes, [
        "harness-session.apply-model-selection",
        "harness-session.apply-thread-title",
        "harness-turn.start",
        "harness-turn.interrupt",
        "harness-turn.steer",
        "harness-turn.restart",
        "runtime-request.respond",
      ]);
      const events = committedInput?.events ?? [];
      assert.deepEqual(
        events.map((event) => [
          event.type,
          "status" in event.payload ? event.payload.status : null,
        ]),
        [
          ["run.updated", "cancelled"],
          ["run-attempt.updated", "cancelled"],
          ["node.updated", "cancelled"],
          ["harness-turn.updated", "cancelled"],
          ["message.updated", null],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "cancelled"],
          ["turn-item.updated", "completed"],
          ["harness-thread.updated", "idle"],
          ["harness-session.updated", "stopped"],
        ],
      );
      const messageEvent = events.find((event) => event.type === "message.updated");
      assert.isFalse(messageEvent?.type === "message.updated" && messageEvent.payload.streaming);
      const stoppedSession = events.find((event) => event.type === "harness-session.updated");
      assert.deepEqual(
        stoppedSession?.type === "harness-session.updated"
          ? stoppedSession.payload.extensionStatuses
          : undefined,
        [],
      );
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn-item.updated" && "streaming" in event.payload
            ? [[event.payload.type, event.payload.streaming]]
            : [],
        ),
        [
          ["assistant_message", false],
          ["reasoning", false],
          ["proposed_plan", false],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("cancels workflow members and child roots without run ids after restart", () => {
  const parentThreadId = ThreadId.make("thread_recovery_workflow_members");
  const childThreadId = ThreadId.make("thread_recovery_workflow_member_child");
  const memberId = NodeId.make("node_recovery_workflow_member");
  const childRootId = NodeId.make("node_recovery_workflow_member_root");
  const harnessInstanceId = HarnessInstanceId.make("claudeAgent");
  const driver = HarnessDriverKind.make("claudeAgent");
  const member = {
    id: memberId,
    threadId: parentThreadId,
    runId: null,
    origin: "harness_native",
    status: "running",
    driver,
    harnessInstanceId,
  };
  const parentProjection = {
    thread: { id: parentThreadId, harnessInstanceId },
    runs: [],
    attempts: [],
    nodes: [
      { id: memberId, threadId: parentThreadId, runId: null, kind: "subagent", status: "running" },
    ],
    subagents: [member],
    runtimeRequests: [],
    harnessSessions: [],
    harnessThreads: [],
    harnessTurns: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const childProjection = {
    ...parentProjection,
    thread: { id: childThreadId, harnessInstanceId },
    nodes: [
      {
        id: childRootId,
        threadId: childThreadId,
        runId: null,
        kind: "root_turn",
        status: "running",
      },
    ],
    subagents: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const committed: Array<Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]> = [];
  const layer = HarnessRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([parentThreadId, childThreadId]),
          getRuntimeRecoveryProjection: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          commitCommand: (input) => {
            committed.push(input);
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
    assert.deepEqual(
      committed.flatMap((command) =>
        command.events.map((event) => [
          command.threadId,
          event.type,
          "status" in event.payload ? event.payload.status : null,
        ]),
      ),
      [
        [parentThreadId, "subagent.updated", "cancelled"],
        [parentThreadId, "node.updated", "cancelled"],
        [childThreadId, "node.updated", "cancelled"],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "clears persisted pendingBackgroundTasks and terminalizes stale background items on settled runs",
  () => {
    const threadId = ThreadId.make("thread_recovery_background");
    const settledRunId = RunId.make("run_recovery_background_settled");
    const activeRunId = RunId.make("run_recovery_background_active");
    const activeAttemptId = RunAttemptId.make("attempt_recovery_background_active");
    const activeRootNodeId = NodeId.make("node_recovery_background_active");
    const idleHarnessThreadId = HarnessThreadId.make("harness_thread_recovery_background_idle");
    const activeHarnessThreadId = HarnessThreadId.make("harness_thread_recovery_background_active");
    const secondaryHarnessThreadId = HarnessThreadId.make(
      "harness_thread_recovery_background_secondary",
    );
    const harnessSessionId = HarnessSessionId.make("harness_session_recovery_background");
    const settledStaleItemId = TurnItemId.make("turn_item_recovery_background_stale");
    const activeRunItemId = TurnItemId.make("turn_item_recovery_background_active");
    const nullRunCommandItemId = TurnItemId.make("turn_item_recovery_background_null_run");
    const nullRunSubagentItemId = TurnItemId.make("turn_item_recovery_background_null_subagent");
    const claudeInstanceId = HarnessInstanceId.make("claude");
    const secondaryInstanceId = HarnessInstanceId.make("claude-secondary");
    const subagentInstanceId = HarnessInstanceId.make("claude-subagent");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      harnessSessions: [
        {
          id: harnessSessionId,
          driver: HarnessDriverKind.make("claude"),
          harnessInstanceId: claudeInstanceId,
          status: "ready",
        },
      ],
      harnessThreads: [
        {
          id: idleHarnessThreadId,
          driver: HarnessDriverKind.make("claude"),

          harnessInstanceId: claudeInstanceId,
          status: "idle",
          pendingBackgroundTasks: [{ taskId: "bg-settled", description: "sleep 30" }],
        },
        {
          id: activeHarnessThreadId,
          driver: HarnessDriverKind.make("claude"),
          harnessInstanceId: claudeInstanceId,
          status: "active",
          pendingBackgroundTasks: [{ taskId: "bg-active", description: "npm test" }],
        },
        {
          id: secondaryHarnessThreadId,
          driver: HarnessDriverKind.make("claude"),
          harnessInstanceId: secondaryInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      harnessTurns: [{ runAttemptId: activeAttemptId, status: "running" }],
      runs: [
        {
          id: settledRunId,
          status: "completed",
          harnessInstanceId: claudeInstanceId,
        },
        {
          id: activeRunId,
          status: "running",
          activeAttemptId,
          harnessInstanceId: claudeInstanceId,
        },
      ],
      attempts: [
        {
          id: activeAttemptId,
          runId: activeRunId,
          rootNodeId: activeRootNodeId,
          status: "running",
        },
      ],
      nodes: [{ id: activeRootNodeId, runId: activeRunId, status: "running" }],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: settledStaleItemId,
          runId: settledRunId,
          nodeId: null,
          harnessThreadId: idleHarnessThreadId,
          type: "command_execution",
          status: "running",
        },
        {
          id: activeRunItemId,
          runId: activeRunId,
          nodeId: activeRootNodeId,
          harnessThreadId: activeHarnessThreadId,
          type: "dynamic_tool",
          status: "running",
        },
        {
          id: nullRunCommandItemId,
          runId: null,
          nodeId: null,
          harnessThreadId: secondaryHarnessThreadId,
          type: "command_execution",
          status: "running",
        },
        {
          id: nullRunSubagentItemId,
          runId: null,
          nodeId: null,
          harnessThreadId: secondaryHarnessThreadId,
          type: "subagent",
          status: "running",
          harnessInstanceId: subagentInstanceId,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = HarnessRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 1);
      const events = committedInput?.events ?? [];

      const turnItemCancels = events.filter(
        (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
      );

      assert.equal(turnItemCancels.length, 4);
      assert.deepEqual(
        turnItemCancels
          .map((event) => event.type === "turn-item.updated" && event.payload.id)
          .sort(),
        [activeRunItemId, nullRunCommandItemId, nullRunSubagentItemId, settledStaleItemId].sort(),
      );

      const cancelById = (id: TurnItemId) =>
        turnItemCancels.find(
          (event) => event.type === "turn-item.updated" && event.payload.id === id,
        );
      assert.equal(cancelById(nullRunCommandItemId)?.harnessInstanceId, secondaryInstanceId);

      assert.notEqual(subagentInstanceId, secondaryInstanceId);
      assert.equal(cancelById(nullRunSubagentItemId)?.harnessInstanceId, subagentInstanceId);

      assert.equal(cancelById(settledStaleItemId)?.harnessInstanceId, claudeInstanceId);

      const harnessThreadEvents = events.filter((event) => event.type === "harness-thread.updated");

      assert.equal(harnessThreadEvents.length, 2);
      for (const event of harnessThreadEvents) {
        if (event.type !== "harness-thread.updated") continue;
        assert.deepEqual(event.payload.pendingBackgroundTasks ?? [], []);
      }
      const idleThreadEvent = harnessThreadEvents.find(
        (event) =>
          event.type === "harness-thread.updated" && event.payload.id === idleHarnessThreadId,
      );
      assert.equal(
        idleThreadEvent?.type === "harness-thread.updated" ? idleThreadEvent.payload.status : null,
        "idle",
      );
      const activeThreadEvent = harnessThreadEvents.find(
        (event) =>
          event.type === "harness-thread.updated" && event.payload.id === activeHarnessThreadId,
      );
      assert.equal(
        activeThreadEvent?.type === "harness-thread.updated"
          ? activeThreadEvent.payload.status
          : null,
        "idle",
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "terminalizes a leftover nonpersistent dynamic_tool on a settled run after process loss",
  () => {
    const threadId = ThreadId.make("thread_recovery_orphan_wait");
    const settledRunId = RunId.make("run_recovery_orphan_wait_settled");
    const harnessThreadId = HarnessThreadId.make("harness_thread_recovery_orphan_wait");
    const orphanWaitItemId = TurnItemId.make(
      "turn-item:provider:codex:native-item:exec-4669f3bb-78c9-4af1-b44e-daa340d2c538",
    );
    const persistentMonitorItemId = TurnItemId.make(
      "turn-item:provider:codex:native-item:exec-persistent-monitor",
    );
    const orphanWaitNodeId = NodeId.make("node_recovery_orphan_wait");
    const persistentMonitorNodeId = NodeId.make("node_recovery_persistent_monitor");
    const codexInstanceId = HarnessInstanceId.make("codex");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId, harnessInstanceId: codexInstanceId },
      runtimeRequests: [],
      harnessSessions: [],
      harnessThreads: [
        {
          id: harnessThreadId,
          driver: HarnessDriverKind.make("codex"),
          harnessInstanceId: codexInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      harnessTurns: [],
      runs: [{ id: settledRunId, status: "completed", harnessInstanceId: codexInstanceId }],
      attempts: [],
      nodes: [
        { id: orphanWaitNodeId, runId: settledRunId, status: "running", kind: "tool_call" },
        {
          id: persistentMonitorNodeId,
          runId: settledRunId,
          status: "running",
          kind: "tool_call",
        },
      ],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: orphanWaitItemId,
          runId: settledRunId,
          nodeId: orphanWaitNodeId,
          harnessThreadId,
          type: "dynamic_tool",
          status: "running",
          toolName: "xcode.xcode_thread_wait",
          input: {
            threadId:
              "thread:delegated-task:command%3Amcp%3Aaafffab1-e811-458a-ae83-558e542c61ff%3Adelegate-task%3Areview-mobile-reconnect-opus-20260815",
            timeoutMs: 30000,
          },
        },
        {
          id: persistentMonitorItemId,
          runId: settledRunId,
          nodeId: persistentMonitorNodeId,
          harnessThreadId,
          type: "dynamic_tool",
          status: "running",
          toolName: "grok.monitor",
          input: { persistent: true, command: "tail -f" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = HarnessRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 0);
      const turnItemCancels = (committedInput?.events ?? []).filter(
        (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
      );

      assert.equal(turnItemCancels.length, 2);
      assert.deepEqual(
        turnItemCancels
          .map((event) => event.type === "turn-item.updated" && event.payload.id)
          .sort(),
        [orphanWaitItemId, persistentMonitorItemId].sort(),
      );
      const nodeCancels = (committedInput?.events ?? []).filter(
        (event) => event.type === "node.updated" && event.payload.status === "cancelled",
      );
      assert.equal(nodeCancels.length, 2);
      assert.deepEqual(
        nodeCancels.map((event) => event.type === "node.updated" && event.payload.id).sort(),
        [orphanWaitNodeId, persistentMonitorNodeId].sort(),
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "terminalizes the linked subagent and node for a stale subagent item on a settled run",
  () => {
    const threadId = ThreadId.make("thread_recovery_subagent");
    const settledRunId = RunId.make("run_recovery_subagent_settled");
    const harnessThreadId = HarnessThreadId.make("harness_thread_recovery_subagent");
    const staleSubagentNodeId = NodeId.make("node_recovery_subagent_stale");
    const doneSubagentNodeId = NodeId.make("node_recovery_subagent_done");
    const staleItemId = TurnItemId.make("turn_item_recovery_subagent_stale");
    const doneItemId = TurnItemId.make("turn_item_recovery_subagent_done");
    const claudeInstanceId = HarnessInstanceId.make("claude");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: { id: threadId },
      runtimeRequests: [],
      harnessSessions: [],
      harnessThreads: [
        {
          id: harnessThreadId,
          driver: HarnessDriverKind.make("claude"),
          harnessInstanceId: claudeInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      harnessTurns: [],

      runs: [{ id: settledRunId, status: "completed", harnessInstanceId: claudeInstanceId }],
      attempts: [],
      nodes: [
        { id: staleSubagentNodeId, runId: settledRunId, status: "running" },
        { id: doneSubagentNodeId, runId: settledRunId, status: "completed" },
      ],
      subagents: [
        {
          id: staleSubagentNodeId,
          runId: settledRunId,
          origin: "harness_native",
          driver: HarnessDriverKind.make("claude"),
          harnessInstanceId: claudeInstanceId,
          status: "running",
        },
        {
          id: doneSubagentNodeId,
          runId: settledRunId,
          origin: "harness_native",
          driver: HarnessDriverKind.make("claude"),
          harnessInstanceId: claudeInstanceId,
          status: "completed",
          result: "done",
        },
      ],
      messages: [],
      turnItems: [
        {
          id: staleItemId,
          runId: settledRunId,
          nodeId: staleSubagentNodeId,
          harnessThreadId,
          type: "subagent",
          status: "running",
          subagentId: staleSubagentNodeId,
          harnessInstanceId: claudeInstanceId,
        },
        {
          id: doneItemId,
          runId: settledRunId,
          nodeId: doneSubagentNodeId,
          harnessThreadId,
          type: "subagent",
          status: "completed",
          subagentId: doneSubagentNodeId,
          harnessInstanceId: claudeInstanceId,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = HarnessRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
      const events = committedInput?.events ?? [];

      const turnItemCancels = events.filter(
        (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
      );
      assert.equal(turnItemCancels.length, 1);

      const subagentCancels = events.filter((event) => event.type === "subagent.updated");
      assert.equal(subagentCancels.length, 1);
      const subagentCancel = subagentCancels[0];
      assert.equal(
        subagentCancel?.type === "subagent.updated" ? subagentCancel.payload.id : null,
        staleSubagentNodeId,
      );
      assert.equal(
        subagentCancel?.type === "subagent.updated" ? subagentCancel.payload.status : null,
        "cancelled",
      );

      const nodeCancels = events.filter((event) => event.type === "node.updated");
      assert.equal(nodeCancels.length, 1);
      const nodeCancel = nodeCancels[0];
      assert.equal(
        nodeCancel?.type === "node.updated" ? nodeCancel.payload.id : null,
        staleSubagentNodeId,
      );

      assert.isFalse(
        events.some(
          (event) => event.type === "subagent.updated" && event.payload.id === doneSubagentNodeId,
        ),
      );
      assert.isFalse(
        events.some(
          (event) => event.type === "node.updated" && event.payload.id === doneSubagentNodeId,
        ),
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("leaves delegated tasks to their own child threads after process loss", () => {
  const threadId = ThreadId.make("thread_recovery_delegation");
  const settledRunId = RunId.make("run_recovery_delegation_settled");
  const runningRunId = RunId.make("run_recovery_delegation_running");
  const harnessThreadId = HarnessThreadId.make("harness_thread_recovery_delegation");
  const claudeInstanceId = HarnessInstanceId.make("claude");
  const driver = HarnessDriverKind.make("claude");
  const settledTaskId = NodeId.make("node_recovery_delegation_settled");
  const runningTaskId = NodeId.make("node_recovery_delegation_running");
  const nativeSubagentId = NodeId.make("node_recovery_native_subagent");
  const delegatedTask = (id: NodeId, runId: RunId) => ({
    id,
    runId,
    origin: "app_owned",
    childThreadId: ThreadId.make(`thread:delegated-task:${id}`),
    driver,
    harnessInstanceId: claudeInstanceId,
    status: "running",
  });
  const subagentItem = (subagentId: NodeId, runId: RunId, origin: string) => ({
    id: TurnItemId.make(`turn_item:${subagentId}`),
    runId,
    nodeId: subagentId,
    harnessThreadId,
    type: "subagent",
    status: "running",
    subagentId,
    origin,
    childThreadId:
      origin === "app_owned" ? ThreadId.make(`thread:delegated-task:${subagentId}`) : null,
    harnessInstanceId: claudeInstanceId,
    title: `subagent ${subagentId}`,
  });
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const projection = {
    thread: { id: threadId, harnessInstanceId: claudeInstanceId },
    runtimeRequests: [],
    harnessSessions: [],
    harnessThreads: [
      {
        id: harnessThreadId,
        driver,
        harnessInstanceId: claudeInstanceId,
        ownerNodeId: null,
        status: "idle",
        pendingBackgroundTasks: [],
      },
    ],
    harnessTurns: [
      { runAttemptId: RunAttemptId.make("attempt_recovery_delegation"), status: "running" },
    ],
    runs: [
      {
        id: settledRunId,
        ordinal: 1,
        status: "completed",
        harnessThreadId,
        harnessInstanceId: claudeInstanceId,
      },
      {
        id: runningRunId,
        ordinal: 2,
        status: "running",
        activeAttemptId: RunAttemptId.make("attempt_recovery_delegation"),
        harnessThreadId,
        harnessInstanceId: claudeInstanceId,
      },
    ],
    attempts: [],
    nodes: [
      { id: settledTaskId, runId: settledRunId, status: "running", kind: "subagent" },
      { id: runningTaskId, runId: runningRunId, status: "running", kind: "subagent" },
      { id: nativeSubagentId, runId: settledRunId, status: "running", kind: "subagent" },
    ],
    subagents: [
      delegatedTask(settledTaskId, settledRunId),
      delegatedTask(runningTaskId, runningRunId),
      {
        ...delegatedTask(nativeSubagentId, settledRunId),
        origin: "harness_native",
        childThreadId: null,
      },
    ],
    messages: [],
    turnItems: [
      subagentItem(settledTaskId, settledRunId, "app_owned"),
      subagentItem(runningTaskId, runningRunId, "app_owned"),
      subagentItem(nativeSubagentId, settledRunId, "harness_native"),
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = HarnessRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          getRuntimeRecoveryProjection: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          listByCommandId: () => Effect.succeed([]),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    yield* (yield* HarnessRuntimeRecovery.HarnessRuntimeRecoveryService).reconcile("startup");
    const events = committedInput?.events ?? [];
    const touched = events.flatMap((event) =>
      event.type === "turn-item.updated"
        ? event.payload.type === "subagent"
          ? [event.payload.subagentId]
          : []
        : event.type === "subagent.updated" || event.type === "node.updated"
          ? [event.payload.id]
          : [],
    );

    assert.isTrue(
      events.some(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runningRunId &&
          event.payload.status === "cancelled",
      ),
    );
    assert.notInclude(touched, settledTaskId);
    assert.notInclude(touched, runningTaskId);
    assert.include(touched, nativeSubagentId);

    const noted = events.flatMap((event) =>
      event.type === "run.background-work-cancelled"
        ? event.payload.restartCancelledBackgroundWork.map((work) => work.label)
        : [],
    );
    assert.deepEqual(noted, [`subagent ${nativeSubagentId}`]);
  }).pipe(Effect.provide(layer));
});
