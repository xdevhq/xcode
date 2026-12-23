import { assert, it } from "@effect/vitest";
import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  MessageId,
  ThreadId,
  type OrchestrationV2InstructionSnapshot,
  type OrchestrationV2HarnessThread,
} from "@xcode/contracts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as AdapterHarness from "@xcode/harness-testing/adapterHarness";
import * as TestHarnessHost from "@xcode/harness-testing/TestHarnessHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { OpenCodeSettings } from "../settings.ts";
import { makeOpenCodeAdapter, OPENCODE_HARNESS } from "./adapter.ts";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const layerTest = AdapterHarness.testLayer();
const OPEN_CODE_TEST_SETTINGS = Schema.decodeSync(OpenCodeSettings)({
  serverUrl: "http://test.invalid",
});

function promiseGate<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function asyncEventStream() {
  const values: Array<{ value: unknown; handled: ReturnType<typeof promiseGate<void>> }> = [];
  const waiters: Array<(value: IteratorResult<unknown>) => void> = [];
  let previousHandled: ReturnType<typeof promiseGate<void>> | undefined;
  let closed = false;
  return {
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
    },
    push(value: unknown) {
      const handled = promiseGate<void>();
      const waiter = waiters.shift();
      if (waiter) {
        previousHandled = handled;
        waiter({ done: false, value });
      } else values.push({ value, handled });
      return handled.promise;
    },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            previousHandled?.resolve();
            if (closed) return Promise.resolve({ done: true as const, value: undefined });
            const entry = values.shift();
            if (entry !== undefined) {
              previousHandled = entry.handled;
              return Promise.resolve({ done: false as const, value: entry.value });
            }
            return new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve));
          },
        };
      },
    },
  };
}

const makeOpenCodeRuntimeHarness = Effect.fn("makeOpenCodeRuntimeHarness")(function* (
  suffix: string,
  nativeSessionId: string,
  client: object,
  external = true,
) {
  const instanceId = HarnessInstanceId.make(`opencode-${suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${suffix}`);
  const modelSelection = {
    instanceId,
    model: "anthropic/claude-sonnet",
    options: [],
  };
  const policy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const adapter = yield* makeOpenCodeAdapter({
    instanceId,
    settings: OPEN_CODE_TEST_SETTINGS,
    environment: {},
  }).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
      connectToOpenCodeServer: () =>
        Effect.succeed({
          url: "http://test.invalid",
          version: "1.14.19",
          external,
          exitCode: null,
        }),
      createOpenCodeSdkClient: () => Effect.succeed(client),
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
    Effect.provide(TestHarnessHost.layer({ cwd: "/workspace" })),
  );
  const runtime = yield* adapter.openSession({
    threadId,
    harnessSessionId: HarnessSessionId.make(`session-opencode-${suffix}`),
    modelSelection,
    runtimePolicy: policy,
  });
  const harnessThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: policy,
  });
  const now = yield* DateTime.now;
  const startTurn = (
    text = "hello",
    startHarnessThread: OrchestrationV2HarnessThread = harnessThread,
    instructionSnapshot?: OrchestrationV2InstructionSnapshot,
  ) =>
    runtime.startTurn({
      ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
      appThread: {
        id: threadId,
        projectId: ProjectId.make(`project-opencode-${suffix}`),
        title: suffix,
        harnessInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: policy.interactionMode,
        branch: null,
        worktreePath: null,
        activeHarnessThreadId: harnessThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-opencode-${suffix}`),
      runOrdinal: 1,
      harnessTurnOrdinal: 1,
      attemptId: RunAttemptId.make(`attempt-opencode-${suffix}`),
      rootNodeId: NodeId.make(`node-opencode-${suffix}`),
      harnessThread: startHarnessThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-opencode-${suffix}`),
        text,
        attachments: [],
      },
      modelSelection,
      runtimePolicy: policy,
    });
  return { harnessThread, runtime, startTurn };
});

