import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthSessionId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  RunId,
  ScheduledTaskUpsertInput,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as HarnessRuntime from "../persistence/HarnessSessionRuntime.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Receipts from "../orchestration-v2/CommandReceiptStore.ts";
import * as Outbox from "../orchestration-v2/EffectOutbox.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedFolders from "../project/ManagedProjectFolders.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import { CodexHarnessCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";

const encodeFixtureJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const preservationIds = {
  project: ProjectId.make("preservation-project"),
  thread: ThreadId.make("preservation-thread"),
  fork: ThreadId.make("preservation-fork"),
  run: RunId.make("preservation-run"),
  node: NodeId.make("preservation-node"),
  session: HarnessSessionId.make("preservation-session"),
  harnessThread: HarnessThreadId.make("preservation-harness-thread"),
  scope: CheckpointScopeId.make("preservation-scope"),
  checkpoint: CheckpointId.make("preservation-checkpoint"),
  command: CommandId.make("preservation-conversation"),
  auth: AuthSessionId.make("preservation-auth"),
};
const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const iso = DateTime.formatIso(at);
const driver = HarnessDriverKind.make("codex");
const instanceId = HarnessInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const decodeScheduledTask = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

/** Read production schedules without admitting their registered work in this seed/read composition. */
const preservationScheduleLayer = ScheduledTasks.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeCrypto.layer,
      ManagedPolicy.layerTest(),
      Layer.succeed(
        Scheduler.Scheduler,
        Scheduler.Scheduler.of({
          register: Effect.fn("Scheduler.Scheduler.register")(() => Effect.void),
        }),
      ),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        // The schedule binds to the fixture's live thread.
        getThreadShell: () =>
          Effect.succeed({
            projectId: preservationIds.project,
            archivedAt: null,
            deletedAt: null,
          } as never),
      }),
      Layer.mock(ManagedFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/fixture-only",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
    ),
  ),
);

const preservationRepositoryLayer = Layer.mergeAll(
  HarnessRuntime.layer,
  AuthSessions.layer,
  Receipts.layer,
  Outbox.layer,
  preservationScheduleLayer,
);

export const preservationSeedLayer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer, ProjectStore.layer)),
  Layer.provideMerge(preservationRepositoryLayer),
  Layer.provide(NodeCrypto.layerDigest),
);

/**
 * Runs today's write path against a migration-66 database. Columns that path writes and the
 * database lacks exist only for the write, so the source keeps the migration-66 shape.
 */
