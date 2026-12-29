import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  CheckpointScopeId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  MessageId,
  NodeId,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";

import { layerNoTaskFolders } from "../../testkit/HarnessTurnStartFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as HarnessAuthService from "../harness/HarnessAuthService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import {
  layerRestoredWorktreeSetups,
  layerThreadWorktreeRestore,
  RestoredWorktreeSetupDrainError,
  RestoredWorktreeSetups,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexHarnessCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import * as HarnessTurnStart from "./HarnessTurnStartService.ts";
import * as InstructionDelivery from "./InstructionDelivery.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);
const layerIds = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));
const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const threadId = ThreadId.make("thread-owned-start");
const runId = RunId.make("run-owned-start");
const attemptId = RunAttemptId.make("attempt-owned-start");
const rootNodeId = NodeId.make("root-owned-start");
const projectId = ProjectId.make("project-owned-start");
const checkpointScopeId = CheckpointScopeId.make("scope-owned-start");
const messageId = MessageId.make("message-owned-start");
const harnessThreadId = HarnessThreadId.make("new-harness-thread");
const harnessSessionId = HarnessSessionId.make("new-harness-session");
const instanceId = HarnessInstanceId.make("codex-personal");
const previousTurnId = HarnessTurnId.make("previous-harness-turn");
const driver = HarnessDriverKind.make("codex");
const workspaceRoot = "/tmp/owned-start-project";

