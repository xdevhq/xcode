import { assert, it, vi } from "@effect/vitest";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexHarnessCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import * as HarnessTurnControlService from "./HarnessTurnControlService.ts";

const driver = HarnessDriverKind.make("codex");
const harnessInstanceId = HarnessInstanceId.make("codex");
const modelSelection = {
  instanceId: harnessInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

function makeProjection(input: {
  readonly now: DateTime.Utc;
  readonly threadId: ThreadId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly harnessTurnId: HarnessTurnId;
  readonly attemptId: RunAttemptId;
}): OrchestrationV2ThreadProjection {
  const runId = RunId.make("run:restart-session");
  const nodeId = NodeId.make("node:restart-session");
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("project:restart-session"),
      title: "Restart session",
      harnessInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/workspace",
      activeHarnessThreadId: input.harnessThread.id,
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
    },
    runs: [],
    attempts: [
      {
        id: input.attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        harnessInstanceId,
        harnessThreadId: input.harnessThread.id,
        harnessTurnId: input.harnessTurnId,
        reason: "initial",
        status: "superseded",
        startedAt: input.now,
        completedAt: input.now,
      },
    ],
    nodes: [],
    subagents: [],
    harnessSessions: [],
    harnessThreads: [input.harnessThread],
    harnessTurns: [
      {
        id: input.harnessTurnId,
        harnessThreadId: input.harnessThread.id,
        nodeId,
        runAttemptId: input.attemptId,
        nativeTurnRef: {
          driver,
          nativeId: "native-turn:restart-session",
          strength: "strong",
        },
        ordinal: 1,
        status: "running",
        startedAt: input.now,
        completedAt: null,
      },
    ],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: input.now,
  };
}

