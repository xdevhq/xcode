import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2HarnessTurn,
  type OrchestrationV2InstructionSnapshot,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as AdapterHarness from "@xcode/harness-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import { PI_HARNESS } from "./adapter.ts";
import {
  at,
  FAKE_SESSION_FILE,
  makeFakePi,
  makeFakePiAdapter,
  PI_INSTANCE_ID,
  type FakePi,
} from "./fakePi.testkit.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";
import {
  XCODEAPP_PI_CATALOG_APPLIED_PREFIX,
  XCODEAPP_PI_INSTRUCTIONS_APPLIED_PREFIX,
  XCODEAPP_PI_INSTRUCTIONS_ENV,
} from "./mcpExtensionSource.ts";

const layerTest = AdapterHarness.testLayer();
const THREAD_ID = ThreadId.make("thread-pi-test");
const SESSION_ID = HarnessSessionId.make("harness-session-pi-test");
const envText = (value: string | Redacted.Redacted<string> | undefined) =>
  value === undefined || typeof value === "string" ? value : Redacted.value(value);

function uncapturedTurns(
  harnessThreadId: HarnessThreadId,
): ReadonlyArray<OrchestrationV2HarnessTurn> {
  const turn = (
    ordinal: number,
    nativeTurnRef: OrchestrationV2HarnessTurn["nativeTurnRef"],
    status: OrchestrationV2HarnessTurn["status"],
    startedAt: number,
    completedAt: number,
  ): OrchestrationV2HarnessTurn => ({
    id: HarnessTurnId.make(`turn-${ordinal}`),
    harnessThreadId,
    nodeId: NodeId.make(`node-${ordinal}`),
    runAttemptId: null,
    nativeTurnRef,
    ordinal,
    status,
    startedAt: at(startedAt),
    completedAt: at(completedAt),
  });
  return [
    turn(1, { driver: PI_HARNESS, nativeId: "u1", strength: "strong" }, "completed", 0, 50),
    turn(
      2,
      { driver: PI_HARNESS, nativeId: "synthetic-2", strength: "weak" },
      "cancelled",
      150,
      200,
    ),
  ];
}

const runtimePolicy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});

const MODEL_SELECTION: ModelSelection = { instanceId: PI_INSTANCE_ID, model: "default" };

const openRuntime = Effect.fnUntraced(function* (
  fake: FakePi,
  forkFake?: FakePi,
  instructionSnapshot?: OrchestrationV2InstructionSnapshot,
) {
  const adapter = yield* makeFakePiAdapter(fake, forkFake === undefined ? {} : { forkFake });
  const runtime = yield* adapter.openSession({
    ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
    threadId: THREAD_ID,
    harnessSessionId: SESSION_ID,
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
  });
  const emitted = yield* Queue.unbounded<HarnessAdapter.HarnessAdapterEvent>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = (predicate: (event: HarnessAdapter.HarnessAdapterEvent) => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });
  return { runtime, takeEvent };
});

const startTurn = Effect.fn("PiInstructions.startTurn")(function* (
  runtime: HarnessAdapter.HarnessAdapterSessionRuntime,
  harnessThread: OrchestrationV2HarnessThread,
  options: {
    readonly text?: string;
    readonly runOrdinal?: number;
    readonly threadId?: ThreadId;
    readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
    readonly onInstructionsApplied?: HarnessAdapter.HarnessAdapterTurnInput["onInstructionsApplied"];
  } = {},
) {
  const {
    text = "Hello pi",
    runOrdinal = 1,
    threadId = THREAD_ID,
    onInstructionsApplied,
    ...instructions
  } = options;
  const runId = RunId.make(`run:${threadId}:${runOrdinal}`);
  yield* runtime.startTurn({
    ...instructions,
    ...(onInstructionsApplied ? { onInstructionsApplied } : {}),
    appThread: AdapterHarness.appThread({
      threadId,
      modelSelection: MODEL_SELECTION,
      now: yield* DateTime.now,
      runtimeMode: "full-access",
    }),
    threadId,
    runId,
    runOrdinal,
    harnessTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    harnessThread,
    message: AdapterHarness.turnMessage(text, {
      messageId: MessageId.make(`message:${threadId}:${runOrdinal}`),
    }),
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
  });
});