it.effect("cleans abandoned native descendants before registering their root thread", () =>
  Effect.gen(function* () {
    const aborted: string[] = [];
    const harness = yield* makeOpenCodeRuntimeHarness("abandoned-root", "ses_other", {
      event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
      session: {
        create: async () => ({ data: { id: "ses_other", time: { created: 1, updated: 1 } } }),
        children: async (input: { sessionID: string }) => ({
          data: input.sessionID === "ses_abandoned" ? [{ id: "ses_abandoned_child" }] : [],
        }),
        abort: async (input: { sessionID: string }) => {
          aborted.push(input.sessionID);
          return { data: true };
        },
      },
    });
    yield* harness.runtime.interruptTurn({
      harnessThread: {
        ...harness.harnessThread,
        nativeThreadRef: {
          driver: OPENCODE_HARNESS,
          nativeId: "ses_abandoned",
          strength: "strong",
        },
      },
      harnessTurnId: HarnessTurnId.make("harness-turn:abandoned"),
      requestRuntimeRestart: true,
    });
    assert.deepEqual(aborted, ["ses_abandoned", "ses_abandoned_child"]);
    // The same runtime session remains usable for another registered thread.
    assert.isTrue(
      Exit.isSuccess(
        yield* harness.runtime
          .interruptTurn({
            harnessThread: harness.harnessThread,
            harnessTurnId: HarnessTurnId.make("harness-turn:none"),
            requestRuntimeRestart: true,
          })
          .pipe(Effect.exit),
      ),
    );
  }).pipe(Effect.provide(layerTest)),
);

const managedInstructions: OrchestrationV2InstructionSnapshot = {
  configurationHash: "config-1",
  resourceRevision: "resources-1",
  memoryEpoch: 0,
  roleInstructions: "Investigate the assigned task and report evidence.",
  toolIds: ["report"],
  skillIds: [],
};