function layerProjectionStore(
  getHarnessControlContext: ProjectionStore.ProjectionStoreV2["Service"]["getHarnessControlContext"],
) {
  return Layer.succeed(
    ProjectionStore.ProjectionStoreV2,
    ProjectionStore.ProjectionStoreV2.of({
      apply: () => Effect.void,
      getLimitRecoveryCandidates: () => Effect.die("unused getLimitRecoveryCandidates"),
      getLimitRecoveryWakeAt: () => Effect.die("unused getLimitRecoveryWakeAt"),
      getOpenRemoteDelegatedTasks: Effect.die("unused getOpenRemoteDelegatedTasks"),
      getAgentAwarenessSnapshot: () => Effect.die("unused awareness snapshot"),
      getShellSnapshot: () => Effect.die("unused getShellSnapshot"),
      getWorkspaceAgentChanges: () => Effect.die("unused getWorkspaceAgentChanges"),
      listActiveSubagentThreadIds: () => Effect.die("unused listActiveSubagentThreadIds"),
      countThreads: () => Effect.die("unused countThreads"),
      listActiveShellIndex: () => Effect.die("unused listActiveShellIndex"),
      listActiveThreads: () => Effect.die("unused listActiveThreads"),
      listOlderSettledThreads: () => Effect.die("unused listOlderSettledThreads"),
      readShellSnapshot: () => Effect.die("unused readShellSnapshot"),
      getThreadShell: () => Effect.die("unused getThreadShell"),
      hasHarnessThread: () => Effect.die("unused hasHarnessThread"),
      getForkSourceRunIds: () => Effect.die("unused getForkSourceRunIds"),
      getThreadTitles: () => Effect.die("unused getThreadTitles"),
      getThreadLinkMetadata: () => Effect.die("unused getThreadLinkMetadata"),
      findGuestShareThreadId: () => Effect.die("unused findGuestShareThreadId"),
      getThread: () => Effect.die("unused getThread"),
      findThread: () => Effect.die("unused findThread"),
      getSettlementCandidates: () => Effect.die("unused getSettlementCandidates"),
      getThreadsWithPullRequests: () => Effect.die("unused getThreadsWithPullRequests"),
      getThreadWorktreePaths: () => Effect.die("unused getThreadWorktreePaths"),
      getThreadProjection: () => Effect.die("control effects must not load transcript"),
      getTurnStartContext: () => Effect.die("unused"),
      getTurnStartHistory: () => Effect.die("unused"),
      getRuntimeRecoveryProjection: () => Effect.die("unused getRuntimeRecoveryProjection"),
      getPlan: () => Effect.die("unused"),
      hasUnpairedRunInterruptRequest: () => Effect.die("unused interrupt read"),
      hasRunInterruptRequest: () => Effect.die("unused stop read"),
      getRunHarnessRecords: () => Effect.die("unused run provider read"),
      getRunCardRecords: () => Effect.die("unused run card read"),
      getThreadAttachmentIds: () => Effect.die("Unused attachment lookup"),
      searchThread: () => Effect.die("unused"),
      searchThreadStream: () => Stream.empty,
      getThreadHistoryPage: () => Effect.die("unused"),
      getTimelinePage: () => Effect.die("Unused timeline read"),
      getMessageCount: () => Effect.die("unused message count"),
      getTranscriptByteFloor: () => Effect.die("unused transcript byte floor"),
      hasPendingDelegatedCompletion: () => Effect.die("unused hasPendingDelegatedCompletion"),
      getSubagentCount: () => Effect.die("unused subagent count"),
      getRunCount: () => Effect.die("unused run count"),
      listAppOwnedChildThreadIds: () => Effect.die("unused listAppOwnedChildThreadIds"),
      listLiveNestedThreads: () => Effect.die("unused listLiveNestedThreads"),
      getNextTurnItemOrdinal: () => Effect.die("unused ordinal read"),
      getTurnItem: () => Effect.die("unused turn item read"),
      getMessagesById: () => Effect.die("unused getMessagesById"),
      getThreadRecords: () => Effect.die("unused record read"),
      getRuntimeRequest: () => Effect.die("unused getRuntimeRequest"),
      getRunningTurnContext: () => Effect.die("unused getRunningTurnContext"),
      getThreadHarnessContext: () => Effect.die("unused getThreadHarnessContext"),
      getRuntimeResponseContext: () => Effect.die("unused getRuntimeResponseContext"),
      getPendingNativeUserInputs: () => Effect.die("unused getPendingNativeUserInputs"),
      getHarnessControlContext,
      getCheckpointContext: () => Effect.die("not used"),
      getCheckpointRollbackContext: () => Effect.die("unused rollback context"),
      getCheckpointCaptureContext: () => Effect.die("not used"),
      getRunMessage: () => Effect.die("not used"),
      getDelegatedChildControls: () => Effect.die("not used"),
      getRun: () => Effect.die("not used"),
      isNodeStored: () => Effect.die("not used"),
      canStartQueuedRun: () => Effect.die("not used"),
      getHeldQueuedRuns: () => Effect.die("not used"),
      getRecoveryThreadIds: () => Effect.die("unused getRecoveryThreadIds"),
      getUnreadableThreadIds: () => Effect.die("unused getUnreadableThreadIds"),
      getThreadSnapshot: () => Effect.die("unused getThreadSnapshot"),
      getThreadSnapshotWindow: () => Effect.die("unused getThreadSnapshotWindow"),
      getPullRequestSnapshot: () => Effect.die("unused getPullRequestSnapshot"),
    }),
  );
}

function layerSessions(
  liveSessionId: HarnessSessionId,
  runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime,
) {
  return Layer.succeed(
    HarnessSessionManager.HarnessSessionManagerV2,
    HarnessSessionManager.HarnessSessionManagerV2.of({
      shutdown: Effect.void,
      checkCompatible: () => Effect.void,
      open: () => Effect.die("unused open"),
      get: (harnessSessionId) =>
        Effect.succeed(harnessSessionId === liveSessionId ? Option.some(runtime) : Option.none()),
      isLive: (harnessSessionId) => Effect.succeed(harnessSessionId === liveSessionId),
      close: () => Effect.void,
      closeInstance: () => Effect.void,
      release: () => Effect.void,
      detach: () => Effect.void,
      otherWorkingThreads: () => Effect.succeed([]),
      releaseUnlessBusy: () => Effect.succeed(true),
      forgetLoadedHarnessThread: () => Effect.void,
      subscribePromptSuggestion: () => Stream.empty,
    }),
  );
}

