import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_HARNESS_REASON,
} from "@xcode/contracts";
import type * as DateTime from "effect/DateTime";
import type * as IdAllocator from "@xcode/harness-core/server/IdAllocator";

export function makeInterruptResultTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly reason: string | undefined;
  readonly completedAt: DateTime.Utc;
}): OrchestrationV2TurnItem {
  return {
    id: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-result",
    }),
    threadId: input.run.threadId,
    runId: input.run.id,
    nodeId: input.rootNode.id,
    harnessThreadId: input.harnessThread.id,
    harnessTurnId: input.rootNode.harnessTurnId,
    nativeItemRef: null,
    parentItemId: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-request",
    }),
    ordinal: input.run.ordinal * 100 + 98,
    status: "interrupted",
    title: "Interrupted",
    startedAt: input.completedAt,
    completedAt: input.completedAt,
    updatedAt: input.completedAt,
    type: "run_interrupt_result",
    message: input.reason ?? RUN_STOPPED_BY_HARNESS_REASON,
  };
}