function initialProjection(input: {
  readonly worktreePath?: string;
  readonly manualContinuation?: boolean;
  readonly abandonedTurn?: boolean;
}): OrchestrationV2ThreadProjection {
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    harnessInstanceId: instanceId,
    modelSelection,
    harnessThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const attempt: OrchestrationV2ThreadProjection["attempts"][number] = {
    id: attemptId,
    runId,
    rootNodeId,
    attemptOrdinal: 1,
    harnessInstanceId: instanceId,
    harnessThreadId,
    harnessTurnId: null,
    reason: "initial",
    status: "pending",
    startedAt: null,
    completedAt: null,
  };
  const abandoned = {
    runId: RunId.make("previous-failed-run"),
    attemptId: RunAttemptId.make("previous-failed-attempt"),
    rootNodeId: NodeId.make("previous-root"),
  };
  return {
    thread: {
      id: threadId,
      projectId,
      createdBy: "user",
      creationSource: "web",
      title: "Owned start",
      harnessInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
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
    runs: [
      ...(input.abandonedTurn
        ? [
            {
              ...run,
              id: abandoned.runId,
              ordinal: 1,
              status: "failed" as const,
              rootNodeId: abandoned.rootNodeId,
              activeAttemptId: abandoned.attemptId,
              completedAt: now,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      ...(input.abandonedTurn
        ? [
            {
              ...attempt,
              id: abandoned.attemptId,
              runId: abandoned.runId,
              rootNodeId: abandoned.rootNodeId,
              status: "interrupted" as const,
              startedAt: now,
              completedAt: now,
            },
          ]
        : []),
      attempt,
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        harnessThreadId,
        harnessTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    harnessThreads: [
      {
        id: harnessThreadId,
        driver,
        harnessInstanceId: instanceId,
        harnessSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: input.abandonedTurn
          ? { driver, nativeId: "existing-native-conversation", strength: "strong" }
          : null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 2,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    harnessTurns: input.abandonedTurn
      ? [
          {
            id: previousTurnId,
            harnessThreadId,
            nodeId: abandoned.rootNodeId,
            runAttemptId: abandoned.attemptId,
            ordinal: 1,
            nativeTurnRef: null,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        ]
      : [],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        harnessThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: workspaceRoot,
        createdAt: now,
      },
    ],
    harnessSessions: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
}

const observedTurn = (
  nativeId: string,
  status: "running" | "completed",
): OrchestrationV2ThreadProjection["harnessTurns"][number] => ({
  id: HarnessTurnId.make(nativeId),
  harnessThreadId,
  nodeId: rootNodeId,
  runAttemptId: attemptId,
  ordinal: 1,
  nativeTurnRef: { driver, nativeId, strength: "strong" },
  status,
  startedAt: now,
  completedAt: status === "completed" ? now : null,
});

function makeStartHarness(input: {
  readonly manualContinuation?: boolean;
  readonly abandonedTurn?: boolean;
  readonly worktreePath?: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly closeAndDrain?: TerminalManager.TerminalManager["Service"]["closeAndDrain"];
  readonly restoredSetups?: RestoredWorktreeSetups["Service"];
  readonly admission?: RunAdmission.RunAdmission["Service"];
  readonly latestApplied?: InstructionDelivery.InstructionDelivery["Service"]["latestApplied"];
  readonly nativeStart?: HarnessAdapter.HarnessAdapterSessionRuntime["startTurn"];
  readonly nativeResume?: HarnessAdapter.HarnessAdapterSessionRuntime["resumeTurn"];
  readonly afterOpen?: Effect.Effect<void>;
  readonly afterRunningRead?: Effect.Effect<void>;
  readonly beforeNativeStart?: Effect.Effect<void>;
  readonly interruptNative?: HarnessAdapter.HarnessAdapterSessionRuntime["interruptTurn"];
}) {
  let projection = initialProjection(input);
  const interruptTurn = vi.fn<HarnessAdapter.HarnessAdapterSessionRuntime["interruptTurn"]>(
    (request) => {
      if (input.interruptNative !== undefined) return input.interruptNative(request);
      expect(request.harnessTurnId).toBe(previousTurnId);
      expect(request.harnessThread.id).toBe(harnessThreadId);
      return Effect.void;
    },
  );
  const nativeSession: HarnessAdapter.HarnessAdapterSessionRuntime = {
    instanceId,
    harnessSessionId,
    events: Stream.empty,
    driver,
    harnessSession: {
      id: harnessSessionId,
      driver,
      harnessInstanceId: instanceId,
      status: "ready",
      cwd: workspaceRoot,
      model: null,
      capabilities: CodexHarnessCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    ensureThread: () => Effect.succeed(projection.harnessThreads[0]!),
    startTurn: input.nativeStart ?? (() => Effect.void),
    ...(input.nativeResume === undefined ? {} : { resumeTurn: input.nativeResume }),
    interruptTurn,
    resumeThread: () => Effect.succeed(projection.harnessThreads[0]!),
    steerTurn: () => Effect.die("Unused steer"),
    respondToRuntimeRequest: () => Effect.die("Unused response"),
    readThreadSnapshot: () => Effect.die("Unused snapshot"),
    rollbackThread: () => Effect.die("Unused rollback"),
    forkThread: () => Effect.die("Unused fork"),
  };
  const open = vi.fn<
    () => ReturnType<HarnessSessionManager.HarnessSessionManagerV2["Service"]["open"]>
  >(() => Effect.as(input.afterOpen ?? Effect.void, nativeSession));
  const startRootRun = vi.fn<RunExecutionService.RunExecutionServiceV2["Service"]["startRootRun"]>(
    (start) => {
      const turn = {
        appThread: start.appThread,
        threadId,
        runId,
        runOrdinal: start.run.ordinal,
        harnessTurnOrdinal: start.harnessTurnOrdinal,
        attemptId: start.attemptId,
        rootNodeId,
        harnessThread: start.harnessThread,
        modelSelection: start.modelSelection,
        runtimePolicy: start.runtimePolicy,
      };
      return Effect.andThen(
        input.beforeNativeStart ?? Effect.void,
        start.resume
          ? start.session.resumeTurn!({ ...turn, messageId: start.message.messageId })
          : start.session.startTurn({ ...turn, message: start.message }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new RunExecutionService.RunExecutionStartError({
              commandId: start.commandId,
              runId,
              cause,
            }),
        ),
      );
    },
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events, activeAttemptId, expectedStatus }) =>
      Effect.sync(() => {
        const current = projection.runs.find((candidate) => candidate.id === runId);
        const committed =
          current?.activeAttemptId === activeAttemptId && current.status === expectedStatus;
        if (committed) {
          for (const event of events) {
            expect(isDomainEvent(event)).toBe(true);
            projection = ProjectionStore.applyToProjection(projection, event);
          }
        }
        return { committed, storedEvents: [] };
      }),
  );
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.die("Unused worktree"),
  );
  const closeAndDrain = vi.fn<TerminalManager.TerminalManager["Service"]["closeAndDrain"]>(
    input.closeAndDrain ?? (() => Effect.void),
  );
  const closeIdle = vi.fn<TerminalManager.TerminalManager["Service"]["closeIdle"]>(
    () => Effect.void,
  );
  const project = {
    title: "Owned",
    hasCustomTitle: false,
    workspaceRoot,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: DateTime.formatIso(now),
    updatedAt: DateTime.formatIso(now),
    deletedAt: null,
  };
  const layerWorkspace = layerThreadWorktreeRestore.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ ...project, id: projectId }),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
          findSavedWorktreeHead: () => Effect.succeed(null),
          repositoryRoot: () => Effect.succeed(null),
          createWorktree,
        }),
        layerNoTaskFolders,
      ),
    ),
  );
  const layer = HarnessTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(DelegateLaunches.DelegateLaunches)({ finish: () => Effect.void }),
        BackgroundCompactionService.layer,
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events }) =>
            Effect.sync(() => {
              for (const event of events) {
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        layerIds,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        input.restoredSetups === undefined
          ? layerRestoredWorktreeSetups
          : Layer.succeed(RestoredWorktreeSetups, input.restoredSetups),
        Layer.mock(TerminalManager.TerminalManager)({ closeAndDrain, closeIdle }),
        Layer.mock(InstructionDelivery.InstructionDelivery)({
          prepare: () => Effect.void,
          recordApplied: () => Effect.void,
          query: () => Effect.undefined,
          ...(input.latestApplied === undefined ? {} : { latestApplied: input.latestApplied }),
        }),
        input.admission === undefined
          ? RunAdmission.layerOrdinary
          : Layer.succeed(RunAdmission.RunAdmission, input.admission),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedSome({ ...project, projectId }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () => Effect.succeed(projection),
          getTurnStartContext: () =>
            Effect.succeed({
              ...projection,
              omittedCompletedRuns: false,
              hasConversation: true,
              routableSubagents: [],
            }),
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems: () => Effect.succeed([]),
          getRun: (_threadId, id) =>
            Effect.suspend(() =>
              projection.runs.some((run) => run.status === "running")
                ? (input.afterRunningRead ?? Effect.void)
                : Effect.void,
            ).pipe(Effect.map(() => projection.runs.find((candidate) => candidate.id === id))),
          getTurnStartHistory: () => Effect.succeed([]),
        }),
        Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({
          open,
          get: () => Effect.succeedSome(nativeSession),
          isLive: () => Effect.succeed(true),
          holdForTurnStart: (_input, effect) => effect,
        }),
        Layer.mock(HarnessAuthService.HarnessAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: ({ thread }) =>
            Effect.succeed({
              cwd: thread.worktreePath ?? workspaceRoot,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
            }),
        }),
      ).pipe(Layer.provideMerge(layerWorkspace)),
    ),
  );
  const run = (willRetry: boolean) =>
    Effect.gen(function* () {
      yield* (yield* HarnessTurnStart.HarnessTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry,
      });
    }).pipe(Effect.provide(layer));
  return {
    projection: () => projection,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    createWorktree,
    closeAndDrain,
    closeIdle,
    open,
    writeIfRunCurrent,
    startRootRun,
    interruptTurn,
    start: run(false),
    startWithRetry: run(true),
  };
}

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "xcode-owned-start-" }).pipe(
  Layer.provideMerge(layerNode),
  Layer.provideMerge(layerRestoredWorktreeSetups),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const uncertainDrain: TerminalManager.TerminalManager["Service"]["closeAndDrain"] = (input) =>
  Effect.fail(
    new TerminalManager.TerminalDrainError({
      threadId: input.threadId,
      terminalId: input.terminalId,
      reason: "owned-processes-uncertain",
    }),
  );

const makeRestoredSetup = Effect.fn("test.makeRestoredSetup")(function* (options: {
  readonly owned: boolean;
  readonly async?: boolean;
  readonly completion?: Effect.Effect<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>;
  readonly failAfterAllocation?: ProjectSetupScriptRunner.ProjectSetupScriptUnsupportedShellError;
  readonly closeAndDrain?: TerminalManager.TerminalManager["Service"]["closeAndDrain"];
  readonly beforeRecreate?: Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const setups = yield* RestoredWorktreeSetups;
  const { worktreesDir } = yield* ServerConfig.ServerConfig;
  const worktreePath = path.join(worktreesDir, "project", "restore");
  const setupStarted = yield* Deferred.make<void>();
  const runSetup = vi.fn<
    ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"]
  >((setupInput) =>
    Effect.gen(function* () {
      yield* (
        setupInput.onTerminalAllocated?.("setup-test", {
          threadId: setupInput.threadId,
          terminalId: "setup-test",
        }) ?? Effect.void
      );
      yield* Deferred.succeed(setupStarted, undefined);
      if (options.failAfterAllocation !== undefined) return yield* options.failAfterAllocation;
      return {
        status: "started",
        scriptId: "setup",
        scriptName: "Setup",
        scriptCommand: "setup",
        terminalId: "setup-test",
        cwd: worktreePath,
        async: options.async ?? false,
        completion: options.completion ?? Effect.never,
      } as const;
    }),
  );
  const harness = makeStartHarness({
    worktreePath,
    runSetup,
    restoredSetups: setups,
    ...(options.closeAndDrain === undefined ? {} : { closeAndDrain: options.closeAndDrain }),
    ...(options.owned ? { admission: ownedStartAdmission().service } : {}),
  });
  harness.createWorktree.mockImplementation(() =>
    (options.beforeRecreate ?? Effect.void).pipe(
      Effect.andThen(
        fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true }),
      ),
      Effect.as({ worktree: { path: worktreePath, refName: "feature/restore" } }),
      Effect.orDie,
    ),
  );
  return { harness, runSetup, setupStarted, setups, threadId: harness.projection().thread.id };
});

