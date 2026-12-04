import {
  TurnItemId,
  NodeId,
  MessageId,
  HarnessInstanceId,
  HarnessThreadId,
  HarnessSessionId,
  HarnessDriverKind,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { createModelCapabilities, createModelSelection } from "@xcode/shared/model";
import { usageLimitBlockedRun } from "@xcode/shared/orchestrationV2ThreadError";
import { decodeOptions, mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import {
  canResumeThread,
  deriveReportedModelSelection,
  deriveLatestThreadRun,
  deriveHarnessSubagentStatus,
  deriveHarnessExtensionStatuses,
  deriveResumableRunId,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  pendingHarnessStartup,
  deriveThreadRuntime,
  formatModelSelectionEffort,
  formatHarnessSubagentStatus,
  formatSubagentEffort,
  isBackgroundWorkStopPending,
  presentPendingBackgroundWork,
  presentHarnessGoal,
  presentRunStop,
  readSelectedEffortValue,
  threadRuntimeHasInterruptibleRun,
} from "./threadExecution.ts";

const now = DateTime.makeUnsafe("2026-07-28T10:00:00.000Z");

function request(
  id: string,
  status: OrchestrationV2RuntimeRequest["status"],
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node-${id}`),
    harnessTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status,
    responseCapability: { type: "not_resumable", reason: "Session ended." },
    createdAt: now,
    resolvedAt: status === "pending" ? null : now,
  };
}

function run(id: string, ordinal: number, status: OrchestrationV2RunStatus) {
  return {
    id: RunId.make(id),
    threadId: v2Projection.thread.id,
    ordinal,
    harnessInstanceId: v2Projection.thread.harnessInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    harnessThreadId: null,
    userMessageId: MessageId.make(`message-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: status === "queued" ? null : now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

describe("thread execution presentation", () => {
  it("shows extension statuses only from the selected provider's current live session", () => {
    const instanceId = v2Projection.thread.modelSelection.instanceId;
    const harnessThreadId = HarnessThreadId.make("native-status-thread");
    const sessionId = HarnessSessionId.make("native-status-session");
    const statuses = [{ key: "watch", text: "Watching" }];
    const projection = {
      thread: { ...v2Projection.thread, activeHarnessThreadId: harnessThreadId },
      harnessThreads: [
        { id: harnessThreadId, harnessSessionId: sessionId, harnessInstanceId: instanceId },
      ],
      harnessSessions: [
        {
          id: sessionId,
          harnessInstanceId: instanceId,
          status: "ready" as const,
          extensionStatuses: statuses,
        },
      ],
    };
    expect(deriveHarnessExtensionStatuses(projection)).toEqual(statuses);
    expect(
      deriveHarnessExtensionStatuses({
        ...projection,
        harnessSessions: [
          ...projection.harnessSessions,
          {
            ...projection.harnessSessions[0]!,
            id: HarnessSessionId.make("unrelated"),
            extensionStatuses: [{ key: "wrong", text: "Wrong session" }],
          },
        ],
      }),
    ).toEqual(statuses);
    expect(
      deriveHarnessExtensionStatuses({
        ...projection,
        harnessSessions: [{ ...projection.harnessSessions[0]!, status: "stopped" }],
      }),
    ).toEqual([]);
    expect(
      deriveHarnessExtensionStatuses({
        ...projection,
        harnessSessions: [{ ...projection.harnessSessions[0]!, status: "error" }],
      }),
    ).toEqual(statuses);
    expect(
      deriveHarnessExtensionStatuses({
        ...projection,
        harnessSessions: [
          { ...projection.harnessSessions[0]!, status: "error", extensionStatuses: [] },
        ],
      }),
    ).toEqual([]);
    expect(
      deriveHarnessExtensionStatuses({
        ...projection,
        harnessSessions: [{ ...projection.harnessSessions[0]!, extensionStatuses: undefined }],
      }),
    ).toEqual([]);
    expect(
      deriveHarnessExtensionStatuses({
        ...projection,
        thread: {
          ...projection.thread,
          modelSelection: { instanceId: HarnessInstanceId.make("other"), model: "default" },
        },
      }),
    ).toEqual([]);
    expect(deriveHarnessExtensionStatuses(null)).toEqual([]);
  });

  it("derives the current root failure without inheriting errors from children or previous runs", () => {
    const failed = { ...run("limited", 1, "failed"), rootNodeId: NodeId.make("root") };
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      harnessThreadId: null,
      harnessTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed], turnItems: [item] };
    expect(deriveThreadRuntime(projection)).toMatchObject({
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
      lastErrorSource: "limit-error@2026-07-28T10:00:00.000Z",
    });
    // A retried run fails again through the same item, so only its failure time tells it apart.
    const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
    const source = (input: Partial<Parameters<typeof deriveThreadRuntime>[0]>) =>
      deriveThreadRuntime({ ...projection, ...input })?.lastErrorSource;
    expect(source({ turnItems: [{ ...item, completedAt: later, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:05:00.000Z",
    );
    expect(source({ turnItems: [{ ...item, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    const session = (lastError: string) => ({
      id: HarnessSessionId.make("failed-session"),
      driver: HarnessDriverKind.make("pi"),
      harnessInstanceId: v2Projection.thread.harnessInstanceId,
      status: "error" as const,
      cwd: "/repo",
      model: null,
      capabilities: {} as never,
      createdAt: now,
      updatedAt: later,
      lastError,
    });
    // A session that repeats the failure keeps its source, whatever the session's own updates.
    expect(source({ harnessSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    // Otherwise a session error belongs to the latest ended run, kept while a newer run starts.
    const ended = { ...failed, completedAt: now };
    const starting = [ended, run("next", 2, "starting")];
    expect(source({ runs: [ended], harnessSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, harnessSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, harnessSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    expect(
      deriveThreadRuntime({
        ...projection,
        turnItems: [{ ...item, nodeId: NodeId.make("child") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({
        ...projection,
        runs: [{ ...failed, rootNodeId: NodeId.make("new-root") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, run("new", 2, "running")] }),
    ).toMatchObject({ status: "running", lastError: null, lastErrorClass: null });
  });

  it.each([
    {
      name: "a provider without native resume",
      nativeResume: false,
      delivered: true,
      resumes: false,
    },
    { name: "an undelivered message", nativeResume: false, delivered: false, resumes: true },
    { name: "a provider with native resume", nativeResume: true, delivered: true, resumes: true },
    {
      name: "a session from an older server",
      nativeResume: undefined,
      delivered: true,
      resumes: true,
    },
  ])("offers to resume an interrupted run on $name", ({ nativeResume, delivered, resumes }) => {
    const harnessThreadId = HarnessThreadId.make("stopped-thread");
    const sessionId = HarnessSessionId.make("stopped-session");
    const attemptId = RunAttemptId.make("stopped-attempt");
    const stopped = { ...run("stopped", 1, "interrupted"), harnessThreadId };
    const projection = {
      ...v2Projection,
      runs: [stopped],
      attempts: [{ id: attemptId, runId: stopped.id, attemptOrdinal: 1, reason: "initial" }],
      harnessTurns: delivered ? [{ runAttemptId: attemptId }] : [],
      harnessThreads: [{ id: harnessThreadId, harnessSessionId: sessionId }],
      harnessSessions: [
        { id: sessionId, capabilities: { turns: { supportsNativeResume: nativeResume } } },
      ],
    } as unknown as typeof v2Projection;
    expect(deriveResumableRunId(projection, null)).toBe(resumes ? stopped.id : null);
  });

  // regression: #15029 working timers no longer reset on every background wake
  it("counts a wake run's activity from the start of the work it continues", () => {
    const workStartedAt = DateTime.makeUnsafe("2026-07-28T09:20:00.000Z");
    const wake = { ...run("wake", 2, "running"), workStartedAt };
    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [run("prompt", 1, "completed"), wake] })
        ?.activityStartedAt,
    ).toBe("2026-07-28T09:20:00.000Z");
    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [run("prompt", 1, "running")] })
        ?.activityStartedAt,
    ).toBe("2026-07-28T10:00:00.000Z");
  });

  it("keeps a subscription limit visible while later messages stay queued", () => {
    const failed = {
      ...run("limited", 1, "failed"),
      rootNodeId: NodeId.make("root"),
      completedAt: now,
    };
    const queued = run("queued", 2, "queued");
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      harnessThreadId: null,
      harnessTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed, queued], turnItems: [item] };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "failed",
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    const cancelledQueued = {
      ...run("cancelled-queued", 3, "cancelled"),
      startedAt: null,
      completedAt: now,
    };
    expect(
      usageLimitBlockedRun([failed, queued, cancelledQueued], projection.turnItems, null)?.id,
    ).toBe(failed.id);
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, queued, cancelledQueued] }),
    ).toMatchObject({ status: "failed", lastErrorClass: "usage_limit" });
    const harnessError = {
      ...projection,
      turnItems: [{ ...item, failure: { ...item.failure, class: "harness_error" as const } }],
    };
    expect(deriveThreadRuntime(harnessError)).toMatchObject({
      status: "queued",
      lastErrorClass: null,
    });
    expect(deriveResumableRunId(harnessError, deriveThreadRuntime(harnessError))).toBeNull();
  });

  it("keeps live activity attached to an executing run when a newer run is queued", () => {
    const runningRun = run("run-running", 1, "running");
    const queuedRun = run("run-queued", 2, "queued");
    const projection = { ...v2Projection, runs: [queuedRun, runningRun], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(queuedRun.id);
    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: runningRun.id,
      status: "running",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "running",
      activeRunId: runningRun.id,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(true);
  });

  it("marks an open run whose provider turn already ended", () => {
    const attemptId = RunAttemptId.make("attempt-open");
    const openRun = { ...run("run-open", 1, "running"), activeAttemptId: attemptId };
    const harnessTurn = (status: "running" | "failed") => ({
      id: HarnessTurnId.make("harness-turn-open"),
      harnessThreadId: HarnessThreadId.make("harness-thread-open"),
      nodeId: NodeId.make("node-open"),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status,
      startedAt: now,
      completedAt: status === "running" ? null : now,
    });
    const projection = (status: "running" | "failed") => ({
      ...v2Projection,
      runs: [openRun],
      harnessTurns: [harnessTurn(status)],
      updatedAt: now,
    });

    expect(deriveThreadActivityRun(projection("running"))?.turnEnded).toBeUndefined();
    expect(deriveThreadActivityRun(projection("failed"))).toMatchObject({
      status: "running",
      turnEnded: true,
    });
  });

  // The server marks a run running before the provider opens, which can take minutes.
  it("labels an open run whose provider has not started a turn", () => {
    const attemptId = RunAttemptId.make("attempt-starting");
    const openRun = { ...run("run-starting", 1, "running"), activeAttemptId: attemptId };
    const session = {
      id: HarnessSessionId.make("session-starting"),
      driver: HarnessDriverKind.make("claudeAgent"),
      harnessInstanceId: openRun.harnessInstanceId,
      status: "starting" as const,
      cwd: "/repo",
      model: null,
      // The label reads only the driver.
      capabilities: {} as never,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const starting = { ...v2Projection, runs: [openRun], harnessSessions: [session] };

    expect(deriveThreadActivityRun(starting)?.harnessStartingLabel).toBe("Starting Claude");
    expect(deriveThreadActivityRun(starting)?.harnessStarting).toEqual({
      instanceId: openRun.harnessInstanceId,
      driver: session.driver,
    });
    expect(
      deriveThreadActivityRun({
        ...starting,
        harnessSessions: [{ ...session, startupPhase: "plugins" }],
      })?.harnessStartingLabel,
    ).toBe("Loading Claude plugins");
    expect(
      deriveThreadActivityRun({
        ...starting,
        harnessSessions: [{ ...session, startupPhase: "a-later-server's-phase" }],
      })?.harnessStartingLabel,
    ).toBe("Starting Claude");
    // A session shared by several threads shows its phase only on the thread it names.
    const sharedPhase = (threadId: ThreadId) =>
      deriveThreadActivityRun({
        ...starting,
        harnessSessions: [{ ...session, startupPhase: "mcp", startupPhaseThreadId: threadId }],
      })?.harnessStartingLabel;
    expect(sharedPhase(v2Projection.thread.id)).toBe("Starting Claude MCP servers");
    expect(sharedPhase(ThreadId.make("another-thread"))).toBe("Starting Claude");
    expect(
      deriveThreadActivityRun({ ...starting, harnessSessions: [] })?.harnessStartingLabel,
    ).toBe("Starting");
    // Before its session exists, the run still names its provider from the instances the client knows.
    const unopened = deriveThreadActivityRun({ ...starting, harnessSessions: [] }, [
      { instanceId: openRun.harnessInstanceId, driver: session.driver },
    ]);
    expect(unopened?.harnessStartingLabel).toBe("Starting Claude");
    expect(unopened?.harnessStarting).toEqual({
      instanceId: openRun.harnessInstanceId,
      driver: session.driver,
    });
    // A live session reaches its turn at once, so only a reported step shows before it.
    const live = { ...starting, harnessSessions: [{ ...session, status: "ready" as const }] };
    expect(deriveThreadActivityRun(live)?.harnessStartingLabel).toBeUndefined();
    expect(
      deriveThreadActivityRun({
        ...live,
        harnessSessions: [{ ...session, status: "ready" as const, startupPhase: "launch" }],
      })?.harnessStartingLabel,
    ).toBe("Starting Claude");
    expect(
      deriveThreadActivityRun({
        ...starting,
        harnessSessions: [{ ...session, status: "stopped" as const }],
      })?.harnessStartingLabel,
    ).toBe("Starting Claude");
    expect(pendingHarnessStartup(live, openRun.harnessInstanceId)).toBeNull();
    // Another provider's live session does not launch the one a send switches to.
    expect(pendingHarnessStartup(live, HarnessInstanceId.make("other-harness"))).toEqual({
      phase: undefined,
    });
    expect(pendingHarnessStartup(starting, openRun.harnessInstanceId)).toEqual({
      phase: undefined,
    });
    expect(pendingHarnessStartup(null, openRun.harnessInstanceId)).toEqual({ phase: undefined });
    // A live session whose process is gone says so before the send reaches the server.
    expect(
      pendingHarnessStartup(
        { ...live, harnessSessions: [{ ...session, status: "ready", startupPhase: "launch" }] },
        openRun.harnessInstanceId,
      ),
    ).toEqual({ phase: "launch" });
    // A step another thread's start reported does not hold this thread's send.
    expect(
      pendingHarnessStartup(
        {
          ...live,
          harnessSessions: [
            {
              ...session,
              status: "ready",
              startupPhase: "mcp",
              startupPhaseThreadId: ThreadId.make("another-thread"),
            },
          ],
        },
        openRun.harnessInstanceId,
      ),
    ).toBeNull();

    const harnessTurnId = HarnessTurnId.make("harness-turn-starting");
    const turnStarted = {
      ...starting,
      harnessTurns: [
        {
          id: harnessTurnId,
          harnessThreadId: HarnessThreadId.make("harness-thread-starting"),
          nodeId: NodeId.make("node-starting"),
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running" as const,
          startedAt: now,
          completedAt: null,
        },
      ],
    };
    expect(deriveThreadActivityRun(turnStarted)?.harnessStartingLabel).toBeUndefined();

    // A provider can still be preparing after its turn opens; its phase shows until the first output.
    const connecting = {
      ...turnStarted,
      harnessSessions: [{ ...session, startupPhase: "connecting" }],
    };
    expect(deriveThreadActivityRun(connecting)?.harnessStartingLabel).toBe("Connecting to Claude");
    const reasoning = {
      id: TurnItemId.make("first-output"),
      threadId: v2Projection.thread.id,
      runId: openRun.id,
      nodeId: null,
      harnessThreadId: null,
      harnessTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "reasoning" as const,
      status: "running" as const,
      streaming: true,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    expect(
      deriveThreadActivityRun({ ...connecting, turnItems: [reasoning] })?.harnessStartingLabel,
    ).toBeUndefined();
  });

  it("presents a held queue as the stopped run instead of queued work", () => {
    const interrupted = { ...run("run-interrupted", 1, "interrupted"), completedAt: now };
    const held = { ...run("run-held", 2, "queued"), queueHeld: true };
    const projection = { ...v2Projection, runs: [interrupted, held], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "interrupted",
      activeRunId: null,
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(interrupted.id);

    const resumed = { ...projection, runs: [interrupted, { ...held, queueHeld: false }] };
    expect(deriveThreadRuntime(resumed)).toMatchObject({ status: "queued" });

    const onlyHeld = {
      ...projection,
      runs: [held],
      thread: { ...projection.thread, activeHarnessThreadId: null },
    };
    expect(deriveLatestThreadRun(onlyHeld)).toBeNull();
    expect(deriveThreadRuntime(onlyHeld)).toBeNull();
  });

  it.each([
    { name: "no requests", requests: [], runId: "run-stopped", held: false, expected: true },
    {
      name: "a pending request",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: false,
      expected: false,
    },
    {
      name: "only a resolved request",
      requests: [request("approval", "resolved")],
      runId: "run-stopped",
      held: false,
      expected: true,
    },
    {
      name: "a held queue behind a blocked continuation",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: true,
      expected: false,
    },
    {
      name: "a held queue with no run to continue",
      requests: [request("approval", "pending")],
      runId: null,
      held: true,
      expected: true,
    },
    { name: "nothing to resume", requests: [], runId: null, held: false, expected: false },
  ])("decides whether Resume can start with $name", ({ requests, runId, held, expected }) => {
    expect(
      canResumeThread(
        { runtimeRequests: requests },
        runId === null ? null : RunId.make(runId),
        held,
      ),
    ).toBe(expected);
  });

  it("does not expose a queued-only run as interruptible", () => {
    const queuedRun = run("run-queued", 1, "queued");
    const projection = { ...v2Projection, runs: [queuedRun], updatedAt: now };

    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: queuedRun.id,
      status: "queued",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "queued",
      activeRunId: null,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(false);
  });
});

describe("presentRunStop", () => {
  const signal = (type: "run_interrupt_request" | "run_interrupt_result", runId: RunId) => ({
    id: TurnItemId.make(`${type}:${runId}`),
    threadId: v2Projection.thread.id,
    runId,
    nodeId: null,
    harnessThreadId: null,
    harnessTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: type === "run_interrupt_result" ? ("interrupted" as const) : ("completed" as const),
    title: "Interrupt",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type,
    message: "Stopped by user",
  });
  const running = run("run-stopping", 1, "running");
  const request = signal("run_interrupt_request", running.id);

  it.each([
    { name: "no Stop", runs: [running], turnItems: [], state: null },
    {
      name: "a Stop the agent is winding down",
      runs: [running],
      turnItems: [request],
      state: "stopping",
    },
    {
      name: "a Stop the provider never confirmed",
      runs: [running],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a Stop that ended the run",
      runs: [running],
      turnItems: [request, signal("run_interrupt_result", running.id)],
      state: null,
    },
    {
      name: "a settled run's background work still stopping",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [request],
      state: null,
    },
    {
      name: "a settled run whose background work ignored Stop",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a settled run whose background work ignored Stop, with a queued follow-up",
      runs: [
        { ...running, status: "completed" as const, completedAt: now },
        run("run-queued", 2, "queued"),
      ],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
  ])("presents $name", ({ runs, turnItems, state }) => {
    expect(presentRunStop({ runs, turnItems })?.state ?? null).toBe(state);
  });
});

describe("deriveRunlessWorkStartedAt", () => {
  const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
  const rootTurn = (
    status: OrchestrationV2ExecutionNode["status"],
    startedAt = now,
  ): OrchestrationV2ExecutionNode => ({
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn",
    status,
    countsForRun: false,
    harnessThreadId: null,
    harnessTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt,
    completedAt: null,
  });

  const nativeChild = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource: "harness" as const,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
  };

  it("times a harness-native subagent from its runless root turn while it works", () => {
    const projection = {
      ...nativeChild,
      thread: {
        ...nativeChild.thread,
        activeHarnessThreadId: HarnessThreadId.make("native-child"),
      },
      nodes: [rootTurn("running", later)],
    };
    expect(deriveRunlessWorkStartedAt(projection)).toBe("2026-07-28T10:05:00.000Z");
    expect(deriveThreadRuntime(projection)).toBeNull();
  });

  it("ignores root turns that belong to a run, and threads the provider does not run", () => {
    const owned = { ...rootTurn("running"), runId: RunId.make("run-1") };
    expect(deriveRunlessWorkStartedAt({ ...nativeChild, nodes: [owned] })).toBeNull();
    expect(
      deriveRunlessWorkStartedAt({ ...v2Projection, nodes: [rootTurn("running")] }),
    ).toBeNull();
  });
});

describe("deriveHarnessSubagentStatus", () => {
  const root = {
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn" as const,
    status: "completed" as const,
    countsForRun: false,
    harnessThreadId: null,
    harnessTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: now,
  };
  const child = (creationSource: "harness" | "mcp") => ({
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
    nodes: [root],
  });

  it("leaves X Code delegated tasks and ordinary threads alone", () => {
    expect(deriveHarnessSubagentStatus(child("mcp"))).toBeNull();
    expect(deriveHarnessSubagentStatus({ ...v2Projection, nodes: [root] })).toBeNull();
  });
});

describe("harness-reported model selection", () => {
  const selected = v2Projection.thread.modelSelection;
  const reported = { ...selected, options: [{ id: "reasoningEffort", value: "default" }] };
  const harnessThread = {
    id: HarnessThreadId.make("active"),
    driver: HarnessDriverKind.make("codex"),
    harnessInstanceId: selected.instanceId,
    harnessSessionId: HarnessSessionId.make("session"),
    appThreadId: v2Projection.thread.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    nativeMetadata: { modelSelection: reported },
  };
  const projection = {
    ...v2Projection,
    thread: { ...v2Projection.thread, activeHarnessThreadId: harnessThread.id },
    harnessThreads: [harnessThread],
  };

  it("reads only the active provider thread's reported selection", () => {
    expect(deriveReportedModelSelection(projection)).toBe(reported);
    expect(
      deriveReportedModelSelection({
        ...projection,
        thread: { ...projection.thread, activeHarnessThreadId: null },
      }),
    ).toBeNull();
    expect(
      deriveReportedModelSelection({
        ...projection,
        harnessThreads: [{ ...harnessThread, harnessInstanceId: HarnessInstanceId.make("other") }],
      }),
    ).toBeNull();
  });
});

describe("formatModelSelectionEffort", () => {
  it("labels an old Ultracode effort by the effort it runs at", () => {
    const models = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        provider: "test",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
          ],
        }),
      },
    ];
    const selection = createModelSelection(
      HarnessInstanceId.make("claudeAgent"),
      "claude-opus-5-5",
      [{ id: "effort", value: "ultracode" }],
    );

    expect(formatModelSelectionEffort(selection, models)).toBe("Extra High");
  });

  it("reads ACP thought_level and role: reasoning controls for cataloged and uncataloged models", () => {
    const models = [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        provider: "test",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        }),
      },
      {
        slug: "acp-custom-agent",
        name: "ACP Custom Agent",
        provider: "test",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "custom_thinking_mode",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [{ id: "deep", label: "Deep" }],
            },
          ],
        }),
      },
    ];
    const antigravitySelection = createModelSelection(
      HarnessInstanceId.make("antigravity"),
      "gemini-4-neon",
      [{ id: "thought_level", value: "high" }],
    );
    const customSelection = createModelSelection(
      HarnessInstanceId.make("acpRegistry"),
      "acp-custom-agent",
      [{ id: "custom_thinking_mode", value: "deep" }],
    );
    const uncatalogedSelection = createModelSelection(
      HarnessInstanceId.make("antigravity"),
      "gemini-4-neon-preview",
      [{ id: "thought_level", value: "high" }],
    );

    expect(formatModelSelectionEffort(antigravitySelection, models)).toBe("High");
    expect(formatModelSelectionEffort(customSelection, models)).toBe("Deep");
    expect(
      formatSubagentEffort({
        modelSlug: "gemini-4-neon-preview",
        modelSelection: uncatalogedSelection,
        harness: { driver: HarnessDriverKind.make("antigravity"), models },
      }),
    ).toBe("high");
    expect(
      readSelectedEffortValue(customSelection, models[1]?.capabilities?.optionDescriptors),
    ).toBe("deep");
  });
});

describe("isBackgroundWorkStopPending", () => {
  const tasks = [{ taskId: "dev-server" }];
  const sent = { threadKey: "env:thread", taskIds: ["dev-server"], retryAt: null };
  const accepted = { ...sent, retryAt: 10_000 };

  it("stays pending after acceptance while a stopped task is still listed", () => {
    expect(isBackgroundWorkStopPending(sent, "env:thread", tasks, false)).toBe(true);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", tasks, false)).toBe(true);
  });

  it("ends once the stopped tasks leave, even if new work starts", () => {
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [], false)).toBe(false);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [{ taskId: "next" }], false)).toBe(
      false,
    );
  });

  it("allows retry at the deadline even if a stopped task remains", () => {
    const request = { ...accepted, retryAt: 10_000 };
    expect(isBackgroundWorkStopPending(request, "env:thread", tasks, false)).toBe(true);
    expect(isBackgroundWorkStopPending(request, "env:thread", tasks, true)).toBe(false);
  });

  it("only applies to the thread that sent the Stop", () => {
    expect(isBackgroundWorkStopPending(null, "env:thread", tasks, false)).toBe(false);
    expect(isBackgroundWorkStopPending(sent, "env:other", tasks, false)).toBe(false);
  });
});

