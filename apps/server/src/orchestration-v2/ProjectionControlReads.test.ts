import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import * as HarnessTurnControlService from "./HarnessTurnControlService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as RunAdmission from "./RunAdmission.ts";

const threadId = ThreadId.make("thread:control-reads");
const harnessThreadId = HarnessThreadId.make("harness-thread:control-reads");
const harnessTurnId = HarnessTurnId.make("harness-turn:control-reads");
const harnessSessionId = HarnessSessionId.make("session:control-reads");
const attemptId = RunAttemptId.make("attempt:control-reads");
const runId = RunId.make("run:control-reads");
const messageId = MessageId.make("message:control-reads");
const requestId = RuntimeRequestId.make("request:control-reads");
const nodeId = NodeId.make("node:control-reads");
const harnessInstanceId = HarnessInstanceId.make("codex");
const driver = HarnessDriverKind.make("codex");
const modelSelection = { instanceId: harnessInstanceId, model: "gpt-6" };

function fixtureEvents(now: DateTime.Utc): ReadonlyArray<OrchestrationV2DomainEvent> {
  const common = { threadId, occurredAt: now };
  return [
    {
      ...common,
      id: EventId.make("control:thread"),
      type: "thread.created",
      payload: {
        id: threadId,
        projectId: ProjectId.make("project:control-reads"),
        title: "Control reads",
        harnessInstanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/workspace",
        activeHarnessThreadId: harnessThreadId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:harness-thread"),
      type: "harness-thread.updated",
      payload: {
        id: harnessThreadId,
        driver,
        harnessInstanceId,
        harnessSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-control-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:run"),
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        harnessInstanceId,
        modelSelection,
        harnessThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:attempt"),
      type: "run-attempt.created",
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        harnessInstanceId,
        harnessThreadId,
        harnessTurnId,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:turn"),
      type: "harness-turn.updated",
      payload: {
        id: harnessTurnId,
        harnessThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: "native-control-turn", strength: "strong" },
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:message"),
      type: "message.updated",
      payload: {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Use the smaller fix.",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:request"),
      type: "runtime-request.updated",
      payload: {
        id: requestId,
        nodeId,
        harnessTurnId,
        nativeRequestRef: null,
        kind: "command",
        status: "resolved",
        responseCapability: { type: "live", harnessSessionId },
        createdAt: now,
        resolvedAt: now,
      },
    },
  ];
}

const storageCases = [
  {
    storage: "sqlite" as const,
    storeLayer: ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    ),
  },
];

it.effect.each(storageCases)(
  "$storage: finds the active root turn without an attempt reverse link",
  ({ storeLayer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now).map((event) =>
        event.type === "run-attempt.created"
          ? { ...event, payload: { ...event.payload, harnessTurnId: null } }
          : event,
      );
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      const running = yield* store.getRunningTurnContext(threadId);
      assert.equal(running.harnessTurn?.id, harnessTurnId);
      const turnEvent = events.find((event) => event.type === "harness-turn.updated")!;
      yield* store.apply({
        ...turnEvent,
        payload: { ...turnEvent.payload, status: "completed", completedAt: now },
      });
      assert.isUndefined((yield* store.getRunningTurnContext(threadId)).harnessTurn);
    }).pipe(Effect.provide(storeLayer)),
);
it.effect.each(storageCases)(
  "$storage: controls and replies read only their exact durable targets",
  ({ storage, storeLayer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now);
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('message:unrelated-obsolete', ${threadId}, ${runId}, ${nodeId}, 'assistant', 0,
          ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":"transcript"}')`;
        assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
        const queryPlan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${nodeId}
            AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
        assert.isTrue(queryPlan.some((row) => row.detail.includes("turn_items_node_ordinal_idx")));
      }
      const running = yield* store.getRunningTurnContext(threadId);
      assert.equal(running.run?.id, runId);
      assert.equal(running.harnessThread?.id, harnessThreadId);
      assert.equal(running.harnessTurn?.id, harnessTurnId);
      const harnessContext = yield* store.getThreadHarnessContext(threadId, harnessInstanceId);
      assert.equal(harnessContext.thread.id, threadId);
      assert.deepEqual(
        harnessContext.harnessThreads.map((thread) => thread.id),
        [harnessThreadId],
      );
      const responseContext = yield* store.getRuntimeResponseContext(threadId, requestId);
      assert.equal(responseContext.request?.id, requestId);
      const target = { harnessThreadId, harnessTurnId, attemptId, messageId };
      const context = yield* store.getHarnessControlContext(threadId, target);
      assert.equal(context.harnessThread?.id, harnessThreadId);
      assert.equal(context.harnessTurn?.id, harnessTurnId);
      assert.equal(context.attempt?.id, attemptId);
      assert.equal(context.message?.text, "Use the smaller fix.");
      assert.equal(context.run?.id, runId);
      assert.equal((yield* store.getRuntimeRequest(threadId, requestId))?.status, "resolved");
      assert.isUndefined(
        yield* store.getRuntimeRequest(threadId, RuntimeRequestId.make("request:missing")),
      );
      const absent = yield* store.getHarnessControlContext(threadId, {
        harnessThreadId: HarnessThreadId.make("harness-thread:missing"),
        harnessTurnId: HarnessTurnId.make("harness-turn:missing"),
      });
      assert.isUndefined(absent.harnessThread);
      assert.isUndefined(absent.harnessTurn);
      const missingThread = yield* store
        .getRuntimeRequest(ThreadId.make("thread:missing"), requestId)
        .pipe(Effect.flip);
      assert.instanceOf(missingThread, ProjectionStore.ProjectionStoreThreadNotFoundError);

      const calls: string[] = [];
      const layerSessions = Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({
        get: () =>
          Effect.succeedSome({
            interruptTurn: () =>
              Effect.sync(() => {
                calls.push("interrupt");
              }),
            steerTurn: (input: {
              message: {
                text: string;
              };
              runId: RunId;
            }) =>
              Effect.sync(() => {
                assert.equal(input.runId, runId);
                calls.push(input.message.text);
              }),
            respondToRuntimeRequest: () =>
              Effect.sync(() => {
                calls.push("reply");
              }),
          } as never),
      });
      // Each pull is announced, so a second pull proves Stop judged the first event.
      const pulls = yield* Queue.unbounded<void>();
      const committed = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const layerEvents = Layer.mock(EventSink.EventSinkV2)({
        latestSequence: () => Effect.succeed(0),
        stream: () =>
          Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(committed))),
          ),
      });
      yield* Effect.gen(function* () {
        const control = yield* HarnessTurnControlService.HarnessTurnControlServiceV2;
        const reply = yield* RuntimeRequestService.RuntimeRequestServiceV2;
        const interrupt = control.interrupt({
          threadId,
          harnessThreadId,
          harnessTurnId,
          harnessSessionId,
        });
        // The provider never reports the turn settled, so Stop returns at the bound.
        const unconfirmed = yield* Effect.forkChild(interrupt);
        yield* Queue.take(pulls);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(unconfirmed);
        yield* control.steer({
          threadId,
          harnessThreadId,
          harnessTurnId,
          harnessSessionId,
          messageId,
        });
        yield* reply.respond({ threadId, harnessSessionId, requestId, decision: "accept" });
        assert.deepEqual(calls, ["interrupt", "Use the smaller fix.", "reply"]);
        const wrongSession = HarnessSessionId.make("session:wrong");
        assert.equal(
          (yield* Effect.exit(
            control.interrupt({
              threadId,
              harnessThreadId,
              harnessTurnId,
              harnessSessionId: wrongSession,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            reply.respond({
              threadId,
              harnessSessionId: wrongSession,
              requestId,
              decision: "accept",
            }),
          ))._tag,
          "Failure",
        );
        assert.lengthOf(calls, 3);
        const confirmed = yield* Effect.forkChild(interrupt);
        yield* Queue.take(pulls);
        const ingest = (sequence: number, event: OrchestrationV2DomainEvent) =>
          store
            .apply(event)
            .pipe(Effect.andThen(Queue.offer(committed, { sequence, commandId: null, event })));
        yield* ingest(1, {
          id: EventId.make("control:turn-completed"),
          type: "harness-turn.updated",
          threadId,
          occurredAt: now,
          payload: { ...context.harnessTurn!, status: "completed", completedAt: now },
        });
        // A settled provider turn is not enough; Stop waits for its attempt to finalize.
        yield* Queue.take(pulls);
        assert.isUndefined(confirmed.pollUnsafe());
        yield* ingest(2, {
          id: EventId.make("control:attempt-completed"),
          type: "run-attempt.updated",
          threadId,
          occurredAt: now,
          payload: { ...context.attempt!, status: "completed", completedAt: now },
        });
        yield* Fiber.join(confirmed);
        yield* interrupt;
        assert.deepEqual(calls, [
          "interrupt",
          "Use the smaller fix.",
          "reply",
          "interrupt",
          "interrupt",
        ]);
      }).pipe(
        Effect.provide(
          Layer.merge(HarnessTurnControlService.layer, RuntimeRequestService.layer).pipe(
            Layer.provide(RunAdmission.layerOrdinary),
            Layer.provide(
              Layer.mergeAll(layerSessions, layerEvents, McpAppModelContext.layerEmpty),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.merge(storeLayer, SqlitePersistence.layerMemory))),
);