function ownedStartAdmission() {
  const owner: RunAdmission.AdmittedOwner = {
    projectId,
    bindingId: "binding",
    rootId: "root",
    generation: 1,
    fence: 1,
    threadId,
    runId,
    runAttemptId: attemptId,
    expiresAt: "2099-01-01T00:00:00.000Z",
    configuration: {
      harnessInstanceId: instanceId,
      model: "gpt-5.4",
      instructionsHash: "admitted-hash",
      instructionSnapshot: {
        configurationHash: "admitted-config",
        resourceRevision: "admitted-resources",
        memoryEpoch: 0,
        roleInstructions: "Use the admitted role",
        toolIds: [],
        skillIds: [],
      },
      toolIds: [],
      skillIds: [],
      runtimeVersion: "admitted-runtime",
      maxTokens: 1000,
      maxDurationMs: 10000,
      paidFallback: false,
    },
  };
  let result: RunAdmission.AdmissionResult = { _tag: "admitted", owner };
  const check = vi.fn(() => Effect.sync(() => result));
  const reconcileNative = vi.fn<RunAdmission.RunAdmission["Service"]["reconcileNative"]>(() =>
    Effect.sync(() => result),
  );
  const commit = vi.fn(() => Effect.die("Startup must not renew admission."));
  const service = RunAdmission.RunAdmission.of({
    check,
    reconcileNative,
    commit,
    deadline: () => Effect.succeed({ _tag: "stale" }),
    validateDeadlineStop: () => Effect.succeed(false),
    observeNativeTurn: () => Effect.succeed({ stop: false, cancelControlIds: [] }),
    settle: () => Effect.succeed([]),
    committedPublication: () => Effect.succeed(Effect.void),
  });
  return {
    owner,
    service,
    check,
    reconcileNative,
    commit,
    set: (next: RunAdmission.AdmissionResult) => {
      result = next;
    },
  };
}

