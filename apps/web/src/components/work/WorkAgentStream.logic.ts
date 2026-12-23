import { turnItemOutputText } from "@xcode/client-runtime/work-log/item-detail";
import type { OrchestrationV2TurnItem } from "@xcode/contracts";

import { fileChangePatch } from "../chat/ToolCallDetail.logic";

export interface AgentPreviewLine {
  readonly text: string;
  readonly change?: "added" | "removed";
}

/** Whether a finished step has a diff or output worth fetching for the wall. */
export const hasAgentPreview = (item: OrchestrationV2TurnItem) =>
  item.status !== "running" &&
  item.status !== "pending" &&
  (item.type === "file_change" ||
    (item.type === "command_execution" &&
      (item.outputOmitted === true || Boolean(item.output?.trim()))));

/** A few lines that show what a step did: where its edit starts, or how its output ends. */
export function agentPreviewLines(
  item: OrchestrationV2TurnItem,
  limit: number,
): ReadonlyArray<AgentPreviewLine> {
  if (item.type === "command_execution") {
    return (turnItemOutputText(item) ?? "")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-limit)
      .map((text) => ({ text }));
  }
  if (item.type !== "file_change") return [];
  const patch = fileChangePatch(item);
  if (patch === null) return [];
  const lines = patch
    .split("\n")
    .filter(
      (line) => !/^(?:diff --git |index |--- |\+\+\+ |@@ |new file |deleted file |\\ )/.test(line),
    );
  const first = lines.findIndex((line) => /^[+-]/.test(line));
  return lines.slice(Math.max(0, first - 1), Math.max(0, first - 1) + limit).map((line) => ({
    text: line,
    ...(line.startsWith("+")
      ? { change: "added" as const }
      : line.startsWith("-")
        ? { change: "removed" as const }
        : {}),
  }));
}