const withLaterColumns = Effect.fn("upgradeFixture.withLaterColumns")(function* <A, E, R>(
  columns: ReadonlyArray<readonly [table: string, column: string, definition: string]>,
  write: Effect.Effect<A, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  const added: Array<readonly [string, string]> = [];
  for (const [table, column, definition] of columns) {
    const existing = yield* sql`SELECT 1 FROM pragma_table_info(${table}) WHERE name = ${column}`;
    if (existing.length > 0) continue;
    yield* sql.unsafe(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    added.push([table, column]);
  }
  const result = yield* write;
  for (const [table, column] of added)
    yield* sql.unsafe(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  return result;
});

export const seedUpgradePreservation = Effect.fn("upgradeFixture.seedPreservation")(function* (
  workspaceRoot: string,
) {
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  // The project command is committed like EventSink.commitProjectCommand does, except that its
  // projection row is written in the migration-66 shape: today's ProjectStore writes newer columns.
  const projectCommand: Receipts.ProjectCommandReceiptV2 = {
    commandId: CommandId.make("preservation-project-create"),
    projectId: preservationIds.project,
    commandType: "project.create",
    acceptedAt: at,
    resultSequence: 0,
    status: "accepted",
    error: null,
  };
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const receipts = yield* Receipts.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent(projectCommand);
      const event = yield* (yield* EventStore.EventStoreV2).appendProjectEvent({
        eventId: EventId.make("preservation-project-created"),
        aggregateKind: "project",
        aggregateId: preservationIds.project,
        occurredAt: iso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: preservationIds.project,
          title: "Saved workspace",
          workspaceRoot,
          defaultModelSelection: modelSelection,
          defaultThreadEnvMode: null,
          scripts: [],
          createdAt: iso,
          updatedAt: iso,
        },
      });
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, default_model_selection_json, default_thread_env_mode,
          auto_pull, favicon_path, project_icon_json, scripts_json, created_at, updated_at, deleted_at)
        VALUES (${preservationIds.project}, 'Saved workspace', ${workspaceRoot},
          ${encodeFixtureJson(modelSelection)}, NULL, 0, NULL, NULL, '[]', ${iso}, ${iso}, NULL)`;
      yield* receipts.upsert({ ...projectCommand, resultSequence: event.sequence });
    }),
  );
  const thread = {
    createdBy: "user" as const,
    creationSource: "web" as const,
    id: preservationIds.thread,
    projectId: preservationIds.project,
    title: "Saved conversation",
    harnessInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: "preservation",
    worktreePath: null,
    activeHarnessThreadId: preservationIds.harnessThread,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: preservationIds.thread,
    },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const run = {
    id: preservationIds.run,
    threadId: preservationIds.thread,
    ordinal: 1,
    harnessInstanceId: instanceId,
    modelSelection,
    harnessThreadId: preservationIds.harnessThread,
    userMessageId: MessageId.make("preservation-user"),
    rootNodeId: preservationIds.node,
    activeAttemptId: null,
    status: "completed" as const,
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: preservationIds.checkpoint,
    contextHandoffId: null,
  };
  const events: Array<OrchestrationV2DomainEvent> = [];
  const add = (event: OrchestrationV2DomainEvent) => events.push(event);
  const base = { threadId: preservationIds.thread, occurredAt: at };
  add({
    ...base,
    id: EventId.make("preservation-thread-created"),
    type: "thread.created",
    payload: thread,
  });
  add({ ...base, id: EventId.make("preservation-run-created"), type: "run.created", payload: run });
  for (const [ordinal, role, text] of [
    [1, "user", "Keep the saved request"],
    [2, "assistant", "Keep the saved answer"],
  ] as const) {
    const messageId = MessageId.make(`preservation-${role}`);
    add({
      ...base,
      id: EventId.make(`preservation-message-${role}`),
      type: "message.updated",
      payload: {
        createdBy: role === "user" ? "user" : "agent",
        creationSource: role === "user" ? "web" : "harness",
        id: messageId,
        threadId: preservationIds.thread,
        runId: preservationIds.run,
        nodeId: preservationIds.node,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    });
    add({
      ...base,
      id: EventId.make(`preservation-item-${role}`),
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make(`preservation-item-${role}`),
        threadId: preservationIds.thread,
        runId: preservationIds.run,
        nodeId: preservationIds.node,
        harnessThreadId: preservationIds.harnessThread,
        harnessTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: role,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        ...(role === "user"
          ? {
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              messageId,
              inputIntent: "turn_start",
              text,
              attachments: [],
            }
          : { type: "assistant_message", messageId, text, streaming: false }),
      },
    });
  }
  add({
    ...base,
    id: EventId.make("preservation-session-attached"),
    type: "harness-session.attached",
    payload: {
      id: preservationIds.session,
      driver,
      harnessInstanceId: instanceId,
      status: "ready",
      cwd: workspaceRoot,
      model: modelSelection.model,
      capabilities: CodexHarnessCapabilities,
      createdAt: at,
      updatedAt: at,
      lastError: null,
    },
  });
  add({
    ...base,
    id: EventId.make("preservation-harness-thread-updated"),
    type: "harness-thread.updated",
    payload: {
      id: preservationIds.harnessThread,
      driver,
      harnessInstanceId: instanceId,
      harnessSessionId: preservationIds.session,
      appThreadId: preservationIds.thread,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: "native-conversation", strength: "strong" },
      nativeConversationHeadRef: { driver, nativeId: "native-head", strength: "strong" },
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
    },
  });
  add({
    ...base,
    id: EventId.make("preservation-scope-created"),
    type: "checkpoint-scope.created",
    payload: {
      id: preservationIds.scope,
      threadId: preservationIds.thread,
      runId: preservationIds.run,
      nodeId: preservationIds.node,
      parentScopeId: null,
      harnessThreadId: preservationIds.harnessThread,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: workspaceRoot,
      createdAt: at,
    },
  });
  add({
    ...base,
    id: EventId.make("preservation-checkpoint-captured"),
    type: "checkpoint.captured",
    payload: {
      id: preservationIds.checkpoint,
      threadId: preservationIds.thread,
      scopeId: preservationIds.scope,
      runId: preservationIds.run,
      nodeId: preservationIds.node,
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("refs/xcode/preservation/1"),
      status: "ready",
      files: [],
      capturedAt: at,
    },
  });
  add({
    ...base,
    id: EventId.make("preservation-pr-linked"),
    type: "thread.pull-request-synced",
    payload: {
      ...thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "fixture/repository",
          number: 42,
          url: "https://github.com/fixture/repository/pull/42",
          source: "manual",
          linkedAt: iso,
          snapshot: null,
          stack: null,
        },
      ],
    },
  });
  yield* withLaterColumns(
    [
      ["orchestration_v2_projection_messages", "search_text", "TEXT"],
      [
        "orchestration_v2_projection_turn_items",
        "inline_work_output",
        "INTEGER NOT NULL DEFAULT 0",
      ],
      ["orchestration_v2_projection_threads", "fork_run_ids_json", "TEXT"],
    ],
    sink.commitCommand({
      commandId: preservationIds.command,
      threadId: preservationIds.thread,
      commandType: "fixture.conversation",
      acceptedAt: at,
      events,
      effects: [
        {
          id: "preservation-running",
          commandId: preservationIds.command,
          threadId: preservationIds.thread,
          request: { type: "harness-runtime.continue", sourceRunId: preservationIds.run },
        },
        {
          id: "preservation-pending",
          commandId: preservationIds.command,
          threadId: preservationIds.thread,
          request: { type: "harness-turn.start", runId: preservationIds.run },
        },
      ],
    }),
  );
  const outbox = yield* Outbox.EffectOutboxV2;
  yield* outbox.claimNext({ workerId: "previous-fixture-worker" });
  yield* withLaterColumns(
    [["orchestration_v2_projection_threads", "fork_run_ids_json", "TEXT"]],
    sink.commitCommand({
      commandId: CommandId.make("preservation-fork-create"),
      threadId: preservationIds.fork,
      commandType: "thread.fork",
      acceptedAt: at,
      effects: [],
      events: [
        {
          id: EventId.make("preservation-fork-created"),
          type: "thread.created",
          threadId: preservationIds.fork,
          occurredAt: at,
          payload: {
            ...thread,
            id: preservationIds.fork,
            title: "Saved fork",
            activeHarnessThreadId: null,
            lineage: {
              parentThreadId: preservationIds.thread,
              relationshipToParent: "fork",
              rootThreadId: preservationIds.thread,
            },
            forkedFrom: {
              type: "run",
              threadId: preservationIds.thread,
              runId: preservationIds.run,
            },
          },
        },
      ],
    }),
  );
  yield* (yield* HarnessRuntime.HarnessSessionRuntimeRepository).upsert({
    threadId: preservationIds.thread,
    harnessName: "codex",
    harnessInstanceId: instanceId,
    adapterKey: "codex",
    runtimeMode: "full-access",
    status: "stopped",
    lastSeenAt: iso,
    resumeCursor: { threadId: "native-conversation", lastNativeTurnId: "native-turn" },
    runtimePayload: { nativeThreadId: "native-conversation", cwd: workspaceRoot },
  });
  yield* withLaterColumns(
    [["auth_sessions", "proof_key_thumbprint", "TEXT"]],
    (yield* AuthSessions.AuthSessionRepository).create({
      sessionId: preservationIds.auth,
      subject: "fixture-client",
      scopes: ["orchestration:read", "orchestration:operate"],
      method: "browser-session-cookie",
      issuedAt: at,
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
      client: {
        label: "Fixture remote client",
        ipAddress: "127.0.0.1",
        userAgent: "fixture",
        deviceType: "desktop",
        os: "fixture-os",
        browser: null,
      },
    }),
  );
  const schedule = yield* decodeScheduledTask({
    id: "preservation-schedule",
    title: "Saved review",
    prompt: "Review the saved conversation",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: preservationIds.project,
    threadId: preservationIds.thread,
    workspaceStrategy: { type: "root" },
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  yield* withLaterColumns(
    [["scheduled_tasks", "thread_mode", "TEXT NOT NULL DEFAULT 'new_thread'"]],
    (yield* ScheduledTasks.ScheduledTaskService).upsert(schedule),
  );
});

/** These are the same decoders/readers used by clients and continuation recovery, not raw row hashes. */
export const readUpgradePreservation = Effect.fn("upgradeFixture.readPreservation")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const project = Option.getOrThrow(
    yield* (yield* ProjectStore.ProjectStoreV2).get(preservationIds.project),
  );
  return {
    project: {
      id: project.projectId,
      title: project.title,
      defaultModelSelection: project.defaultModelSelection,
    },
    conversation: yield* projections.getThreadProjection(preservationIds.thread),
    fork: yield* projections.getThread(preservationIds.fork),
    shell: yield* projections.getThreadShell(preservationIds.thread),
    pullRequests: yield* projections.getThreadsWithPullRequests(preservationIds.thread),
    history: yield* projections.getTimelinePage(preservationIds.thread, { limit: 20 }),
    runtime: Option.fromUndefinedOr(
      (yield* (yield* HarnessRuntime.HarnessSessionRuntimeRepository).list()).find(
        (entry) => entry.threadId === preservationIds.thread,
      ),
    ).pipe(Option.getOrThrow),
    effects: yield* (yield* Outbox.EffectOutboxV2).listByCommandId(preservationIds.command),
    receipt: Option.getOrThrow(
      yield* (yield* Receipts.CommandReceiptStoreV2).getByCommandId(preservationIds.command),
    ),
    auth: Option.getOrThrow(
      yield* (yield* AuthSessions.AuthSessionRepository).getById({
        sessionId: preservationIds.auth,
      }),
    ),
    schedules: (yield* (yield* ScheduledTasks.ScheduledTaskService).list()).tasks,
    events: yield* Stream.runCollect(
      (yield* EventStore.EventStoreV2).read({ threadId: preservationIds.thread }),
    ),
  };
});