it.effect(
  "interrupts the historical session only for the exact committed restart replacement",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-session");
      const oldSessionId = HarnessSessionId.make("harness-session:restart-session:old");
      const replacementSessionId = HarnessSessionId.make(
        "harness-session:restart-session:replacement",
      );
      const unrelatedSessionId = HarnessSessionId.make("harness-session:restart-session:unrelated");
      const harnessThreadId = HarnessThreadId.make("harness-thread:restart-session");
      const harnessTurnId = HarnessTurnId.make("harness-turn:restart-session");
      const attemptId = RunAttemptId.make("run-attempt:restart-session");
      const harnessThread: OrchestrationV2HarnessThread = {
        id: harnessThreadId,
        driver,
        harnessInstanceId,
        harnessSessionId: replacementSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:restart-session",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const projection = yield* Ref.make(
        makeProjection({ now, threadId, harnessThread, harnessTurnId, attemptId }),
      );
      const interruptedThread = yield* Ref.make<OrchestrationV2HarnessThread | null>(null);
      const harnessSession = {
        id: oldSessionId,
        driver,
        harnessInstanceId,
        status: "running" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexHarnessCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime = {
        instanceId: harnessInstanceId,
        driver,
        harnessSessionId: oldSessionId,
        harnessSession,
        events: Stream.empty,
        ensureThread: () => Effect.die("unused ensureThread"),
        resumeThread: () => Effect.die("unused resumeThread"),
        startTurn: () => Effect.die("unused startTurn"),
        steerTurn: () => Effect.die("unused steerTurn"),
        interruptTurn: ({ harnessThread: target }) =>
          Effect.all(
            [
              Ref.set(interruptedThread, target),
              Ref.update(projection, (current) => ({
                ...current,
                harnessTurns: current.harnessTurns.map((turn) =>
                  turn.id === harnessTurnId
                    ? { ...turn, status: "interrupted" as const, completedAt: now }
                    : turn,
                ),
              })),
            ],
            { discard: true },
          ),
        respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
        readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
        rollbackThread: () => Effect.die("unused rollbackThread"),
        forkThread: () => Effect.die("unused forkThread"),
      };
      const layerProjection = layerProjectionStore((_threadId, target) =>
        Ref.get(projection).pipe(
          Effect.map((current) => ({
            harnessThread: current.harnessThreads.find(
              (thread) => thread.id === target.harnessThreadId,
            ),
            harnessTurn: current.harnessTurns.find((turn) => turn.id === target.harnessTurnId),
            attempt: current.attempts.find((attempt) => attempt.id === target.attemptId),
            message: undefined,
            run: undefined,
          })),
        ),
      );
      const layerSessionManager = layerSessions(oldSessionId, runtime);
      const layerControl = HarnessTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RunAdmission.layerOrdinary,
            layerProjection,
            layerSessionManager,
            Layer.mock(EventSink.EventSinkV2)({}),
            McpAppModelContext.layerEmpty,
          ),
        ),
      );

      const [ordinaryInterrupt, unrelatedRestart] = yield* Effect.gen(function* () {
        const control = yield* HarnessTurnControlService.HarnessTurnControlServiceV2;
        const ordinary = yield* Effect.exit(
          control.interrupt({
            threadId,
            harnessSessionId: oldSessionId,
            harnessThreadId,
            harnessTurnId,
          }),
        );
        const unrelated = yield* Effect.exit(
          control.interruptAndAwaitTerminal({
            threadId,
            harnessSessionId: oldSessionId,
            replacementHarnessSessionId: unrelatedSessionId,
            harnessThreadId,
            harnessTurnId,
            interruptedAttemptId: attemptId,
          }),
        );
        return [ordinary, unrelated] as const;
      }).pipe(Effect.provide(layerControl));

      assert.isTrue(Exit.isFailure(ordinaryInterrupt));
      assert.isTrue(Exit.isFailure(unrelatedRestart));
      assert.isNull(yield* Ref.get(interruptedThread));

      yield* Effect.gen(function* () {
        const control = yield* HarnessTurnControlService.HarnessTurnControlServiceV2;
        yield* control.interruptAndAwaitTerminal({
          threadId,
          harnessSessionId: oldSessionId,
          replacementHarnessSessionId: replacementSessionId,
          harnessThreadId,
          harnessTurnId,
          interruptedAttemptId: attemptId,
        });
      }).pipe(Effect.provide(layerControl));

      const interrupted = yield* Ref.get(interruptedThread);
      assert.isNotNull(interrupted);
      assert.equal(interrupted?.harnessSessionId, oldSessionId);
      assert.equal(interrupted?.id, harnessThreadId);
      assert.equal(interrupted?.nativeThreadRef?.nativeId, "native-thread:restart-session");
    }),
);

