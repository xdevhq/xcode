import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  ProjectWorkTraceRow,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";

import { workflowOneLine } from "../workflows.ts";

export interface WorkLiveLine {
  readonly key: string;
  readonly at: string;
  readonly kind: "said" | "edited" | "ran" | "searched" | "used" | "asked" | "failed";
  readonly text: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly tone: "running" | "done" | "failed" | "waiting";
  /** What the line sums up, for views with room to show more of it. */
  readonly item: OrchestrationV2TurnItem;
}

const baseName = (path: string) => path.split(/[\\/]/).at(-1) || path;

/** Long paths in a tool's title shrink to their last part, which is what fits on a line. */
const shortenPaths = (text: string) =>
  text.replace(/(?:[^\s\\/]+)?(?:[\\/][^\s\\/]+){2,}/g, (path) => baseName(path));

const describe = (
  item: OrchestrationV2ProjectedTurnItem["item"],
): Pick<WorkLiveLine, "kind" | "text" | "additions" | "deletions"> | null => {
  switch (item.type) {
    case "assistant_message":
      return { kind: "said", text: workflowOneLine(item.text) };
    case "file_change":
      return {
        kind: "edited",
        text: baseName(item.fileName),
        ...(item.additions === undefined ? {} : { additions: item.additions }),
        ...(item.deletions === undefined ? {} : { deletions: item.deletions }),
      };
    case "command_execution":
      return { kind: "ran", text: item.input.split("\n", 1)[0]!.trim() };
    case "file_search":
      return { kind: "searched", text: item.pattern ?? "" };
    case "web_search":
      return { kind: "searched", text: item.patterns?.[0] ?? "" };
    case "dynamic_tool":
      return { kind: "used", text: shortenPaths(item.title ?? item.toolName ?? "") };
    case "subagent":
      return { kind: "used", text: item.title ?? workflowOneLine(item.prompt) };
    case "approval_request":
      return { kind: "asked", text: item.prompt ?? item.reason ?? item.title ?? "" };
    case "user_input_request":
      return { kind: "asked", text: item.questions[0]?.question ?? item.title ?? "" };
    case "error":
      return { kind: "failed", text: item.failure.message };
    default:
      return null;
  }
};

/** The last few things an agent said or did in its thread, oldest first, one line each. */
export function workLiveLines(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  limit: number,
): ReadonlyArray<WorkLiveLine> {
  const lines: Array<WorkLiveLine> = [];
  for (let index = items.length - 1; index >= 0 && lines.length < limit; index--) {
    const { item, sourceItemId } = items[index]!;
    const line = describe(item);
    if (line === null || line.text === "") continue;
    const failed =
      item.type === "error" ||
      item.status === "failed" ||
      (item.type === "command_execution" &&
        (item.outputIndicatesFailure === true || (item.exitCode ?? 0) !== 0));
    lines.push({
      ...line,
      key: sourceItemId,
      item,
      at: DateTime.formatIso(item.startedAt ?? item.updatedAt),
      tone: failed
        ? "failed"
        : item.status === "waiting" || (line.kind === "asked" && item.status === "pending")
          ? "waiting"
          : item.status === "running" || item.status === "pending"
            ? "running"
            : "done",
    });
  }
  return lines.reverse();
}

export type WorkPipelineStage = "scope" | "build" | "verify" | "review";
export type WorkPipelineProgress = "done" | "running" | "waiting" | "stuck" | "pending";

/**
 * A task's four steps from its trace: scope approved, work done, criteria met, review passed.
 * `waiting` steps need a person; a stuck task shows it on the step that is stuck.
 */
export function workPipeline(
  row: Pick<
    ProjectWorkTraceRow,
    "state" | "specified" | "approved" | "criteria" | "reviews" | "attempts"
  >,
  /** The agent asked something and holds until it is answered: its work waits, it isn't stuck. */
  asking = false,
): ReadonlyArray<{
  readonly stage: WorkPipelineStage;
  readonly progress: WorkPipelineProgress;
  /** Criteria met out of all, on the verify step once there are any. */
  readonly met?: number;
  readonly of?: number;
}> {
  const completed = row.state === "completed";
  const stuck = row.state === "failed" || row.state === "blocked";
  const built = completed || row.state === "in-review";
  const met = row.criteria.met + row.criteria.waived;
  const proved = row.criteria.total > 0 && met >= row.criteria.total;
  const scoped = completed || (row.specified && row.approved);
  const progress: Record<WorkPipelineStage, WorkPipelineProgress> = {
    scope: scoped ? "done" : row.specified ? "waiting" : "pending",
    build: built
      ? "done"
      : asking
        ? "waiting"
        : stuck
          ? "stuck"
          : row.state === "in-progress"
            ? "running"
            : "pending",
    verify: proved ? "done" : built && !completed ? "waiting" : met > 0 ? "running" : "pending",
    review: completed ? "done" : row.state === "in-review" ? "waiting" : "pending",
  };
  return (["scope", "build", "verify", "review"] as const).map((stage) => ({
    stage,
    progress: progress[stage],
    ...(stage === "verify" && row.criteria.total > 0 ? { met, of: row.criteria.total } : {}),
  }));
}
