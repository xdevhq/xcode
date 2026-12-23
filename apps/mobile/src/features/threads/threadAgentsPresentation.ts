import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentCardPreview,
} from "@xcode/client-runtime/state/subagent-display";
import {
  isActiveSubagentStatus,
  promptTitle,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@xcode/client-runtime/state/subagentRuntime";
import { savedEffortLabel } from "@xcode/client-runtime/state/thread-history-presentation";
import { REASONING_EFFORT_OPTION_IDS } from "@xcode/client-runtime/state/thread-execution";
import {
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type ServerHarness,
} from "@xcode/contracts";
import { resolveSelectableModel } from "@xcode/shared/model";
import { deriveTurnWorkCounts, type TurnWorkCounts } from "@xcode/shared/turnWorkCounts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

type WorkCountsInput = Parameters<typeof deriveTurnWorkCounts>[0];

export type SubagentRowTone = "working" | "completed" | "failed" | "stopped";

export interface SubagentRowPresentation {
  readonly title: string;
  readonly detail: string | null;
  readonly statusLabel: string;
  readonly tone: SubagentRowTone;
  readonly live: boolean;
  readonly canOpenThread: boolean;
  /** The linked environment the task runs in, when it runs in one. */
  readonly runsOn: string | null;
}

function rowTitle(
  subagent: Pick<OrchestrationV2Subagent, "title" | "prompt">,
  resolve: MessageResolver,
): string {
  const title = subagent.title?.trim();
  if (title) return formatSubagentDisplayTitle(title);
  const prompt = subagent.prompt.trim();
  if (prompt.length === 0) return resolve(msg("Subagent"));
  return promptTitle(prompt);
}

function rowTone(status: OrchestrationV2Subagent["status"]): SubagentRowTone {
  if (isActiveSubagentStatus(status)) return "working";
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "stopped";
}

function rowStatusLabel(
  status: OrchestrationV2Subagent["status"],
  resolve: MessageResolver,
): string {
  switch (status) {
    case "pending":
    case "running":
      return resolve(msg({ context: "agent status" })`Working`);
    case "waiting":
      return resolve(msg({ context: "agent status" })`Waiting`);
    case "idle":
      return resolve(msg({ context: "agent status" })`Idle`);
    case "completed":
      return resolve(msg({ context: "agent status" })`Completed`);
    case "failed":
      return resolve(msg({ context: "agent status" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "agent status" })`Cancelled`);
    case "interrupted":
      return resolve(msg({ context: "agent status" })`Interrupted`);
  }
}

export function resolveSubagentRowPresentation(
  subagent: Pick<
    OrchestrationV2Subagent,
    | "title"
    | "prompt"
    | "status"
    | "parked"
    | "progress"
    | "result"
    | "childThreadId"
    | "remoteChild"
  >,
  canOpenRemote = false,
  resolve: MessageResolver = mSource,
): SubagentRowPresentation {
  const live = isActiveSubagentStatus(subagent.status);
  return {
    title: rowTitle(subagent, resolve),
    detail: subagentCardPreview(subagent),
    statusLabel: rowStatusLabel(orchestrationV2SubagentDisplayStatus(subagent), resolve),
    tone: rowTone(subagent.status),
    live,
    canOpenThread:
      subagent.childThreadId !== null || (subagent.remoteChild !== undefined && canOpenRemote),
    runsOn: subagent.remoteChild?.label ?? null,
  };
}

/** The effort persisted with the agent; older rows have none to show. */
export function subagentEffortText(
  subagent: Pick<OrchestrationV2Subagent, "modelSelection">,
  resolve: MessageResolver = mSource,
) {
  const effort = savedEffortLabel(subagent.modelSelection);
  return effort === null ? resolve(msg("effort not recorded")) : resolve(msg`${{ effort }} effort`);
}

/** `msg()` labels; display sites resolve them. */
export const TURN_WORK_RETENTION_LABELS: Record<TurnWorkCounts["retention"], string> = {
  complete: msg("All loaded"),
  partial: msg("Loaded rows only"),
  unknown: msg("Coverage unknown"),
};

/**
 * Counts for the turn behind the Agents sheet, from the thread detail that is already
 * loaded. A bounded snapshot with earlier history left is a prefix, and missing history
 * metadata cannot support a completeness claim.
 */
export function deriveTurnAgentWork(input: {
  readonly runId: OrchestrationV2ThreadProjection["runs"][number]["id"] | null;
  readonly projection: {
    readonly runs: WorkCountsInput["runs"];
    readonly turnItems: WorkCountsInput["turnItems"];
  } | null;
  readonly history: { readonly hasMoreHistory: boolean; readonly error: string | null } | null;
}): TurnWorkCounts | null {
  const { runId, projection, history } = input;
  if (runId === null || projection === null) return null;
  const [counts] = deriveTurnWorkCounts({
    runs: projection.runs.filter((run) => run.id === runId),
    turnItems: projection.turnItems.filter((item) => item.runId === runId),
    retention:
      history === null || history.error !== null
        ? "unknown"
        : history.hasMoreHistory
          ? "partial"
          : "complete",
  });
  return counts ?? null;
}

export type WorkflowRailTone = SubagentRowTone | "queued";

export interface WorkflowRailItem {
  readonly key: string;
  readonly title: string;
  readonly members: ReadonlyArray<RuntimeSubagent>;
  readonly completedCount: number;
  readonly tone: WorkflowRailTone;
}

function railTone(members: ReadonlyArray<RuntimeSubagent>): WorkflowRailTone {
  if (members.every((member) => member.status === "pending")) return "queued";
  if (members.some((member) => isActiveSubagentStatus(member.status) || member.status === "idle")) {
    return "working";
  }
  if (members.some((member) => member.status === "failed")) return "failed";
  return members.every((member) => member.status === "completed") ? "completed" : "stopped";
}

export function workflowRail(
  group: SubagentWorkflowGroup,
  resolve: MessageResolver = mSource,
): ReadonlyArray<WorkflowRailItem> {
  const items = group.phases.map((phase) => ({
    key: String(phase.index),
    title: phase.title,
    members: phase.members,
  }));
  if (group.unphasedMembers.length > 0) {
    items.push({
      key: "unphased",
      title:
        items.length === 0
          ? resolve(msg("Agents"))
          : resolve(msg({ context: "group of agents outside any workflow phase" })`Other`),
      members: group.unphasedMembers,
    });
  }
  return items.map((item) => ({
    ...item,
    completedCount: item.members.filter((member) => member.status === "completed").length,
    tone: railTone(item.members),
  }));
}

export function nextWorkflowSelection(
  rail: ReadonlyArray<WorkflowRailItem>,
  selected: string | null,
  tapped?: string,
): string | null {
  const open = rail.some((item) => item.key === selected) ? selected : null;
  if (tapped !== undefined) return tapped === open ? null : tapped;
  if (open !== null) return null;
  const filled = rail.filter((item) => item.members.length > 0);
  return (
    (
      filled.find((item) => item.tone === "working") ??
      filled.find((item) => item.tone === "failed") ??
      filled.at(-1)
    )?.key ?? null
  );
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function workflowMemberMetadata(
  member: Pick<RuntimeSubagent, "model" | "effort" | "speed">,
  harness: Pick<ServerHarness, "driver" | "models"> | undefined,
  resolve: MessageResolver = mSource,
) {
  const model = member.model?.trim()
    ? resolveSubagentMetadata({ model: member.model, harness }, resolve).modelLabel
    : null;
  const slug = harness
    ? resolveSelectableModel(harness.driver, member.model, harness.models)
    : null;
  const effortChoice = harness?.models
    .find((candidate) => candidate.slug === slug)
    ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" || REASONING_EFFORT_OPTION_IDS.includes(descriptor.id))
        ? descriptor.options
        : [],
    )
    .find((option) => option.id === member.effort);
  return {
    model,
    effort: member.effort ? (effortChoice?.label ?? capitalize(member.effort)) : null,
    speed: member.speed ? capitalize(member.speed) : null,
    fast: member.speed === "fast",
  };
}

export function workflowMemberDetail(
  member: Pick<RuntimeSubagent, "status" | "progress" | "result" | "error">,
) {
  return {
    detail: subagentCardPreview(member),
    error: member.status === "failed" ? subagentCardDetail(member.error) : null,
  };
}