it.effect.each(["ordinary", "revoked"] as const)(
  "checks %s ownership at the native steer boundary",
  (state) => {
    const threadId = ThreadId.make("owned-steer-thread");
    const harnessSessionId = HarnessSessionId.make("owned-steer-session");
    const harnessThreadId = HarnessThreadId.make("owned-steer-harness-thread");
    const harnessTurnId = HarnessTurnId.make("owned-steer-turn");
    const runId = RunId.make("owned-steer-run");
    const messageId = MessageId.make("owned-steer-message");
    let revoked = false;
    const steerTurn = vi.fn(() => Effect.void);
    const check = vi.fn(() =>
      Effect.sync(() =>
        revoked
          ? { _tag: "denied" as const, reason: "owner archived" }
          : { _tag: "ordinary" as const },
      ),
    );
    const layer = HarnessTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(RunAdmission.RunAdmission)({ check }),
          McpAppModelContext.layerEmpty,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getHarnessControlContext: () =>
              Effect.succeed({
                harnessThread: { id: harnessThreadId, harnessSessionId },
                harnessTurn: { id: harnessTurnId, harnessThreadId, status: "running" },
                run: { id: runId },
                message: { id: messageId, text: "Continue", attachments: [] },
              } as never),
          }),
          Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({
            get: () =>
              Effect.sync(() => {
                revoked = state === "revoked";
                return Option.some({ steerTurn } as never);
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* HarnessTurnControlService.HarnessTurnControlServiceV2;
      const exit = yield* Effect.exit(
        service.steer({ threadId, harnessSessionId, harnessThreadId, harnessTurnId, messageId }),
      );
      assert.equal(exit._tag, state === "revoked" ? "Failure" : "Success");
      assert.equal(steerTurn.mock.calls.length, state === "revoked" ? 0 : 1);
      assert.equal(check.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["attempt", "session", "final-check"] as const)(
  "rejects an old steer when the %s changes across native authorization",
  (replacement) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("steer-race-thread");
      const harnessSessionId = HarnessSessionId.make("steer-race-old-session");
      const harnessThreadId = HarnessThreadId.make("steer-race-harness-thread");
      const harnessTurnId = HarnessTurnId.make("steer-race-old-turn");
      const runId = RunId.make("steer-race-run");
      const oldAttempt = RunAttemptId.make("steer-race-old-attempt");
      const newAttempt = RunAttemptId.make("steer-race-new-attempt");
      const messageId = MessageId.make("steer-race-message");
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const finalEntered = yield* Deferred.make<void>();
      const finalRelease = yield* Deferred.make<void>();
      let checkCount = 0;
      let lastNativeTarget: RunAdmission.NativeTarget | undefined;
      let attempt = oldAttempt;
      let currentSession = harnessSessionId;
      const steerTurn = vi.fn(() => Effect.void);
      const layer = HarnessTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(EventSink.EventSinkV2)({}),
            McpAppModelContext.layerEmpty,
            Layer.mock(RunAdmission.RunAdmission)({
              check: (checkInput) =>
                Effect.gen(function* () {
                  checkCount += 1;
                  if (replacement === "final-check" && checkCount === 2) {
                    yield* Deferred.succeed(finalEntered, undefined);
                    yield* Deferred.await(finalRelease);
                  }
                  lastNativeTarget = checkInput.nativeTarget;
                  if (
                    checkInput.nativeTarget !== undefined &&
                    checkInput.nativeTarget.harnessSessionId !== currentSession
                  ) {
                    return { _tag: "denied" as const, reason: "native-target-stale" };
                  }
                  return {
                    _tag: "admitted" as const,
                    owner: {
                      projectId: ProjectId.make("race-project"),
                      bindingId: "race-binding",
                      rootId: "race-root",
                      generation: 2,
                      fence: 2,
                      threadId,
                      runId,
                      runAttemptId: attempt,
                      expiresAt: "2099-01-01T00:00:00Z",
                      configuration: {
                        harnessInstanceId: "codex",
                        model: "gpt-5.4",
                        instructionsHash: "hash",
                        toolIds: [],
                        skillIds: [],
                        runtimeVersion: "v1",
                        maxTokens: 1000,
                        maxDurationMs: 1000,
                        paidFallback: false,
                      },
                    },
                  };
                }),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getHarnessControlContext: () =>
                Effect.succeed({
                  harnessThread: { id: harnessThreadId, harnessSessionId: currentSession },
                  harnessTurn: {
                    id: harnessTurnId,
                    harnessThreadId,
                    runAttemptId: oldAttempt,
                    status: "running",
                  },
                  run: { id: runId },
                  message: { id: messageId, text: "Continue", attachments: [] },
                } as never),
            }),
            Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({
              get: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(Option.some({ steerTurn } as never)),
                ),
            }),
          ),
        ),
      );
      const operation = Effect.gen(function* () {
        yield* (yield* HarnessTurnControlService.HarnessTurnControlServiceV2).steer({
          threadId,
          harnessSessionId,
          harnessThreadId,
          harnessTurnId,
          messageId,
        });
      }).pipe(Effect.provide(layer));
      const fiber = yield* operation.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      if (replacement === "final-check") {
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(finalEntered);
        currentSession = HarnessSessionId.make("replacement-session");
        yield* Deferred.succeed(finalRelease, undefined);
      } else {
        if (replacement === "attempt") attempt = newAttempt;
        else currentSession = HarnessSessionId.make("replacement-session");
        yield* Deferred.succeed(release, undefined);
      }
      assert.equal((yield* Fiber.await(fiber))._tag, "Failure");
      assert.equal(steerTurn.mock.calls.length, 0);
      if (replacement === "final-check") {
        assert.deepEqual(lastNativeTarget, {
          runAttemptId: oldAttempt,
          harnessThreadId,
          harnessSessionId,
          harnessTurnId,
        });
      }
    }),
);

