import type { InteractionUpdate } from "@cursor/sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  HarnessInstanceId,
  HarnessSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as TestHarnessHost from "@xcode/harness-testing/TestHarnessHost";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeCursorAdapter } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { CURSOR_TEST_LAYER } from "./fakeCursorRunner.ts";

describe("CursorAdapter managed instructions and catalog", () => {
  it.effect.each([
    "success",
    "failure",
    "stale",
    "stale-revision",
    "stale-authorization",
    "revised-before-send",
    "compacted",
    "blocked",
  ] as const)("acknowledges the catalog revision sent to the native SDK: %s", (outcome) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-catalog-" });
      const instanceId = HarnessInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-catalog-thread");
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const config = {
        environmentId: EnvironmentId.make("cursor-catalog-environment"),
        threadId,
        harnessSessionId: "cursor-catalog-credential",
        harnessInstanceId: instanceId,
        nativeRuntimeId: "cursor-native-runtime",
        catalogRevision: 1,
        endpoint: "http://127.0.0.1:43123/mcp",
        catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/cursor-catalog-credential",
        authorizationHeader: "Bearer synthetic-catalog-token",
        browserToolsAvailable: false,
      };
      yield* mcpSessions.set(config);
      let teamBlocksCatalog = outcome === "blocked";
      const nativeOpened = yield* Deferred.make<void>();
      const completeOpen = yield* Deferred.make<void>();
      const nativeSending = yield* Deferred.make<void>();
      const completeSend = yield* Deferred.make<void>();
      const adapter = yield* makeCursorAdapter({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: (input) =>
            Effect.gen(function* () {
              assert.isUndefined(input.options.mcpServers);
              yield* Deferred.succeed(nativeOpened, undefined);
              yield* Deferred.await(completeOpen);
              return {
                agentId: "native-catalog",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (input) =>
                  Effect.gen(function* () {
                    assert.strictEqual(input.summarize, outcome === "compacted");
                    const servers = input.options?.mcpServers;
                    if (teamBlocksCatalog && servers?.xcode_catalog !== undefined) {
                      return yield* new CursorAgentSdk.CursorAgentSdkRunnerError({
                        method: "run.start",
                        cause: Object.assign(new Error("Blocked by team policy"), {
                          name: "InlineMcpServersBlockedError",
                          servers: [{ name: "xcode_catalog", reason: "teamPolicy" }],
                        }),
                      });
                    }
                    assert.deepStrictEqual(servers, {
                      xcode: {
                        type: "http",
                        url: config.endpoint,
                        headers: { Authorization: config.authorizationHeader },
                      },
                      ...(teamBlocksCatalog
                        ? {}
                        : {
                            xcode_catalog: {
                              type: "http",
                              url: config.catalogEndpoint,
                              headers: { Authorization: config.authorizationHeader },
                            },
                          }),
                    });
                    yield* Deferred.succeed(nativeSending, undefined);
                    yield* Deferred.await(completeSend);
                    if (outcome === "failure")
                      return yield* new CursorAgentSdk.CursorAgentSdkRunnerError({
                        method: "run.start",
                        cause: "native rejected config",
                      });

                    return {
                      runId: "catalog-run",
                      agentId: "native-catalog",
                      wait: Effect.succeed({
                        id: "catalog-run",
                        requestId: "catalog-request",
                        status: "finished",
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      }),
                      cancel: Effect.void,
                    };
                  }),
              };
            }),
        }),
        Effect.provide(TestHarnessHost.layer({ cwd: workspace })),
      );
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        harnessSessionId: HarnessSessionId.make("catalog-runtime"),
        modelSelection,
        runtimePolicy,
      });
      const opening = yield* runtime
        .ensureThread({ threadId, modelSelection, runtimePolicy })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(nativeOpened);
      assert.isUndefined(yield* mcpSessions.readCatalogEndpointReceipt(threadId));
      yield* Deferred.succeed(completeOpen, undefined);
      const harnessThread = yield* Fiber.join(opening).pipe(Effect.flatten);
      assert.isUndefined(yield* mcpSessions.readCatalogEndpointReceipt(threadId));
      const now = yield* DateTime.now;
      const sentConfig =
        outcome === "revised-before-send" || outcome === "compacted"
          ? { ...config, catalogRevision: 2 }
          : config;
      if (sentConfig !== config) yield* mcpSessions.set(sentConfig);
      const turnInput: HarnessAdapter.HarnessAdapterTurnInput = {
        threadId,
        harnessThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-lifecycle-run"),
        runOrdinal: 1,
        harnessTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-lifecycle-attempt"),
        rootNodeId: NodeId.make("cursor-lifecycle-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-lifecycle-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor lifecycle",
          harnessInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeHarnessThreadId: harnessThread.id,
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
        message: {
          messageId: MessageId.make("cursor-lifecycle-message"),
          createdBy: "user",
          creationSource: "web",
          text: outcome === "compacted" ? "/compress" : "Review the code.",
          attachments: [],
        },
      };
      const starting = yield* runtime.startTurn(turnInput).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(nativeSending);
      assert.isUndefined(yield* mcpSessions.readCatalogEndpointReceipt(threadId));
      if (outcome === "stale")
        yield* mcpSessions.set({ ...config, nativeRuntimeId: "replacement-runtime" });
      if (outcome === "stale-revision") yield* mcpSessions.set({ ...config, catalogRevision: 2 });
      if (outcome === "stale-authorization")
        yield* mcpSessions.set({ ...config, authorizationHeader: "Bearer replacement-token" });
      yield* Deferred.succeed(completeSend, undefined);
      const result = yield* Fiber.join(starting);
      assert.strictEqual(result._tag, outcome === "failure" ? "Failure" : "Success");
      const receipt = yield* mcpSessions.readCatalogEndpointReceipt(threadId);
      if (outcome === "success" || outcome === "revised-before-send")
        assert.strictEqual(receipt, sentConfig);
      else assert.isUndefined(receipt);

      if (outcome === "blocked") {
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        teamBlocksCatalog = false;
        yield* runtime.startTurn({
          ...turnInput,
          runId: RunId.make("catalog-retry-run"),
          runOrdinal: 2,
          harnessTurnOrdinal: 2,
          attemptId: RunAttemptId.make("catalog-retry-attempt"),
          rootNodeId: NodeId.make("catalog-retry-root"),
          message: { ...turnInput.message, messageId: MessageId.make("catalog-retry-message") },
        });
        assert.strictEqual(yield* mcpSessions.readCatalogEndpointReceipt(threadId), config);
      }
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("delivers each instruction revision and drops it on compaction or rejection", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-errors-" });
      const sentMessages: Array<string> = [];
      const summarizeRequests: Array<boolean> = [];
      let sendCalls = 0;
      let delaySend = false;
      const enteredSend = yield* Deferred.make<void>();
      const sendReply = yield* Deferred.make<void, CursorAgentSdk.CursorAgentSdkRunnerError>();
      const instanceId = HarnessInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-transport-error-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapter({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-error",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.sync(() => {
                  sendCalls += 1;
                  sentMessages.push(
                    typeof input.message === "string" ? input.message : input.message.text,
                  );
                  summarizeRequests.push(input.summarize === true);
                  const runId = `native-cursor-run-${sendCalls}`;
                  return {
                    agentId: "native-cursor-error",
                    runId,
                    wait: Effect.succeed({
                      id: runId,
                      requestId: `native-request-${sendCalls}`,
                      status: "finished" as const,
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                      result:
                        sendCalls === 1
                          ? "Error: RetriableError: WritableIterable is closed"
                          : "Summary of the conversation so far",
                    }),
                    cancel: Effect.void,
                  };
                }).pipe(
                  Effect.tap(() =>
                    delaySend
                      ? Deferred.succeed(enteredSend, undefined).pipe(
                          Effect.andThen(Deferred.await(sendReply)),
                        )
                      : Effect.void,
                  ),
                ),
            }),
        }),
        Effect.provide(TestHarnessHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        harnessSessionId: HarnessSessionId.make("cursor-error-session"),
        modelSelection,
        runtimePolicy,
      });
      const harnessThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const appThread = {
        id: threadId,
        projectId: ProjectId.make("cursor-error-project"),
        createdBy: "user" as const,
        creationSource: "web" as const,
        title: "Cursor transport failure",
        harnessInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeHarnessThreadId: harnessThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const instructionSnapshot = {
        configurationHash: "config-1",
        resourceRevision: "resources-1",
        memoryEpoch: 0,
        roleInstructions: "Review every migration.",
        toolIds: ["unavailable-tool"],
        skillIds: [],
      };
      const receipts: Array<unknown> = [];
      const managedTurn: HarnessAdapter.HarnessAdapterTurnInput = {
        instructionSnapshot,
        onInstructionsApplied: (snapshot) =>
          Effect.sync(() => {
            receipts.push(snapshot);
          }),
        threadId,
        harnessThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-error-run"),
        runOrdinal: 1,
        harnessTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-error-attempt"),
        rootNodeId: NodeId.make("cursor-error-root"),
        appThread,
        message: {
          messageId: MessageId.make("cursor-error-message"),
          createdBy: "user",
          creationSource: "web",
          text: "continue",
          attachments: [],
        },
      };
      yield* runtime.startTurn(managedTurn);
      assert.include(sentMessages[0]!, instructionSnapshot.roleInstructions);
      assert.deepEqual(
        yield* runtime.getAppliedInstructions!({ harnessThread }),
        instructionSnapshot,
      );
      const first = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(first));
      if (Option.isSome(first)) {
        assert.equal(first.value.status, "failed");
        assert.equal(first.value.failure?.class, "transport_error");
      }

      assert.isDefined(runtime.compactThread);
      yield* runtime.compactThread!({
        instructionSnapshot,
        threadId,
        harnessThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-compact-run"),
        runOrdinal: 2,
        harnessTurnOrdinal: 2,
        attemptId: RunAttemptId.make("cursor-compact-attempt"),
        rootNodeId: NodeId.make("cursor-compact-root"),
        appThread,
        message: {
          messageId: MessageId.make("cursor-compact-message"),
          createdBy: "user",
          creationSource: "web",
          text: "ignored by compactThread",
          attachments: [],
        },
      });
      const compactionEvents = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(summarizeRequests, [false, true]);
      assert.notInclude(JSON.stringify(compactionEvents), "Summary of the conversation so far");
      assert.equal(sentMessages[1], "/compress");
      assert.equal(receipts.length, 1);
      assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread }));
      const revised = {
        ...instructionSnapshot,
        configurationHash: "config-2",
        resourceRevision: "resources-2",
        memoryEpoch: 1,
        roleInstructions: "Verify the revised migration.",
      };
      yield* runtime.startTurn({
        ...managedTurn,
        instructionSnapshot: revised,
        runOrdinal: 3,
        harnessTurnOrdinal: 3,
      });
      assert.include(sentMessages[2]!, revised.roleInstructions);
      assert.deepEqual(receipts, [instructionSnapshot, revised]);
      assert.notInclude(sentMessages[2]!, instructionSnapshot.roleInstructions);
      assert.deepEqual(yield* runtime.getAppliedInstructions!({ harnessThread }), revised);
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      delaySend = true;
      const pending = yield* runtime
        .startTurn({
          ...managedTurn,
          instructionSnapshot: revised,
          runOrdinal: 4,
          harnessTurnOrdinal: 4,
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(enteredSend);
      assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread }));
      yield* Deferred.fail(
        sendReply,
        new CursorAgentSdk.CursorAgentSdkRunnerError({
          method: "send",
          cause: new Error("Rejected native admission"),
        }),
      );
      assert.equal((yield* Fiber.join(pending))._tag, "Failure");
      assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread }));
      assert.deepEqual(receipts, [instructionSnapshot, revised]);
      delaySend = false;
      const { instructionSnapshot: _managedSnapshot, ...ordinaryTurn } = managedTurn;
      yield* runtime.startTurn({
        ...ordinaryTurn,
        runOrdinal: 5,
        harnessTurnOrdinal: 5,
      });
      assert.notInclude(sentMessages[4]!, revised.roleInstructions);
      assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread }));
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("resumes only while Cursor holds the same managed instructions", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-steer-" });
      const sentMessages: Array<string> = [];
      const resumedRuns: Array<number> = [];
      // Cursor keeps a cancelled run in the conversation only once it saved a checkpoint.
      const checkpointedRuns = new Set<string>();
      const runEnds: Array<Deferred.Deferred<"finished" | "cancelled">> = [];
      const runDeltas: Array<(update: InteractionUpdate) => Effect.Effect<void>> = [];
      const instanceId = HarnessInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-steer-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const runner = {
        assertComplete: Effect.void,
        open: () =>
          Effect.succeed({
            agentId: "native-cursor-steer",
            listMessages: Effect.succeed([]),
            close: Effect.void,
            runCheckpointed: (runId, options) =>
              Effect.succeed(
                runId === undefined
                  ? checkpointedRuns.has(`native-cursor-run-${sentMessages.length}`)
                  : checkpointedRuns.has(runId) &&
                      // A resume loads the newest checkpoint.
                      (options?.current !== true ||
                        runId ===
                          [...checkpointedRuns]
                            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
                            .at(-1)),
              ),
            send: (input) =>
              Effect.gen(function* () {
                if (input.resume === true) resumedRuns.push(sentMessages.length + 1);
                sentMessages.push(
                  typeof input.message === "string" ? input.message : input.message.text,
                );
                const runId = `native-cursor-run-${sentMessages.length}`;
                const ended = yield* Deferred.make<"finished" | "cancelled">();
                runEnds.push(ended);
                runDeltas.push((update) => input.onDelta!(update).pipe(Effect.orDie));
                return {
                  agentId: "native-cursor-steer",
                  runId,
                  // Cursor drops a cancelled run's prompt from the agent's conversation.
                  wait: Deferred.await(ended).pipe(
                    Effect.map((status) => ({
                      id: runId,
                      requestId: `native-request-${sentMessages.length}`,
                      status,
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                    })),
                  ),
                  cancel: Deferred.succeed(ended, "cancelled"),
                };
              }),
          }),
      } satisfies CursorAgentSdk.CursorAgentSdkRunner["Service"];
      const adapter = yield* makeCursorAdapter({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, runner),
        Effect.provide(TestHarnessHost.layer({ cwd: workspace })),
      );
      const firstSessionScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(firstSessionScope, Exit.void));
      const runtime = yield* adapter
        .openSession({
          threadId,
          harnessSessionId: HarnessSessionId.make("cursor-steer-session"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, firstSessionScope));
      const harnessThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const appThread = {
        id: threadId,
        projectId: ProjectId.make("cursor-steer-project"),
        createdBy: "user" as const,
        creationSource: "web" as const,
        title: "Cursor steer",
        harnessInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeHarnessThreadId: harnessThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const instructionSnapshot = {
        configurationHash: "cursor-resume-config",
        resourceRevision: "cursor-resume-resources",
        memoryEpoch: 0,
        roleInstructions: "Preserve every migration.",
        toolIds: [],
        skillIds: [],
      };
      const turnInput = (runOrdinal: number, text: string) => ({
        instructionSnapshot,
        threadId,
        harnessThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make(`cursor-steer-run-${runOrdinal}`),
        runOrdinal,
        harnessTurnOrdinal: runOrdinal,
        attemptId: RunAttemptId.make(`cursor-steer-attempt-${runOrdinal}`),
        rootNodeId: NodeId.make(`cursor-steer-root-${runOrdinal}`),
        appThread,
        message: {
          messageId: MessageId.make(`cursor-steer-message-${runOrdinal}`),
          createdBy: "user" as const,
          creationSource: "web" as const,
          text,
          attachments: [],
        },
      });
      const { message: _message, ...resumeBase } = turnInput(4, "");
      const resumeInput = (runOrdinal: number) => ({
        ...resumeBase,
        runId: RunId.make(`cursor-steer-run-${runOrdinal}`),
        runOrdinal,
        harnessTurnOrdinal: runOrdinal,
        attemptId: RunAttemptId.make(`cursor-steer-attempt-${runOrdinal}`),
        messageId: MessageId.make(`cursor-steer-message-${runOrdinal}`),
      });
      const unknown = yield* Effect.flip(runtime.resumeTurn!(resumeInput(1)));
      assert(unknown._tag === "HarnessAdapterTurnStartError");
      assert.strictEqual(
        (unknown.cause as { readonly _tag?: string })._tag,
        "HarnessResumeUnsupportedError",
        "nothing Cursor checkpointed and no known stopped request: nothing to resume",
      );
      assert.lengthOf(sentMessages, 0);

      const firstPrompt = "Write me a 1000 word story about a dog.";
      const steerText = "No wait, a pig please.";

      yield* runtime.startTurn(turnInput(1, firstPrompt));
      const started = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "harness_turn.updated"),
          Stream.runHead,
        ),
      );
      assert(started.type === "harness_turn.updated");
      yield* runtime.interruptTurn({ harnessThread, harnessTurnId: started.harnessTurn.id });
      assert.isTrue(
        yield* runtime.nativeTurnKept!({
          harnessThread,
          nativeTurnId: started.harnessTurn.nativeTurnRef!.nativeId!,
        }),
        "a live session replays the stopped request itself, so the server must not resend it too",
      );
      yield* runtime.startTurn(turnInput(2, steerText));

      assert.lengthOf(sentMessages, 2);
      const steered = sentMessages[1]!;
      assert.include(steered, steerText);
      assert.include(
        steered,
        firstPrompt,
        "the interrupted prompt is missing from the run that replaces it",
      );
      assert.include(
        steered,
        "<runtime_info>",
        "an interrupted first run did not deliver runtime instructions",
      );

      yield* Deferred.succeed(runEnds[1]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      yield* runtime.startTurn(turnInput(3, "Now a cow."));
      assert.notInclude(sentMessages[2]!, firstPrompt, "a finished turn carries nothing forward");
      assert.notInclude(
        sentMessages[2]!,
        "<runtime_info>",
        "a finished turn delivered runtime instructions",
      );

      const interruptRunning = Effect.gen(function* () {
        const running = Option.getOrThrow(
          yield* runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "harness_turn.updated" && event.harnessTurn.status === "running",
            ),
            Stream.runHead,
          ),
        );
        assert(running.type === "harness_turn.updated");
        yield* runtime.interruptTurn({ harnessThread, harnessTurnId: running.harnessTurn.id });
      });

      // Stopped before Cursor checkpointed it: resume replays the exact request Cursor dropped.
      yield* interruptRunning;
      const changedReplay = yield* runtime.resumeTurn!({
        ...resumeInput(4),
        instructionSnapshot: { ...instructionSnapshot, memoryEpoch: 1 },
      }).pipe(Effect.flip);
      assert.nestedPropertyVal(
        changedReplay,
        "cause.detail",
        "Cursor instruction revisions require a fresh prompt before resuming.",
      );
      assert.lengthOf(sentMessages, 3);
      yield* runtime.resumeTurn!(resumeInput(4));
      assert.deepEqual(resumedRuns, []);
      assert.strictEqual(sentMessages[3], sentMessages[2]);

      // Stopped after a checkpoint: Cursor's own ResumeAction continues it, with no message.
      checkpointedRuns.add("native-cursor-run-4");
      yield* interruptRunning;
      const changedNative = yield* runtime.resumeTurn!({
        ...resumeInput(5),
        instructionSnapshot: { ...instructionSnapshot, roleInstructions: "Use new instructions." },
      }).pipe(Effect.flip);
      assert.nestedPropertyVal(
        changedNative,
        "cause.detail",
        "Cursor instruction revisions require a fresh prompt before resuming.",
      );
      assert.lengthOf(sentMessages, 4);
      yield* runtime.resumeTurn!(resumeInput(5));
      assert.deepEqual(resumedRuns, [5]);
      assert.strictEqual(sentMessages[4], "");
      assert.deepEqual(
        yield* runtime.getAppliedInstructions!({ harnessThread }),
        instructionSnapshot,
      );

      // The resumed run is stopped before its own checkpoint; the request is still in history.
      yield* interruptRunning;
      yield* runtime.resumeTurn!(resumeInput(6));
      assert.deepEqual(resumedRuns, [5, 6]);

      yield* interruptRunning;
      yield* runtime.startTurn(turnInput(7, "Make it shorter."));
      assert.notInclude(
        sentMessages[6]!,
        "Now a cow.",
        "a request Cursor checkpointed is not carried forward",
      );

      // A turn that ended without a Stop (a usage limit, say) resumes from Cursor's checkpoint,
      // and stays resumable when that resume is stopped before saving its own.
      checkpointedRuns.add("native-cursor-run-7");
      yield* Deferred.succeed(runEnds[6]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      yield* runtime.resumeTurn!(resumeInput(8));
      yield* interruptRunning;
      yield* runtime.resumeTurn!(resumeInput(9));
      assert.deepEqual(resumedRuns, [5, 6, 8, 9]);

      // Compaction before a checkpointed stop invalidates the interrupted run's runtime instructions,
      // so a subsequent native resume completion must not suppress them on the follow-up turn.
      yield* Deferred.succeed(runEnds[8]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      const neonSelection = { instanceId, model: "gemini-4-neon" };
      yield* runtime.startTurn({
        ...turnInput(10, "Switch model."),
        modelSelection: neonSelection,
      });
      assert.include(sentMessages[9]!, "as gemini-4-neon");
      yield* runDeltas[9]!({ type: "summary-completed" });
      checkpointedRuns.add("native-cursor-run-10");
      yield* interruptRunning;
      yield* runtime.resumeTurn!({ ...resumeInput(11), modelSelection: neonSelection });
      assert.strictEqual(sentMessages[10], "");
      yield* Deferred.succeed(runEnds[10]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      yield* runtime.startTurn({
        ...turnInput(12, "After resume."),
        modelSelection: neonSelection,
      });
      assert.include(
        sentMessages[11]!,
        "as gemini-4-neon",
        "native resume after compaction must not mark invalidated runtime instructions delivered",
      );
      checkpointedRuns.add("native-cursor-run-12");
      yield* interruptRunning;
      yield* Scope.close(firstSessionScope, Exit.void);
      const reopened = yield* makeCursorAdapter({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, runner),
        Effect.provide(TestHarnessHost.layer({ cwd: workspace })),
        Effect.flatMap((adapter) =>
          adapter.openSession({
            threadId,
            harnessSessionId: HarnessSessionId.make("cursor-reopened-session"),
            modelSelection: neonSelection,
            runtimePolicy,
          }),
        ),
      );
      const reopenedThread = yield* reopened.resumeThread({ harnessThread });
      const proof = {
        nativeThreadId: "native-cursor-steer",
        nativeTurnId: "native-cursor-run-12",
        snapshot: instructionSnapshot,
      };
      const resumedInput = {
        ...resumeInput(13),
        modelSelection: neonSelection,
        harnessThread: reopenedThread,
      };
      const unverified =
        "Cursor instruction delivery could not be verified. Send a fresh prompt before resuming.";
      for (const [retained, detail] of [
        [undefined, unverified],
        [
          { ...proof, snapshot: { ...instructionSnapshot, memoryEpoch: 1 } },
          "Cursor instruction revisions require a fresh prompt before resuming.",
        ],
        [{ ...proof, nativeThreadId: "another-native-thread" }, unverified],
        [{ ...proof, nativeTurnId: "uncheckpointed-run" }, unverified],
        // Run 10 checkpointed, but run 12's checkpoint is the one Cursor would resume from.
        [{ ...proof, nativeTurnId: "native-cursor-run-10" }, unverified],
      ] as const) {
        const refused = yield* reopened.resumeTurn!({
          ...resumedInput,
          previousInstructionDelivery: Effect.succeed(retained),
        }).pipe(Effect.exit);
        if (!Exit.isFailure(refused)) return yield* Effect.die("Expected Cursor resume refusal");
        assert.nestedPropertyVal(Cause.squash(refused.cause), "cause.detail", detail);
        assert.lengthOf(sentMessages, 12);
      }
      yield* reopened.resumeTurn!({
        ...resumedInput,
        previousInstructionDelivery: Effect.succeed(proof),
      });
      assert.strictEqual(sentMessages[12], "");
      assert.deepEqual(resumedRuns, [5, 6, 8, 9, 11, 13]);
      assert.deepEqual(
        yield* reopened.getAppliedInstructions!({ harnessThread: reopenedThread }),
        instructionSnapshot,
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );
});
