import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  McpDefinitionId,
  McpServerId,
  McpServerName,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HarnessReplayHarness from "../../testkit/HarnessReplayHarness.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import { CodexHarnessCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HarnessAdapterRegistry from "../orchestration-v2/HarnessAdapterRegistry.ts";
import * as HarnessSessionManager from "../orchestration-v2/HarnessSessionManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project-sign-in");
const threadId = ThreadId.make("thread-a");
const otherThreadId = ThreadId.make("thread-b");
const harnessThreadId = HarnessThreadId.make("harness-thread-a");
const harnessSessionId = HarnessSessionId.make("harness-session-a");
const claude = HarnessInstanceId.make("claudeAgent");
const driver = HarnessDriverKind.make("claudeAgent");
const modelSelection = { instanceId: claude, model: "claude-sonnet-4-6" };
const input = { threadId, harnessThreadId, server: McpServerName.make("logs") };

const makeSessionAdapter = (options: {
  readonly mcpSignIn?: HarnessAdapter.HarnessAdapterMcpSignIn;
}): HarnessAdapter.HarnessAdapter["Service"] => ({
  instanceId: claude,
  driver,
  getCapabilities: () => Effect.succeed(CodexHarnessCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (openInput) =>
    Effect.sync(() => {
      const unsupported = () => Effect.die("unused in McpSignIn.test");
      const runtime: HarnessAdapter.HarnessAdapterSessionRuntime = {
        instanceId: claude,
        driver,
        harnessSessionId: openInput.harnessSessionId,
        harnessSession: {
          id: openInput.harnessSessionId,
          driver,
          harnessInstanceId: claude,
          status: "ready",
          cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
          model: openInput.modelSelection.model,
          capabilities: CodexHarnessCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
        ensureThread: unsupported,
        resumeThread: unsupported,
        startTurn: unsupported,
        steerTurn: unsupported,
        interruptTurn: unsupported,
        respondToRuntimeRequest: unsupported,
        readThreadSnapshot: unsupported,
        rollbackThread: unsupported,
        forkThread: unsupported,
        ...(options.mcpSignIn === undefined ? {} : { mcpSignIn: options.mcpSignIn }),
      };
      return runtime;
    }),
});

const seedThread = Effect.fn("seedSignInThread")(function* (options: {
  readonly id: ThreadId;
  readonly harnessThreadId?: HarnessThreadId;
  readonly harnessSessionId?: HarnessSessionId;
  readonly runningRun?: boolean;
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply({
    id: EventId.make(`seed:thread:${options.id}`),
    type: "thread.created",
    threadId: options.id,
    occurredAt: now,
    payload: {
      id: options.id,
      projectId,
      title: options.id,
      harnessInstanceId: claude,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      activeHarnessThreadId: options.harnessThreadId ?? null,
      lineage: { rootThreadId: options.id, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  if (options.harnessThreadId !== undefined) {
    yield* projections.apply({
      id: EventId.make(`seed:harness-thread:${options.id}`),
      type: "harness-thread.updated",
      threadId: options.id,
      occurredAt: now,
      payload: {
        id: options.harnessThreadId,
        driver,
        harnessInstanceId: claude,
        harnessSessionId: options.harnessSessionId ?? null,
        appThreadId: options.id,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: `native:${options.id}`, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
  }
  if (options.runningRun) {
    const runId = RunId.make(`run:${options.id}`);
    const rootNodeId = NodeId.make(`node:${options.id}`);
    const attemptId = RunAttemptId.make(`attempt:${options.id}`);
    const turnId = HarnessTurnId.make(`turn:${options.id}`);
    yield* projections.apply({
      id: EventId.make(`seed:run:${options.id}`),
      type: "run.created",
      threadId: options.id,
      occurredAt: now,
      payload: {
        id: runId,
        threadId: options.id,
        ordinal: 1,
        harnessInstanceId: claude,
        modelSelection,
        harnessThreadId: options.harnessThreadId ?? null,
        userMessageId: MessageId.make(`msg:${options.id}`),
        rootNodeId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`seed:node:${options.id}`),
      type: "node.updated",
      threadId: options.id,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId: options.id,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        harnessThreadId: options.harnessThreadId ?? null,
        harnessTurnId: turnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
  }
});

const layerSettings = ServerSettings.ServerSettingsService.layerTest({
  harnessInstances: { [claude]: { driver, enabled: true } },
  dismissedMcpSignIns: ["logs", "docs"],
});

const layerCoreWith = (mcpSignIn?: HarnessAdapter.HarnessAdapterMcpSignIn) =>
  HarnessReplayHarness.layerWithRegistry(
    { name: "mcp-sign-in" },
    HarnessAdapterRegistry.layerFromAdapters([
      makeSessionAdapter(mcpSignIn === undefined ? {} : { mcpSignIn }),
    ]),
    {
      databaseLayer: SqlitePersistence.layerMemory,
      runEffectWorker: false,
      settings: { harnessInstances: { [claude]: { driver, enabled: true } } },
    },
  );

const callbackUrl = "http://127.0.0.1:4000/callback?code=c";

const signInWith = (mcpSignIn?: HarnessAdapter.HarnessAdapterMcpSignIn) => {
  const layerBase = Layer.mergeAll(
    layerCoreWith(mcpSignIn),
    layerSettings,
    McpHarnessSessions.layer,
  );
  return Layer.fresh(McpSignIn.layer).pipe(Layer.provideMerge(layerBase));
};

const openSession = Effect.gen(function* () {
  const harnessSessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
  yield* harnessSessions.open({
    threadId,
    harnessSessionId,
    modelSelection,
    runtimePolicy: {
      cwd: process.cwd(),
      runtimeMode: "full-access",
      interactionMode: "default",
    },
  });
});

it.effect("signs an agent's own server in through the session that reported it", () => {
  const native: Array<string> = [];
  return Effect.gen(function* () {
    const service = yield* McpSignIn.McpSignIn;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* seedThread({ id: threadId, harnessThreadId, harnessSessionId });

    // Signing in never starts a session of its own.
    const ended = yield* Effect.flip(service.start(input));
    assert.include(ended.detail, "The agent session has ended");

    yield* openSession;
    const started = yield* service.start(input);
    assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");
    assert.isNull(started.signedInAt);
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(native, ["start logs", `complete logs ${callbackUrl}`]);
    // A server that works again may ask again.
    assert.deepStrictEqual((yield* settings.getSettings).dismissedMcpSignIns, ["docs"]);
  }).pipe(
    Effect.provide(
      signInWith({
        start: ({ server }) =>
          Effect.sync(() => {
            native.push(`start ${server}`);
            return { authorizationUrl: "https://agent.example/authorize" };
          }),
        complete: ({ server, callbackUrl }) =>
          Effect.sync(() => void native.push(`complete ${server} ${callbackUrl}`)),
      }),
    ),
  );
});

it.effect("says when the agent can't sign servers in from X Code", () =>
  Effect.gen(function* () {
    const service = yield* McpSignIn.McpSignIn;
    yield* seedThread({ id: threadId, harnessThreadId, harnessSessionId });
    yield* openSession;
    const error = yield* Effect.flip(service.start(input));
    assert.include(error.detail, "can't sign MCP servers in");
  }).pipe(Effect.provide(signInWith())),
);

it.effect("asks once per thread for a server in Resources, and again when it refuses a call", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const core = yield* Effect.context<ProjectionStore.ProjectionStoreV2 | EventSink.EventSinkV2>();
    yield* seedThread({ id: threadId, harnessThreadId, runningRun: true });
    yield* seedThread({ id: otherThreadId });
    const asked = (id: ThreadId) =>
      projections
        .getThreadRecords(id, ["turnItems"], { turnItemTypes: ["system_notice"] })
        .pipe(
          Effect.map(
            ({ turnItems }) =>
              turnItems.filter(
                (item) => item.type === "system_notice" && item.mcpCatalogSignIn !== undefined,
              ).length,
          ),
        );
    const target = {
      server: "Tickets",
      projectId,
      logicalServerId: McpServerId.make("tickets"),
      transportDefinitionId: McpDefinitionId.make("definition"),
    };
    const announce = (id: ThreadId, refused: boolean, dismissedMcpSignIns: Array<string>) =>
      McpSignInNotices.McpSignInNotices.pipe(
        Effect.flatMap((notices) => notices.announceCatalog(id, target, refused)),
        Effect.provide(
          Layer.fresh(McpSignInNotices.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(core),
                ServerSettings.ServerSettingsService.layerTest({ dismissedMcpSignIns }),
                IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
              ),
            ),
          ),
        ),
      );
    yield* announce(threadId, false, ["tickets"]);
    assert.strictEqual(yield* asked(threadId), 0);
    // An agent's own server of the same name has a notice of its own to turn off.
    yield* announce(threadId, false, ["Tickets"]);
    yield* announce(threadId, false, []);
    assert.strictEqual(yield* asked(threadId), 1);
    // No turn runs there, so nobody waits for the server.
    yield* announce(otherThreadId, false, []);
    assert.strictEqual(yield* asked(otherThreadId), 0);
  }).pipe(Effect.provide(layerCoreWith())),
);
