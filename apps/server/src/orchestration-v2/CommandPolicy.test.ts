import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2HarnessCapabilities,
  type OrchestrationV2ThreadProjection,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";

import { ClaudeHarnessCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexHarnessCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { CursorHarnessCapabilitiesV2 } from "@xcode/harness-cursor/testing";
import * as CommandPolicy from "./CommandPolicy.ts";

const commandId = CommandId.make("command-policy-test");
const threadId = ThreadId.make("command-policy-thread");
const activeRunId = RunId.make("command-policy-active-run");
const activeAttemptId = RunAttemptId.make("command-policy-active-attempt");
const userMessageId = MessageId.make("command-policy-user-message");

const baseCapabilities: OrchestrationV2HarnessCapabilities = CodexHarnessCapabilitiesV2;

function capabilities(
  override: (current: OrchestrationV2HarnessCapabilities) => OrchestrationV2HarnessCapabilities,
): OrchestrationV2HarnessCapabilities {
  return override(baseCapabilities);
}

function dispatchProjection(
  sessionCapabilities?: OrchestrationV2HarnessCapabilities,
): OrchestrationV2ThreadProjection {
  const harnessThreadId = HarnessThreadId.make("command-policy-harness-thread");
  const harnessSessionId = HarnessSessionId.make("command-policy-harness-session");
  return {
    runs:
      sessionCapabilities === undefined
        ? []
        : [
            {
              id: activeRunId,
              status: "running",
              harnessThreadId,
              activeAttemptId,
              userMessageId,
            },
          ],
    messages: [{ id: userMessageId, text: "first", attachments: [] }],
    harnessThreads:
      sessionCapabilities === undefined ? [] : [{ id: harnessThreadId, harnessSessionId }],
    harnessSessions:
      sessionCapabilities === undefined
        ? []
        : [{ id: harnessSessionId, capabilities: sessionCapabilities }],
    harnessTurns:
      sessionCapabilities === undefined
        ? []
        : [{ runAttemptId: activeAttemptId, status: "running" }],
  } as unknown as OrchestrationV2ThreadProjection;
}

it("resolves automatic message delivery from authoritative provider capabilities", () => {
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "start_immediately" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(baseCapabilities),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(
        capabilities((current) => ({
          ...current,
          turns: {
            ...current.turns,
            supportsActiveSteering: false,
            supportsQueuedMessages: true,
            supportsSteeringByInterruptRestart: true,
          },
        })),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(
        capabilities((current) => ({
          ...current,
          turns: {
            ...current.turns,
            supportsActiveSteering: false,
            supportsQueuedMessages: false,
            supportsSteeringByInterruptRestart: true,
          },
        })),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

it.each(["preparing", "starting"] as const)(
  "queues an automatic message while the handoff run is %s",
  (status) => {
    const projection = dispatchProjection(baseCapabilities);
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        { ...projection, runs: projection.runs.map((run) => ({ ...run, status })) },
        { type: "start_immediately" },
        "auto",
      ),
      { type: "queue_after_active" },
    );
  },
);

it.each([
  ["has not started", []],
  ["is pending", [{ runAttemptId: activeAttemptId, status: "pending" }]],
  ["has completed", [{ runAttemptId: activeAttemptId, status: "completed" }]],
  [
    "belongs to a previous attempt",
    [{ runAttemptId: RunAttemptId.make("previous-attempt"), status: "running" }],
  ],
])("queues only automatic delivery when the active run's provider turn %s", (_, harnessTurns) => {
  const projection = {
    ...dispatchProjection(baseCapabilities),
    harnessTurns,
  } as unknown as OrchestrationV2ThreadProjection;
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, { type: "start_immediately" }, "auto"),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, { type: "start_immediately" }, "steer"),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

// regression: #26695 an interrupt-restart steer cancels Copilot's background agents
it("queues a steer for a provider that cannot steer either way", () => {
  const projection = dispatchProjection(
    capabilities((current) => ({
      ...current,
      turns: {
        ...current.turns,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
      },
    })),
  );
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        projection,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: RunId.make("command-policy-missing-run"),
    }),
    { type: "steer_active", targetRunId: RunId.make("command-policy-missing-run") },
  );
});