describe("PiAdapter managed instructions and catalog", () => {
  it.effect(
    "keeps role delivery session scoped and acknowledges only matching native injection",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi();
        const snapshot = {
          configurationHash: "config",
          resourceRevision: "resources",
          memoryEpoch: 0,
          roleInstructions: "Review this project",
          toolIds: ["report"],
          skillIds: [],
        };
        const { runtime, takeEvent } = yield* openRuntime(fake, undefined, snapshot);
        const harnessThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: MODEL_SELECTION,
          runtimePolicy,
          instructionSnapshot: snapshot,
        });
        assert.equal(runtime.harnessSession.capabilities.instructionDelivery?.mode, "session");
        assert.deepEqual(JSON.parse(envText(fake.lastSpawn().env[XCODEAPP_PI_INSTRUCTIONS_ENV])!), {
          configurationHash: snapshot.configurationHash,
          resourceRevision: snapshot.resourceRevision,
          memoryEpoch: snapshot.memoryEpoch,
          roleInstructions: snapshot.roleInstructions,
        });
        assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread }));
        const applied = yield* Queue.unbounded<OrchestrationV2InstructionSnapshot>();
        fake.setStreaming(true);
        yield* startTurn(runtime, harnessThread, {
          text: "/review",
          instructionSnapshot: snapshot,
          onInstructionsApplied: (receipt) => Queue.offer(applied, receipt).pipe(Effect.asVoid),
        });
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], "/review");
        assert.isUndefined(prompt["max_tokens"]);
        assert.isUndefined(prompt["maxTokens"]);
        yield* fake.emit({
          type: "extension_ui_request",
          method: "notify",
          message: XCODEAPP_PI_INSTRUCTIONS_APPLIED_PREFIX + "stale",
        });
        yield* fake.emit({ type: "extension_ui_request", method: "notify", message: "barrier" });
        yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.message === "barrier",
        );
        assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread }));
        const nativeNotifications: string[] = [];
        yield* Effect.promise(async () => {
          const bridge = await loadMcpBridge({ instructionSnapshot: snapshot, withoutMcp: true });
          const result = await bridge.handlers.get("before_agent_start")!(
            { systemPrompt: "base" },
            {
              ui: { notify: (message) => nativeNotifications.push(message) },
            },
          );
          assert.equal(result?.systemPrompt, "base\n\n" + snapshot.roleInstructions);
        });
        yield* fake.emit({
          type: "extension_ui_request",
          method: "notify",
          message: nativeNotifications[0],
        });
        const receipt = yield* Queue.take(applied);
        assert.deepEqual(receipt, snapshot);
        assert.isTrue(Object.isFrozen(receipt));
        assert.isTrue(Object.isFrozen(receipt.toolIds));
        yield* fake.emit({ type: "agent_start" });
        fake.setStreaming(false);
        yield* fake.emit({ type: "agent_settled" });
        const completed = yield* takeEvent(
          (event) =>
            event.type === "harness_turn.updated" && event.harnessTurn.status === "completed",
        );
        assert.isTrue(completed.type === "harness_turn.updated");
        if (completed.type === "harness_turn.updated")
          assert.isUndefined(completed.harnessTurn.tokenUsage);
        yield* takeEvent((event) => event.type === "turn.terminal");
        const ordinaryThread = yield* runtime
          .ensureThread({
            threadId: ThreadId.make("ordinary"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy,
          })
          .pipe(Effect.result);
        assert.equal(ordinaryThread._tag, "Failure");
        snapshot.toolIds.push("changed-after-launch");
        assert.deepEqual((yield* runtime.getAppliedInstructions!({ harnessThread }))?.toolIds, [
          "report",
        ]);
        assert.isUndefined(
          yield* runtime.getAppliedInstructions!({
            harnessThread: { ...harnessThread, id: HarnessThreadId.make("other") },
          }),
        );
        const changed = yield* startTurn(runtime, harnessThread, {
          text: "next",
          runOrdinal: 2,
          instructionSnapshot: { ...snapshot, resourceRevision: "next" },
        }).pipe(Effect.result);
        assert.equal(changed._tag, "Failure");
        assert.equal(
          fake.allRequests().filter((request) => request["type"] === "prompt").length,
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    "new_session",
    "switch_session",
    "same_session_resume",
    "rollback_fork",
    "fork_thread",
    "cancelled_new_session",
  ] as const)("tracks applied instructions across native lifecycle %s", (operation) =>
    Effect.gen(function* () {
      let vetoNewSession = operation === "cancelled_new_session";
      const fake: FakePi = yield* makeFakePi({
        override: (request, response) =>
          Effect.sync(() => {
            if (request.type === "switch_session") {
              fake.reloadExtensions(String(request["sessionPath"]));
            }
            if (request.type !== "new_session" || !vetoNewSession) return response;
            vetoNewSession = false;
            fake.reloadExtensions(FAKE_SESSION_FILE);
            return { ...response, data: { cancelled: true } };
          }),
      });
      const forkFake = yield* makeFakePi();
      const snapshot = {
        configurationHash: "config",
        resourceRevision: "resource",
        memoryEpoch: 0,
        roleInstructions: "Review role",
        toolIds: [],
        skillIds: [],
      };
      const { runtime, takeEvent } = yield* openRuntime(fake, forkFake, snapshot);
      const first = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: MODEL_SELECTION,
        runtimePolicy,
        instructionSnapshot: snapshot,
      });
      yield* startTurn(runtime, first, { text: "first", instructionSnapshot: snapshot });
      yield* fake.emit({
        type: "extension_ui_request",
        method: "notify",
        message:
          XCODEAPP_PI_INSTRUCTIONS_APPLIED_PREFIX +
          JSON.stringify({
            configurationHash: "config",
            resourceRevision: "resource",
            memoryEpoch: 0,
          }),
      });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((e) => e.type === "turn.terminal");
      assert.deepEqual(yield* runtime.getAppliedInstructions!({ harnessThread: first }), snapshot);
      if (operation === "cancelled_new_session") {
        const rejected = yield* runtime
          .ensureThread({
            threadId: ThreadId.make("cancelled"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy,
            instructionSnapshot: snapshot,
          })
          .pipe(Effect.result);
        assert.equal(rejected._tag, "Failure");
        assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread: first }));
      }
      if (operation === "fork_thread") {
        forkFake.queueState({ sessionFile: "/fake/forked.jsonl" });
        fake.queueState({ sessionFile: FAKE_SESSION_FILE });
        fake.queueState({ sessionFile: "/fake/forked.jsonl" });
      }
      if (operation === "switch_session") {
        fake.queueState({ sessionFile: FAKE_SESSION_FILE });
        fake.queueState({ sessionFile: "/fake/switched.jsonl" });
      }
      const second =
        operation === "new_session" || operation === "cancelled_new_session"
          ? yield* runtime.ensureThread({
              threadId: ThreadId.make("second"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy,
              instructionSnapshot: snapshot,
            })
          : operation === "fork_thread"
            ? yield* runtime.forkThread({
                sourceHarnessThread: first,
                targetThreadId: ThreadId.make("fork-target"),
              })
            : operation === "switch_session" || operation === "same_session_resume"
              ? yield* runtime.resumeThread({
                  harnessThread:
                    operation === "same_session_resume"
                      ? first
                      : {
                          ...first,
                          nativeThreadRef: {
                            driver: PI_HARNESS,
                            nativeId: "/fake/switched.jsonl",
                            strength: "strong",
                          },
                        },
                })
              : (yield* runtime.rollbackThread({
                  harnessThread: first,
                  target: {
                    type: "thread_start",
                    checkpointId: CheckpointId.make("empty"),
                    appRunOrdinal: 0,
                  },
                  harnessThreadTurns: uncapturedTurns(first.id),
                })).harnessThread;
      if (operation === "new_session")
        assert.notEqual(second.nativeThreadRef?.nativeId, first.nativeThreadRef?.nativeId);
      if (operation === "same_session_resume") {
        assert.deepEqual(
          yield* runtime.getAppliedInstructions!({ harnessThread: second }),
          snapshot,
        );
        assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
        return;
      }
      assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread: second }));
      fake.setStreaming(true);
      yield* startTurn(runtime, second, {
        text: "/native-command",
        runOrdinal: 2,
        threadId: second.appThreadId ?? THREAD_ID,
        instructionSnapshot: snapshot,
      });
      assert.isUndefined(yield* runtime.getAppliedInstructions!({ harnessThread: second }));
      yield* fake.emit({
        type: "extension_ui_request",
        method: "notify",
        message:
          XCODEAPP_PI_INSTRUCTIONS_APPLIED_PREFIX +
          JSON.stringify({
            configurationHash: "config",
            resourceRevision: "resource",
            memoryEpoch: 0,
          }),
      });
      yield* fake.emit({ type: "agent_start" });
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((e) => e.type === "turn.terminal");
      assert.deepEqual(yield* runtime.getAppliedInstructions!({ harnessThread: second }), snapshot);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("acknowledges only native catalog success for the exact captured runtime config", () =>
    Effect.gen(function* () {
      const sessions = yield* McpHarnessSessions.McpHarnessSessions;
      const config = {
        environmentId: EnvironmentId.make("environment-pi-catalog"),
        threadId: THREAD_ID,
        harnessSessionId: "credential-pi",
        harnessInstanceId: PI_INSTANCE_ID,
        endpoint: "http://fixture.invalid/mcp",
        authorizationHeader: "Bearer secret",
        catalogEndpoint: "http://fixture.invalid/mcp/catalog/credential-pi",
        nativeRuntimeId: "native-pi",
        catalogRevision: 1,
        browserToolsAvailable: true,
      };
      yield* sessions.set(config);
      const fake = yield* makeFakePi();
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const harnessThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: MODEL_SELECTION,
        runtimePolicy,
      });
      yield* startTurn(runtime, harnessThread);
      yield* fake.takeRequest("prompt");
      const barrier = Effect.gen(function* () {
        yield* fake.emit({
          type: "extension_ui_request",
          method: "notify",
          message: "catalog barrier",
        });
        yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.message === "catalog barrier",
        );
      });
      assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(THREAD_ID));
      const catalogConfig = envText(fake.lastSpawn().env.XCODEAPP_MCP_CATALOG_CONFIG)!;
      const nativeNotifications: string[] = [];
      yield* Effect.promise(async () => {
        const failed = await loadMcpBridge({ catalogConfig, catalogFailure: true });
        await failed.handlers.get("session_start")!(
          { systemPrompt: "" },
          { ui: { notify: (message) => nativeNotifications.push(message) } },
        );
      });
      for (const message of nativeNotifications)
        yield* fake.emit({ type: "extension_ui_request", method: "notify", message });
      yield* barrier;
      assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(THREAD_ID));
      nativeNotifications.length = 0;
      yield* Effect.promise(async () => {
        const bridge = await loadMcpBridge({ catalogConfig });
        await bridge.handlers.get("session_start")!(
          { systemPrompt: "" },
          { ui: { notify: (message) => nativeNotifications.push(message) } },
        );
      });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: nativeNotifications[0],
        },
      });
      yield* barrier;
      assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(THREAD_ID));
      yield* fake.emit({
        type: "extension_ui_request",
        method: "notify",
        message: XCODEAPP_PI_CATALOG_APPLIED_PREFIX + "stale",
      });
      yield* barrier;
      assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(THREAD_ID));
      for (const message of nativeNotifications)
        yield* fake.emit({ type: "extension_ui_request", method: "notify", message });
      yield* barrier;
      assert.deepEqual(yield* sessions.readCatalogEndpointReceipt(THREAD_ID), config);
      yield* sessions.set({ ...config, catalogRevision: 2 });
      for (const message of nativeNotifications)
        yield* fake.emit({ type: "extension_ui_request", method: "notify", message });
      yield* barrier;
      assert.deepEqual(yield* sessions.readCatalogEndpointReceipt(THREAD_ID), config);
      yield* sessions.set({ ...config, nativeRuntimeId: "replacement" });
      for (const message of nativeNotifications)
        yield* fake.emit({ type: "extension_ui_request", method: "notify", message });
      yield* barrier;
      assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(THREAD_ID));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