describe("presentHarnessGoal", () => {
  it("rolls token counts that round to 1000k over to 1m", () => {
    const usage = (tokensUsed: number) =>
      presentHarnessGoal(
        { objective: "Ship the feature", status: "active", tokensUsed, tokenBudget: 2_000_000 },
        true,
      ).usage;
    expect(usage(999_499)).toBe("999k / 2m tokens");
    expect(usage(999_500)).toBe("1m / 2m tokens");
    expect(usage(999_999)).toBe("1m / 2m tokens");
    expect(usage(1_000_000)).toBe("1m / 2m tokens");
    expect(
      presentHarnessGoal(
        {
          objective: "Ship the feature",
          status: "paused",
          tokensUsed: 999_500,
          tokenBudget: 999_500,
        },
        false,
      ).usage,
    ).toBe("1m / 1m tokens");
  });
});

// A Japanese catalogue for the duration units only, keyed by source message like the real one.
const JAPANESE_UNITS: Record<string, string> = {
  "{minutes}m {seconds}s": "{minutes}分{seconds}秒",
};
const japaneseUnits = ((encodedMsg: string, options?: Parameters<MFunctionType>[1]) => {
  const vars: Record<string, unknown> = { ...decodeOptions(encodedMsg), ...options };
  const translated = JAPANESE_UNITS[String(vars.$_source)];
  return translated === undefined
    ? mFallback(encodedMsg, options)
    : translated.replace(/\{(\w+)\}/g, (_, key: string) => String(vars[key]));
}) as MFunctionType;

describe("duration units follow the app language", () => {
  it("in the goal usage line", () => {
    expect(
      presentHarnessGoal(
        { objective: "Ship the feature", status: "paused", timeUsedSeconds: 125 },
        false,
        japaneseUnits,
      ).usage,
    ).toBe("2分5秒");
  });

  it("in the provider subagent status", () => {
    expect(
      formatHarnessSubagentStatus(
        {
          status: "completed",
          startedAt: "2026-07-28T10:00:00.000Z",
          completedAt: "2026-07-28T10:02:05.000Z",
        },
        0,
        japaneseUnits,
      ),
    ).toBe("Completed in 2分5秒");
  });
});

describe("presentPendingBackgroundWork", () => {
  it("names a command by its script, not the shell that wraps it", () => {
    const presentation = presentPendingBackgroundWork([
      {
        taskId: "call_1",
        kind: "command",
        description: `/bin/zsh -lc "mv a.ts b.ts\ncat > b.ts <<'EOF'\nexport {};\nEOF"`,
      },
    ]);
    expect(presentation?.items[0]?.label).toBe("mv a.ts b.ts\ncat > b.ts <<'EOF'\nexport {};\nEOF");
  });
});
