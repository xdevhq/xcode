import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@xcode/client-runtime/state/subagentRuntime";
import {
  HarnessInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2SubagentWorkflow,
} from "@xcode/contracts";
import type { deriveTurnWorkCounts } from "@xcode/shared/turnWorkCounts";
import * as DateTime from "effect/DateTime";

import {
  deriveTurnAgentWork,
  resolveSubagentRowPresentation,
  subagentEffortText,
  TURN_WORK_RETENTION_LABELS,
  workflowRail,
} from "./threadAgentsPresentation";

const base = {
  title: null,
  prompt: "Audit the timestamps",
  status: "running" as const,
  result: null,
  childThreadId: "thread-child" as never,
};

describe("resolveSubagentRowPresentation", () => {
  it("leads with the result once the agent has settled", () => {
    const row = resolveSubagentRowPresentation({
      ...base,
      status: "completed",
      progress: "Reading files",
      result: "Found two\n  problems",
    });

    expect(row.detail).toBe("Found two problems");
    expect(row.tone).toBe("completed");
    expect(row.statusLabel).toBe("Completed");
  });
});

type WorkflowAgent = OrchestrationV2SubagentWorkflow["agents"][number];

const workflowRailOf = (
  agents: ReadonlyArray<WorkflowAgent>,
  status: "running" | "completed" = "running",
) =>
  workflowRail(
    deriveWorkflowGroups(
      projectedSubagentsToRuntime([
        {
          id: "workflow",
          title: "Mobile Stop review",
          prompt: "",
          model: null,
          status,
          result: null,
          startedAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-08-01T10:00:05.000Z"),
          workflow: {
            phases: [
              { index: 0, title: "Inspect" },
              { index: 1, title: "Verify" },
              { index: 2, title: "Report" },
            ],
            agents,
          },
        },
      ]),
    )[0]!,
  );

const agent = (
  index: number,
  phaseIndex: number | undefined,
  state: WorkflowAgent["state"],
  overrides: Partial<WorkflowAgent> = {},
): WorkflowAgent => ({
  index,
  label: `agent ${index}`,
  state,
  ...(phaseIndex === undefined ? {} : { phaseIndex }),
  ...overrides,
});

describe("workflowRail", () => {
  it("keeps declared phases without agents and gives unphased agents a stop", () => {
    const rail = workflowRailOf([
      agent(1, 0, "completed"),
      agent(2, 1, "running"),
      agent(3, undefined, "queued"),
    ]);

    expect(rail.map((item) => [item.title, item.tone, item.members.length])).toEqual([
      ["Inspect", "completed", 1],
      ["Verify", "working", 1],
      ["Report", "queued", 0],
      ["Other", "queued", 1],
    ]);
  });
});

const threadId = ThreadId.make("thread");
const selection = (model: string, effort?: string) => ({
  instanceId: HarnessInstanceId.make("codex"),
  model,
  ...(effort === undefined ? {} : { options: [{ id: "reasoningEffort", value: effort }] }),
});
const run = (id: string, effort: string) => ({
  id: RunId.make(id),
  threadId,
  modelSelection: selection("historical-model", effort),
  status: "completed" as const,
});
const item = (
  id: string,
  runId: string,
  type: Parameters<typeof deriveTurnWorkCounts>[0]["turnItems"][number]["type"],
) => ({ id: TurnItemId.make(id), threadId, runId: RunId.make(runId), type });

const projection = {
  runs: [run("run-1", "low"), run("run-2", "high")],
  turnItems: [
    item("old-command", "run-1", "command_execution"),
    item("command", "run-2", "command_execution"),
    item("tool", "run-2", "dynamic_tool"),
    item("child", "run-2", "subagent"),
    item("reply", "run-2", "assistant_message"),
  ],
};

describe("deriveTurnAgentWork", () => {
  it("counts only the sheet's turn and keeps that run's saved effort", () => {
    const work = deriveTurnAgentWork({
      runId: RunId.make("run-2"),
      projection,
      history: { hasMoreHistory: false, error: null },
    });
    expect(work).toMatchObject({
      commandCount: 1,
      toolCallCount: 1,
      subagentCount: 1,
      messageCount: 1,
      retention: "complete",
    });
    expect(subagentEffortText({ modelSelection: work?.modelSelection ?? undefined })).toBe(
      "high effort",
    );
  });

  it("labels a bounded snapshot with earlier history as loaded rows only", () => {
    const work = deriveTurnAgentWork({
      runId: RunId.make("run-2"),
      projection,
      history: { hasMoreHistory: true, error: null },
    });
    expect(work?.retention).toBe("partial");
    expect(mSource(TURN_WORK_RETENTION_LABELS[work?.retention ?? "unknown"])).toBe(
      "Loaded rows only",
    );
  });

  it("refuses a completeness claim without usable history metadata", () => {
    for (const history of [null, { hasMoreHistory: false, error: "offline" }]) {
      expect(
        deriveTurnAgentWork({ runId: RunId.make("run-2"), projection, history })?.retention,
      ).toBe("unknown");
    }
    expect(deriveTurnAgentWork({ runId: null, projection, history: null })).toBeNull();
  });
});

describe("subagentEffortText", () => {
  it("keeps differently configured agents distinguishable and admits missing effort", () => {
    expect(subagentEffortText({ modelSelection: selection("model", "low") })).toBe("low effort");
    expect(subagentEffortText({ modelSelection: selection("model", "xhigh") })).toBe(
      "xhigh effort",
    );
    expect(subagentEffortText({ modelSelection: selection("model") })).toBe("effort not recorded");
    expect(subagentEffortText({})).toBe("effort not recorded");
  });
});