it.effect(
  "external shutdown detaches active OpenCode 1 work without aborting roots or descendants",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      yield* Effect.gen(function* () {
        const events = asyncEventStream();
        const harness = yield* makeOpenCodeRuntimeHarness("detach", "root", {
          event: {
            subscribe: async (_: unknown, options: { signal: AbortSignal }) => {
              options.signal.addEventListener(
                "abort",
                () => {
                  calls.push("unsubscribe");
                  events.close();
                },
                { once: true },
              );
              return { stream: events.stream };
            },
          },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async () => ({ data: true }),
            abort: async () => {
              calls.push("abort");
              return { data: true };
            },
            children: async () => {
              calls.push("children");
              return { data: [{ id: "child" }] };
            },
          },
        });
        assert.equal(harness.runtime.detachThreadPolicy, "detach");
        yield* harness.startTurn();
      }).pipe(Effect.scoped);
      assert.deepEqual(calls, ["unsubscribe"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([true, false])(
  "OpenCode 1 explicit termination requires root and descendant confirmation, confirmed=%s",
  (confirmed) =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const events = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("termination", "root", {
        event: { subscribe: async () => ({ stream: events.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          abort: async ({ sessionID }: { sessionID: string }) => {
            calls.push(sessionID);
            return { data: sessionID === "root" || confirmed };
          },
          children: async ({ sessionID }: { sessionID: string }) => ({
            data: sessionID === "root" ? [{ id: "child" }] : [],
          }),
        },
      });
      if (confirmed) yield* harness.runtime.terminateSession!;
      else
        assert.equal(
          (yield* harness.runtime.terminateSession!.pipe(Effect.flip))._tag,
          "HarnessAdapterProtocolError",
        );
      assert.deepEqual(calls, ["root", "child"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each([true, false])(
  "OpenCode 1 receipts follow the actual system prompt acknowledgement, accepted=%s",
  (accepted) =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      const systems: string[] = [];
      const harness = yield* makeOpenCodeRuntimeHarness("instructions", "root", {
        event: { subscribe: async () => ({ stream: events.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async ({ system }: { system: string }) => {
            systems.push(system);
            if (!accepted) throw new Error("rejected");
            return { data: true };
          },
        },
      });
      assert.isUndefined(
        yield* harness.runtime.getAppliedInstructions!({ harnessThread: harness.harnessThread }),
      );
      const start = harness.startTurn("hello", harness.harnessThread, managedInstructions);
      if (accepted) yield* start;
      else yield* start.pipe(Effect.flip);
      assert.equal(systems.length, 1);
      assert.include(systems[0]!, managedInstructions.roleInstructions);
      assert.notInclude(systems[0]!, "delegate_task");
      const receipt = yield* harness.runtime.getAppliedInstructions!({
        harnessThread: harness.harnessThread,
      });
      assert.deepEqual(receipt, accepted ? managedInstructions : undefined);
      if (receipt !== undefined) {
        assert.isTrue(Object.isFrozen(receipt));
        assert.isTrue(Object.isFrozen(receipt.toolIds));
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("OpenCode 1 applies the next revision in the next native system prompt", () =>
  Effect.gen(function* () {
    const events = asyncEventStream();
    const systems: string[] = [];
    const harness = yield* makeOpenCodeRuntimeHarness("revision", "root", {
      event: { subscribe: async () => ({ stream: events.stream }) },
      session: {
        create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
        promptAsync: async ({ system }: { system: string }) => {
          systems.push(system);
          return { data: true };
        },
      },
    });
    yield* harness.startTurn("first", harness.harnessThread, managedInstructions);
    yield* Effect.promise(() =>
      events.push({
        type: "session.error",
        properties: {
          sessionID: "root",
          error: { name: "UnknownError", data: { message: "first failed" } },
        },
      }),
    );
    const next = {
      ...managedInstructions,
      configurationHash: "config-next",
      resourceRevision: "resources-next",
      roleInstructions: "Apply the new role instructions.",
    };
    yield* harness.startTurn("second", harness.harnessThread, next);
    assert.equal(systems.length, 2);
    assert.include(systems[1]!, next.roleInstructions);
    assert.notInclude(systems[1]!, managedInstructions.roleInstructions);
    assert.deepEqual(
      yield* harness.runtime.getAppliedInstructions!({ harnessThread: harness.harnessThread }),
      next,
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "OpenCode 1 rejected Stop retains the active turn and never submits a replacement prompt",
  () =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      let prompts = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("uncertain-stop", "root", {
        event: { subscribe: async () => ({ stream: events.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => {
            prompts++;
            return { data: true };
          },
          abort: async () => ({ data: false }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn("hello", harness.harnessThread, managedInstructions);
      const active = yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "harness_turn.updated" && event.harnessTurn.status === "running",
        ),
        Stream.runHead,
      );
      if (active._tag !== "Some" || active.value.type !== "harness_turn.updated")
        throw new Error("Missing active turn");
      yield* harness.runtime
        .interruptTurn({
          harnessThread: harness.harnessThread,
          harnessTurnId: active.value.harnessTurn.id,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.flip);
      yield* harness
        .startTurn("replacement", harness.harnessThread, {
          ...managedInstructions,
          resourceRevision: "replacement",
        })
        .pipe(Effect.flip);
      assert.equal(prompts, 1);
      assert.deepEqual(
        yield* harness.runtime.getAppliedInstructions!({ harnessThread: harness.harnessThread }),
        managedInstructions,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("OpenCode 1 clears a previous receipt before a rejected same-revision turn", () =>
  Effect.gen(function* () {
    const events = asyncEventStream();
    let promptCount = 0;
    const test = yield* makeOpenCodeRuntimeHarness("stale-review", "root", {
      event: { subscribe: async () => ({ stream: events.stream }) },
      session: {
        create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
        promptAsync: async () => {
          if (++promptCount === 2) throw new Error("rejected");
          return { data: true };
        },
      },
    });
    yield* test.startTurn("first", test.harnessThread, managedInstructions);
    yield* Effect.promise(() =>
      events.push({
        type: "session.error",
        properties: {
          sessionID: "root",
          error: { name: "UnknownError", data: { message: "failed" } },
        },
      }),
    );
    yield* test.startTurn("second", test.harnessThread, managedInstructions).pipe(Effect.flip);
    assert.isUndefined(
      yield* test.runtime.getAppliedInstructions!({ harnessThread: test.harnessThread }),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
it.effect(
  "OpenCode 1 ignores an older delayed prompt acknowledgement after a newer turn starts",
  () =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      let promptCount = 0;
      const entered = promiseGate<void>();
      const release = promiseGate<void>();
      const test = yield* makeOpenCodeRuntimeHarness("late-review", "root", {
        event: { subscribe: async () => ({ stream: events.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => {
            if (++promptCount === 1) {
              entered.resolve();
              await release.promise;
            }
            return { data: true };
          },
        },
      });
      const first = yield* test
        .startTurn("first", test.harnessThread, managedInstructions)
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => entered.promise);
      yield* Effect.promise(() =>
        events.push({
          type: "session.error",
          properties: {
            sessionID: "root",
            error: { name: "UnknownError", data: { message: "failed" } },
          },
        }),
      );
      const next = {
        ...managedInstructions,
        resourceRevision: "newer",
        roleInstructions: "Do task B",
      };
      yield* test.startTurn("second", test.harnessThread, next);
      release.resolve();
      yield* Fiber.join(first);
      assert.deepEqual(
        yield* test.runtime.getAppliedInstructions!({ harnessThread: test.harnessThread }),
        next,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("OpenCode 1 clears the previous receipt for unsupported managed compaction", () =>
  Effect.gen(function* () {
    const events = asyncEventStream();
    let prompts = 0;
    const test = yield* makeOpenCodeRuntimeHarness("no-injection", "root", {
      event: { subscribe: async () => ({ stream: events.stream }) },
      session: {
        create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
        promptAsync: async () => {
          prompts++;
          return { data: true };
        },
      },
    });
    yield* test.startTurn("first", test.harnessThread, managedInstructions);
    yield* Effect.promise(() =>
      events.push({
        type: "session.error",
        properties: {
          sessionID: "root",
          error: { name: "UnknownError", data: { message: "first failed" } },
        },
      }),
    );
    yield* test.startTurn("/compact", test.harnessThread, managedInstructions).pipe(Effect.flip);
    assert.isUndefined(
      yield* test.runtime.getAppliedInstructions!({ harnessThread: test.harnessThread }),
    );
    assert.equal(prompts, 1);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each(["connected", "failed", "rejected", "external", "replaced"] as const)(
  "OpenCode 1 catalog delivery uses native MCP config acknowledgement: %s",
  (mode) =>
    Effect.gen(function* () {
      const sessions = yield* McpHarnessSessions.McpHarnessSessions;
      const threadId = ThreadId.make("thread-opencode-catalog");
      const config = {
        environmentId: EnvironmentId.make("environment"),
        threadId,
        harnessSessionId: "mcp-catalog",
        harnessInstanceId: HarnessInstanceId.make("opencode-catalog"),
        nativeRuntimeId: "native-runtime-catalog",
        endpoint: "http://xcode.test/mcp",
        catalogEndpoint: "http://xcode.test/mcp/catalog/mcp-catalog",
        authorizationHeader: "Bearer test-catalog-only",
        browserToolsAvailable: false,
      };
      yield* sessions.set(config);
      const writes: Array<unknown> = [];
      const catalogEntered = promiseGate<void>();
      const catalogRelease = promiseGate<void>();
      const client = createOpencodeClient({
        baseUrl: "http://opencode.test",
        throwOnError: true,
        fetch: async (request, init) => {
          const body: unknown = await new Request(request, init).json();
          writes.push(body);
          const catalog = writes.length === 2;
          if (catalog && mode === "replaced") {
            catalogEntered.resolve();
            await catalogRelease.promise;
          }
          return new Response(
            JSON.stringify({
              [catalog ? "xcode_catalog" : "xcode"]: {
                status: catalog && mode === "failed" ? "failed" : "connected",
                ...(catalog && mode === "failed" ? { error: "unavailable" } : {}),
              },
            }),
            {
              status: catalog && mode === "rejected" ? 500 : 200,
              headers: { "content-type": "application/json" },
            },
          );
        },
      });
      const events = asyncEventStream();
      const systems: string[] = [];
      const opening = yield* makeOpenCodeRuntimeHarness(
        "catalog",
        "root",
        {
          mcp: client.mcp,
          event: { subscribe: async () => ({ stream: events.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async ({ system }: { system: string }) => {
              systems.push(system);
              return { data: true };
            },
          },
        },
        mode === "external",
      ).pipe(Effect.forkChild);
      if (mode === "replaced") {
        yield* Effect.promise(() => catalogEntered.promise);
        yield* sessions.set({ ...config, nativeRuntimeId: "replacement-runtime" });
        catalogRelease.resolve();
      }
      const harness = yield* Fiber.join(opening);
      assert.strictEqual(
        yield* sessions.readCatalogEndpointReceipt(threadId),
        mode === "connected" ? config : undefined,
      );
      assert.deepEqual(
        writes,
        mode === "external"
          ? []
          : [
              {
                name: "xcode",
                config: {
                  type: "remote",
                  url: config.endpoint,
                  headers: { Authorization: config.authorizationHeader },
                  oauth: false,
                },
              },
              {
                name: "xcode_catalog",
                config: {
                  type: "remote",
                  url: config.catalogEndpoint,
                  headers: { Authorization: config.authorizationHeader },
                  oauth: false,
                },
              },
            ],
      );
      yield* harness.startTurn();
      assert.equal(systems.length, 1);
      assert.notInclude(systems[0]!, config.authorizationHeader);
      assert.notInclude(systems[0]!, config.catalogEndpoint);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
