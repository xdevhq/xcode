import {
  NodeId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { resolveV2ItemSupport } from "./itemSupport.ts";

const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const runId = RunId.make("run-1");
const nodeId = NodeId.make("node-1");
const itemId = TurnItemId.make("item-1");
const requestId = RuntimeRequestId.make("request-1");
const harnessInstanceId = HarnessInstanceId.make("codex");
const harnessThreadId = HarnessThreadId.make("harness-thread-1");
const harnessTurnId = HarnessTurnId.make("harness-turn-1");

const commandItem: OrchestrationV2TurnItem = {
  id: itemId,
  threadId: v2ThreadId,
  runId,
  nodeId,
  harnessThreadId,
  harnessTurnId,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "running",
  title: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
  type: "command_execution",
  input: "vp check",
};

describe("resolveV2ItemSupport", () => {
  it("retains identity while linking a turn item to its execution and provider entities", () => {
    const run = {
      id: runId,
      threadId: v2ThreadId,
      ordinal: 1,
      harnessInstanceId,
      modelSelection: { instanceId: harnessInstanceId, model: "gpt-5.4" },
      harnessThreadId,
      userMessageId: "message-1" as never,
      rootNodeId: nodeId,
      activeAttemptId: RunAttemptId.make("attempt-2"),
      status: "running" as const,
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const attempts = [
      {
        id: RunAttemptId.make("attempt-1"),
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        harnessInstanceId,
        harnessThreadId,
        harnessTurnId,
        reason: "initial" as const,
        status: "superseded" as const,
        startedAt: now,
        completedAt: now,
      },
      {
        id: RunAttemptId.make("attempt-2"),
        runId,
        attemptOrdinal: 2,
        rootNodeId: nodeId,
        harnessInstanceId,
        harnessThreadId,
        harnessTurnId,
        reason: "steering_restart" as const,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      },
    ];
    const node = {
      id: nodeId,
      threadId: v2ThreadId,
      runId,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "tool_call" as const,
      status: "running" as const,
      countsForRun: true,
      harnessThreadId,
      harnessTurnId,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const harnessThread = {
      id: harnessThreadId,
      driver: HarnessDriverKind.make("codex"),
      harnessInstanceId,
      harnessSessionId: null,
      appThreadId: v2ThreadId,
      ownerNodeId: nodeId,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    const harnessTurn = {
      id: harnessTurnId,
      harnessThreadId,
      nodeId,
      runAttemptId: attempts[1]!.id,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: now,
      completedAt: null,
    };
    const runtimeRequest = {
      id: requestId,
      nodeId,
      harnessTurnId,
      nativeRequestRef: null,
      kind: "dynamic_tool_call" as const,
      status: "pending" as const,
      responseCapability: {
        type: "live" as const,
        harnessSessionId: HarnessSessionId.make("session-1"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const projection = {
      ...v2Projection,
      runs: [run],
      attempts,
      nodes: [node],
      harnessThreads: [harnessThread],
      harnessTurns: [harnessTurn],
      runtimeRequests: [runtimeRequest],
      turnItems: [commandItem],
    };

    const support = resolveV2ItemSupport(projection, itemId);
    expect(support.item).toBe(commandItem);
    expect(support.run).toBe(run);
    expect(support.attempts).toEqual(attempts);
    expect(support.attempts[0]).toBe(attempts[0]);
    expect(support.node).toBe(node);
    expect(support.harnessThread).toBe(harnessThread);
    expect(support.harnessTurn).toBe(harnessTurn);
    expect(support.runtimeRequest).toBe(runtimeRequest);
  });

  it("resolves synthetic items from the authoritative visible sequence", () => {
    const projection = {
      ...v2Projection,
      visibleTurnItems: [
        {
          position: 0,
          visibility: "synthetic" as const,
          sourceThreadId: v2ThreadId,
          sourceItemId: itemId,
          item: commandItem,
        },
      ],
    };
    expect(resolveV2ItemSupport(projection, itemId).item).toBe(commandItem);
  });
});