it.effect("steers a running turn with its sender and the thread's MCP app model context", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:steer-app-context");
    const sessionId = HarnessSessionId.make("harness-session:steer-app-context");
    const harnessTurnId = HarnessTurnId.make("harness-turn:steer-app-context");
    const attemptId = RunAttemptId.make("run-attempt:steer-app-context");
    const harnessThread = {
      id: HarnessThreadId.make("harness-thread:steer-app-context"),
      driver,
      harnessInstanceId,
      harnessSessionId: sessionId,
    } as OrchestrationV2HarnessThread;
    const projection = makeProjection({ now, threadId, harnessThread, harnessTurnId, attemptId });
    const steered: Array<HarnessAdapter.HarnessAdapterV2SteerInput> = [];
    const runtime = {
      instanceId: harnessInstanceId,
      driver,
      harnessSessionId: sessionId,
      steerTurn: (input: HarnessAdapter.HarnessAdapterV2SteerInput) =>
        Effect.sync(() => void steered.push(input)),
    } as unknown as HarnessAdapter.HarnessAdapterV2SessionRuntime;
    const layerControl = HarnessTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(() =>
            Effect.succeed({
              harnessThread,
              harnessTurn: projection.harnessTurns[0],
              attempt: projection.attempts[0],
              message: {
                id: MessageId.make("message:steer-app-context"),
                text: "What did the app report?",
                attachments: [],
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("thread:steer-sender"),
              } as unknown as NonNullable<
                ProjectionStore.ProjectionHarnessControlContext["message"]
              >,
              run: {
                id: RunId.make("run:steer-app-context"),
                status: "running",
                activeAttemptId: attemptId,
              } as OrchestrationV2Run,
            }),
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({}),
          RunAdmission.layerOrdinary,
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () =>
              Effect.succeed([
                {
                  itemId: "turn-item:call-1",
                  server: "tools",
                  tool: "picker",
                  text: "Pressed: blue",
                  updatedAt: "2026-11-23T14:02:17.000Z",
                },
              ]),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const control = yield* HarnessTurnControlService.HarnessTurnControlServiceV2;
      yield* control.steer({
        threadId,
        harnessSessionId: sessionId,
        harnessThreadId: harnessThread.id,
        harnessTurnId,
        messageId: MessageId.make("message:steer-app-context"),
      });
    }).pipe(Effect.provide(layerControl));

    assert.equal(steered.length, 1);
    assert.equal(
      steered[0]!.message.text,
      '[X Code: the agent in X Code thread "thread:steer-sender" sent this message, not the user.]\n\nWhat did the app report?',
    );
    assert.deepEqual("appContext" in steered[0]! ? steered[0].appContext : undefined, [
      {
        key: "mcp_app_turn-item_call-1",
        text: "Pressed: blue",
        updatedAt: "2026-11-23T14:02:17.000Z",
      },
    ]);
  }),
);