it.effect("a Stop during a non-Work restored setup keeps upstream's terminal handling", () =>
  Effect.gen(function* () {
    const { harness, runSetup, setupStarted, setups, threadId } = yield* makeRestoredSetup({
      owned: false,
      closeAndDrain: uncertainDrain,
    });
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(setupStarted);
    expect(yield* setups.active(threadId)).toBe(false);
    yield* Fiber.interrupt(startup);
    const exit = yield* Fiber.await(startup);

    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(runSetup.mock.calls[0]?.[0]).not.toHaveProperty("retainTerminalForDrain");
    expect(runSetup.mock.calls[0]?.[0]).not.toHaveProperty("onTerminalAllocated");
    expect(harness.closeAndDrain).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "an unsupported shell after allocation still fails the start visibly (owned=%s)",
  (owned) =>
    Effect.gen(function* () {
      const { harness, setups, threadId } = yield* makeRestoredSetup({
        owned,
        failAfterAllocation: new ProjectSetupScriptRunner.ProjectSetupScriptUnsupportedShellError({
          shell: "cmd.exe",
        }),
        closeAndDrain: uncertainDrain,
      });
      yield* harness.start;

      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", title: "Couldn't set up restored workspace" },
      ]);
      expect(harness.closeAndDrain).toHaveBeenCalledTimes(owned ? 1 : 0);
      // An unproven drain keeps a Work-owned setup visible to Work's stop.
      expect(yield* setups.active(threadId)).toBe(owned);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { drain: "proven", active: false },
  { drain: "uncertain", active: true },
] as const)("a Stop during a Work-owned restored setup drains it ($drain)", (input) =>
  Effect.gen(function* () {
    let drained = false;
    const { harness, runSetup, setupStarted, setups, threadId } = yield* makeRestoredSetup({
      owned: true,
      closeAndDrain:
        input.drain === "proven"
          ? () =>
              Effect.yieldNow.pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    drained = true;
                  }),
                ),
              )
          : uncertainDrain,
    });
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(setupStarted);
    expect(yield* setups.active(threadId)).toBe(true);
    yield* Fiber.interrupt(startup);
    const exit = yield* Fiber.await(startup);

    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(runSetup).toHaveBeenCalledWith(
      expect.objectContaining({ retainTerminalForDrain: true }),
    );
    expect(harness.closeAndDrain).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        terminalId: "setup-test",
        capture: { threadId, terminalId: "setup-test" },
      }),
    );
    expect(drained).toBe(input.drain === "proven");
    expect(yield* setups.active(threadId)).toBe(input.active);
    expect(harness.open).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a Work-owned setup is registered before its worktree is recreated", () =>
  Effect.gen(function* () {
    const recreating = yield* Deferred.make<void>();
    const { harness, runSetup, setups, threadId } = yield* makeRestoredSetup({
      owned: true,
      beforeRecreate: Deferred.succeed(recreating, undefined).pipe(Effect.andThen(Effect.never)),
    });
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(recreating);
    expect(yield* setups.active(threadId)).toBe(true);
    yield* Fiber.interrupt(startup);

    expect(runSetup).not.toHaveBeenCalled();
    expect(harness.closeAndDrain).not.toHaveBeenCalled();
    expect(yield* setups.active(threadId)).toBe(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "a Work-owned setup stays registered after the turn starts until drained (async=%s)",
  (async) =>
    Effect.gen(function* () {
      const { harness, setups, threadId } = yield* makeRestoredSetup({
        owned: true,
        async,
        completion: async ? Effect.never : Effect.succeed({ exitCode: 0, durationMs: 0 }),
      });
      yield* harness.start;

      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.closeIdle).not.toHaveBeenCalled();
      expect(harness.closeAndDrain).not.toHaveBeenCalled();
      expect(yield* setups.active(threadId)).toBe(true);

      yield* setups.drainThread(threadId);
      expect(harness.closeAndDrain).toHaveBeenCalledOnce();
      expect(yield* setups.active(threadId)).toBe(false);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a failed admission check on a worktree thread still identifies the attempt", () =>
  Effect.gen(function* () {
    const harness = makeStartHarness({
      worktreePath: "/tmp/native-account-worktree",
      admission: RunAdmission.RunAdmission.of({
        ...ownedStartAdmission().service,
        check: () =>
          Effect.fail(new RunAdmission.RunAdmissionError({ operation: "check", cause: "sql" })),
      }),
    });
    const error = yield* Effect.flip(harness.start);
    expect(error).toMatchObject({
      _tag: "HarnessTurnStartError",
      attemptId: attemptId,
      rootNodeId: harness.projection().runs.at(-1)?.rootNodeId,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("restored setup registrations follow their terminal", () =>
  Effect.gen(function* () {
    const setups = yield* RestoredWorktreeSetups;
    const threadId = ThreadId.make("thread-restored-registry");
    const unallocated = yield* setups.track(threadId);
    yield* setups.drainThread(threadId);
    expect(yield* setups.active(threadId)).toBe(true);
    yield* unallocated.release;
    expect(yield* setups.active(threadId)).toBe(false);

    const failing = yield* setups.track(threadId);
    yield* failing.attach(
      Effect.fail(new RestoredWorktreeSetupDrainError({ threadId, cause: "uncertain" })),
    );
    yield* failing.release;
    expect((yield* Effect.exit(setups.drainThread(threadId)))._tag).toBe("Failure");
    expect(yield* setups.active(threadId)).toBe(true);
  }).pipe(Effect.provide(layerRestoredWorktreeSetups)),
);

it.effect.each(["denied", "expired"] as const)(
  "rejects %s owned starts before session preparation",
  (kind) =>
    Effect.gen(function* () {
      const admission = ownedStartAdmission();
      admission.set(
        kind === "denied"
          ? { _tag: "denied", reason: "archived" }
          : { _tag: "expired", owner: admission.owner },
      );
      const nativeStart = vi.fn(() => Effect.void);
      const harness = makeStartHarness({
        admission: admission.service,
        nativeStart,
      });
      expect(yield* Effect.flip(harness.start)).toMatchObject({ cause: { cause: kind } });
      expect(harness.open).not.toHaveBeenCalled();
      expect(nativeStart).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
);

it.effect("rechecks ownership after recovering an abandoned native turn", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const harness = makeStartHarness({
      admission: admission.service,
      abandonedTurn: true,
    });
    const interrupt = harness.interruptTurn.getMockImplementation()!;
    harness.interruptTurn.mockImplementation((request) =>
      interrupt(request).pipe(
        Effect.andThen(
          Effect.sync(() => admission.set({ _tag: "denied", reason: "grant revoked" })),
        ),
        Effect.as(undefined),
      ),
    );

    expect(yield* Effect.flip(harness.start)).toMatchObject({ cause: { cause: "denied" } });
    expect(harness.interruptTurn).toHaveBeenCalledOnce();
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rechecks revocation after awaited session preparation", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const nativeStart = vi.fn(() => Effect.void);
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart,
      afterOpen: Effect.sync(() => admission.set({ _tag: "denied", reason: "grant revoked" })),
    });
    expect(yield* Effect.flip(harness.start)).toMatchObject({ cause: { cause: "denied" } });
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(nativeStart).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "rechecks ownership at the actual native start after execution handoff (resume=%s)",
  (manualContinuation) =>
    Effect.gen(function* () {
      const admission = ownedStartAdmission();
      const nativeStart = vi.fn(() => Effect.void);
      const harness = makeStartHarness({
        admission: admission.service,
        nativeStart,
        manualContinuation,
        nativeResume: () => nativeStart(),
        beforeNativeStart: Effect.sync(() => admission.set({ _tag: "ordinary" })),
      });
      expect((yield* Effect.exit(harness.start))._tag).toBe("Success");
      expect(harness.startRootRun).toHaveBeenCalledOnce();
      expect(nativeStart).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
);

it.effect("retains uncertainty when expiry races native acceptance", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const entered = yield* Deferred.make<void>();
    const accept = yield* Deferred.make<void>();
    const nativeStart = vi.fn(() =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(accept))),
    );
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart,
    });
    const fiber = yield* harness.start.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    admission.set({ _tag: "expired", owner: admission.owner });
    yield* Deferred.succeed(accept, undefined);
    expect((yield* Fiber.await(fiber))._tag).toBe("Success");
    expect(admission.reconcileNative).toHaveBeenLastCalledWith(
      expect.objectContaining({ accepted: true, uncertain: true }),
    );
    expect(nativeStart).toHaveBeenCalledOnce();
    expect(admission.commit).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records uncertain native failure without renewing admission on retry", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const nativeStart = vi.fn(() =>
      Effect.fail(
        new HarnessAdapter.HarnessAdapterTurnStartError({
          driver,
          threadId: admission.owner.threadId,
          harnessThreadId,
          runId: admission.owner.runId!,
          cause: "Transport lost after write",
        }),
      ),
    );
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart,
    });
    expect((yield* Effect.exit(harness.startWithRetry))._tag).toBe("Success");
    expect(admission.reconcileNative).toHaveBeenLastCalledWith(
      expect.objectContaining({ accepted: false, uncertain: true }),
    );
    expect(admission.commit).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects a changed provider route while keeping the admitted snapshot", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    admission.set({
      _tag: "admitted",
      owner: {
        ...admission.owner,
        configuration: { ...admission.owner.configuration, model: "future-model" },
      },
    });
    const nativeStart = vi.fn(() => Effect.void);
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart,
    });
    expect(yield* Effect.flip(harness.start)).toMatchObject({
      cause: { cause: "Admitted provider route does not match the run." },
    });
    expect(harness.open).not.toHaveBeenCalled();
    expect(nativeStart).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "reads the previous instruction delivery only when the provider asks, failing=%s",
  (failing) =>
    Effect.gen(function* () {
      const admission = ownedStartAdmission();
      const proof = {
        nativeThreadId: "native-thread",
        nativeTurnId: "native-turn",
        snapshot: admission.owner.configuration.instructionSnapshot!,
      };
      const latestApplied = vi.fn<
        InstructionDelivery.InstructionDelivery["Service"]["latestApplied"]
      >(() =>
        failing
          ? Effect.fail(new InstructionDelivery.InstructionDeliveryError({ cause: "unreadable" }))
          : Effect.succeed(proof),
      );
      const started: Array<HarnessAdapter.HarnessAdapterTurnInput> = [];
      const harness = makeStartHarness({
        admission: admission.service,
        latestApplied,
        nativeStart: (turn) => Effect.sync(() => void started.push(turn)),
      });
      yield* harness.start;
      expect(latestApplied).not.toHaveBeenCalled();
      const turn = started[0]!;
      expect(yield* turn.previousInstructionDelivery!).toEqual(failing ? undefined : proof);
      expect(latestApplied).toHaveBeenCalledWith({
        threadId: turn.threadId,
        harnessThread: turn.harnessThread,
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("starts admitted configuration without preparing a fresh admission", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const nativeStart = vi.fn(() => Effect.void);
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart,
    });
    yield* harness.start;
    expect(nativeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: { instanceId: "codex-personal", model: "gpt-5.4" },
      }),
    );
    expect(admission.commit).not.toHaveBeenCalled();
    expect(admission.reconcileNative).toHaveBeenCalledWith(
      expect.objectContaining({ accepted: true, uncertain: false }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("interrupts a recorded turn when cancellation races native acceptance", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const interruptNative = vi.fn(() => Effect.void);
    const harness = makeStartHarness({
      admission: admission.service,
      interruptNative,
      nativeStart: () =>
        Effect.sync(() => {
          const projection = harness.projection();
          harness.setProjection({
            ...projection,
            runs: projection.runs.map((run) => ({ ...run, status: "interrupted" })),
            harnessTurns: [
              ...projection.harnessTurns,
              observedTurn("late-accepted-turn", "running"),
            ],
          });
        }),
    });
    expect((yield* Effect.exit(harness.start))._tag).toBe("Success");
    expect(interruptNative).toHaveBeenCalledWith(
      expect.objectContaining({ harnessTurnId: "late-accepted-turn" }),
    );
    expect(admission.reconcileNative).toHaveBeenLastCalledWith(
      expect.objectContaining({ accepted: true, uncertain: true }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("retains uncertainty when the start effect is cancelled before acceptance is known", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const entered = yield* Deferred.make<void>();
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    const fiber = yield* harness.start.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    expect(admission.reconcileNative).toHaveBeenLastCalledWith(
      expect.objectContaining({ accepted: false, uncertain: true }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rechecks authority after the final awaited run-status read", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const nativeStart = vi.fn(() => Effect.void);
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart,
      afterRunningRead: Effect.sync(() =>
        admission.set({ _tag: "denied", reason: "revoked during status read" }),
      ),
    });
    expect((yield* Effect.exit(harness.start))._tag).toBe("Success");
    expect(nativeStart).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("retains the reservation throughout pending native invocation", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const entered = yield* Deferred.make<void>();
    const accept = yield* Deferred.make<void>();
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart: () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(accept))),
    });
    const fiber = yield* harness.start.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    expect(admission.reconcileNative).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accepted: false,
        uncertain: true,
        runAttemptId: attemptId,
      }),
    );
    yield* Deferred.succeed(accept, undefined);
    yield* Fiber.join(fiber);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps exact native terminal proof when ingestion finishes before native return", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    const entered = yield* Deferred.make<void>();
    const returnNative = yield* Deferred.make<void>();
    const interruptNative = vi.fn(() => Effect.void);
    const harness = makeStartHarness({
      admission: admission.service,
      interruptNative,
      nativeStart: () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(returnNative))),
    });
    const fiber = yield* harness.start.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    expect(admission.reconcileNative).toHaveBeenLastCalledWith(
      expect.objectContaining({ accepted: false, uncertain: true }),
    );
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      runs: projection.runs.map((run) => ({ ...run, status: "completed" })),
      harnessTurns: [
        ...projection.harnessTurns,
        observedTurn("native-terminal-before-return", "completed"),
      ],
    });
    admission.set({ _tag: "denied", reason: "native proven terminal" });
    const callsAtTerminal = admission.reconcileNative.mock.calls.length;
    yield* Deferred.succeed(returnNative, undefined);
    yield* Fiber.join(fiber);
    expect(admission.reconcileNative).toHaveBeenCalledTimes(callsAtTerminal);
    expect(interruptNative).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps a native turn that settles after return but before the final authority check",
  () =>
    Effect.gen(function* () {
      const admission = ownedStartAdmission();
      let returned = false;
      let callsAtTerminal: number | undefined;
      const interruptNative = vi.fn(() => Effect.void);
      const harness = makeStartHarness({
        admission: admission.service,
        interruptNative,
        nativeStart: () =>
          Effect.sync(() => {
            returned = true;
          }),
        // Ingestion lands between the post-return status read and the authority recheck, and the
        // settled run's memory capture is what makes authority deny.
        afterRunningRead: Effect.suspend(() => {
          if (!returned) return Effect.void;
          callsAtTerminal = admission.reconcileNative.mock.calls.length;
          const projection = harness.projection();
          harness.setProjection({
            ...projection,
            runs: projection.runs.map((run) => ({ ...run, status: "completed" })),
            harnessTurns: [
              ...projection.harnessTurns,
              observedTurn("native-terminal-after-return", "completed"),
            ],
          });
          return Effect.sync(() => admission.set({ _tag: "denied", reason: "memory changed" }));
        }),
      });
      expect((yield* Effect.exit(harness.start))._tag).toBe("Success");
      expect(callsAtTerminal).toBeDefined();
      expect(admission.reconcileNative).toHaveBeenCalledTimes(callsAtTerminal!);
      expect(interruptNative).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
);

it.effect("clears pending uncertainty when authority denies before native invocation", () =>
  Effect.gen(function* () {
    const admission = ownedStartAdmission();
    admission.reconcileNative.mockImplementation(() =>
      Effect.succeed({ _tag: "denied", reason: "revoked before invocation" }),
    );
    const nativeStart = vi.fn(() => Effect.void);
    const harness = makeStartHarness({
      admission: admission.service,
      nativeStart,
    });
    expect((yield* Effect.exit(harness.start))._tag).toBe("Success");
    expect(nativeStart).not.toHaveBeenCalled();
    expect(admission.reconcileNative).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accepted: false,
        uncertain: false,
        runAttemptId: attemptId,
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a captured runtime's turn-start batch after native replacement", () =>
  Effect.gen(function* () {
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const nativeStart = vi.fn(() => Effect.void);
    const harness = makeStartHarness({ nativeStart });
    const initial = harness.projection();
    const native = yield* harness.open();
    const captured = {
      ...native,
      harnessSession: { ...native.harnessSession, instructionRuntimeId: "old-runtime" },
      ensureThread: () =>
        Deferred.succeed(paused, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as(initial.harnessThreads[0]!),
        ),
    };
    harness.open.mockImplementation(() => Effect.succeed(captured));
    const stores = Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ).pipe(Layer.provide(SqlitePersistence.layerMemory));
    const sinkLayer = EventSink.layer.pipe(
      Layer.provide(Layer.mergeAll(stores, SqlitePersistence.layerMemory)),
    );
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = initial.thread.id;
      const harnessSessionId = captured.harnessSessionId;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: initial.thread,
          },
        ],
      });
      yield* sink.write({
        advanceHarnessSessionRuntime: harnessSessionId,
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: initial.runs[0]!,
          },
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "harness-session.attached",
            threadId,
            occurredAt: now,
            payload: captured.harnessSession,
          },
        ],
      });
      harness.writeIfRunCurrent.mockImplementation((input) =>
        sink.writeIfRunCurrent(input).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (result.committed)
                for (const event of input.events)
                  harness.setProjection(
                    ProjectionStore.applyToProjection(harness.projection(), event),
                  );
            }),
          ),
          Effect.map((result) => ({ committed: result.committed, storedEvents: [] })),
        ),
      );
      const starting = yield* harness.start.pipe(Effect.forkChild);
      yield* Deferred.await(paused);
      yield* sink.write({
        advanceHarnessSessionRuntime: harnessSessionId,
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "harness-session.attached",
            threadId,
            occurredAt: now,
            payload: { ...captured.harnessSession, instructionRuntimeId: "successor-runtime" },
          },
        ],
      });
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(starting);
      const current = yield* projectionStore.getThreadProjection(threadId);
      expect(
        current.harnessSessions.find((session) => session.id === harnessSessionId)
          ?.instructionRuntimeId,
      ).toBe("successor-runtime");
      expect(current.runs[0]?.status).toBe("starting");
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(nativeStart).not.toHaveBeenCalled();
    }).pipe(Effect.provide(Layer.mergeAll(stores, sinkLayer, IdAllocator.layer)));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "rejects an owned native start whose model options differ from the frozen assignment",
  () =>
    Effect.gen(function* () {
      const admission = ownedStartAdmission();
      admission.set({
        _tag: "admitted",
        owner: {
          ...admission.owner,
          configuration: {
            ...admission.owner.configuration,
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
      });
      const nativeStart = vi.fn(() => Effect.void);
      const harness = makeStartHarness({
        admission: admission.service,
        nativeStart,
      });
      expect(yield* Effect.flip(harness.start)).toMatchObject({
        cause: { cause: "Admitted provider route does not match the run." },
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(nativeStart).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
);