// regression: #32606 a slash command steered into a running turn replaced the task
it.each([
  ["/compact", { type: "queue_after_active" }],
  ["/context", { type: "queue_after_active" }],
  [" /context all\n", { type: "queue_after_active" }],
  ["/plugin:review-pr 12", { type: "queue_after_active" }],
  ["/home/me/x.ts fails", { type: "steer_active", targetRunId: activeRunId }],
  ["/ context", { type: "steer_active", targetRunId: activeRunId }],
  ["$skill /context", { type: "steer_active", targetRunId: activeRunId }],
] as const)("steers %j only when it is not a slash command", (text, expected) => {
  const projection = dispatchProjection(baseCapabilities);
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, {
        dispatchMode: { type: "start_immediately" },
        deliveryIntent,
        text,
        attachments: [],
      }),
      expected,
    );
  }
});

it.each(["/compact", " /LOGOUT "])("queues a steer sent while %s runs", (text) => {
  const projection = dispatchProjection(baseCapabilities);
  const maintenance = {
    ...projection,
    messages: [{ id: userMessageId, text, attachments: [] }],
  } as unknown as OrchestrationV2ThreadProjection;
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        maintenance,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(maintenance, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      maintenance,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

const layer = it.layer(CommandPolicy.layer);

layer("CommandPolicyV2", (it) => {
  it.effect("steers a live Cursor turn in place", () =>
    Effect.gen(function* () {
      const policy = yield* CommandPolicy.CommandPolicyV2;
      const result = yield* policy.decideSteeringExecution({
        commandId,
        threadId,
        harnessInstanceId: HarnessInstanceId.make("cursor"),
        capabilities: CursorHarnessCapabilitiesV2,
      });
      assert.equal(result, "active_steering");
    }),
  );

  it.effect("falls back to portable context when Cursor cannot fork natively", () =>
    Effect.gen(function* () {
      const policy = yield* CommandPolicy.CommandPolicyV2;

      const result = yield* policy.decideForkExecution({
        commandId,
        threadId,
        harnessInstanceId: HarnessInstanceId.make("cursor"),
        capabilities: CursorHarnessCapabilitiesV2,
        sameHarness: true,
        hasStrongNativeSource: true,
        hasNativeTurnBoundary: false,
        sourceRunStatus: "completed",
        fromSpecificTurn: true,
        sourceBusy: false,
      });

      assert.equal(result, "portable_context");
    }),
  );

  it.effect.each([
    {
      harness: "codex",
      capabilities: CodexHarnessCapabilitiesV2,
      hasNativeTurnBoundary: true,
      busyStrategy: "native_fork",
    },
    {
      harness: "codex without busy forks",
      capabilities: {
        ...CodexHarnessCapabilitiesV2,
        threads: { ...CodexHarnessCapabilitiesV2.threads, canForkWhileSourceRunning: undefined },
      },
      hasNativeTurnBoundary: true,
      busyStrategy: "portable_context",
    },
    {
      harness: "codex",
      capabilities: CodexHarnessCapabilitiesV2,
      hasNativeTurnBoundary: false,
      busyStrategy: "portable_context",
    },
    {
      harness: "claudeAgent",
      capabilities: ClaudeHarnessCapabilitiesV2,
      hasNativeTurnBoundary: false,
      busyStrategy: "native_fork",
    },
  ] satisfies ReadonlyArray<{
    harness: string;
    capabilities: OrchestrationV2HarnessCapabilities;
    hasNativeTurnBoundary: boolean;
    busyStrategy: CommandPolicy.ForkExecutionPolicyV2;
  }>)(
    "forks a busy $harness source with hasNativeTurnBoundary=$hasNativeTurnBoundary as $busyStrategy",
    ({ capabilities, hasNativeTurnBoundary, busyStrategy }) =>
      Effect.gen(function* () {
        const policy = yield* CommandPolicy.CommandPolicyV2;
        const decide = (sourceBusy: boolean) =>
          policy.decideForkExecution({
            commandId,
            threadId,
            harnessInstanceId: HarnessInstanceId.make("custom-instance"),
            capabilities,
            sameHarness: true,
            hasStrongNativeSource: true,
            hasNativeTurnBoundary,
            sourceRunStatus: "completed",
            fromSpecificTurn: true,
            sourceBusy,
          });

        assert.equal(yield* decide(false), "native_fork");
        assert.equal(yield* decide(true), busyStrategy);
      }),
  );
});
