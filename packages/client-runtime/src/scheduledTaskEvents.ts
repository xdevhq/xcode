import type { ScheduledTaskSchedule } from "@xcode/contracts";
import { msg } from "gt-i18n";

type EventSchedule = Extract<ScheduledTaskSchedule, { readonly type: "event" }>;
export type ScheduledTaskEventType = EventSchedule["eventType"];

export const SCHEDULED_TASK_EVENT_OPTIONS = [
  { type: "pr.merged", label: msg("Merged pull request") },
  { type: "thread.run_settled", label: msg("Thread run finished") },
  { type: "thread.needs_input", label: msg("Thread needs input") },
  { type: "workflow.run_ended", label: msg("Workflow run finished") },
  { type: "workflow.needs_input", label: msg("Workflow needs input") },
] as const satisfies ReadonlyArray<{
  readonly type: ScheduledTaskEventType;
  readonly label: string;
}>;

export const DEFAULT_SCHEDULED_TASK_EVENT = SCHEDULED_TASK_EVENT_OPTIONS[0].type;

export function scheduledTaskEventLabel(eventType: ScheduledTaskEventType): string {
  return (
    SCHEDULED_TASK_EVENT_OPTIONS.find((option) => option.type === eventType)?.label ?? eventType
  );
}

export function scheduledTaskEventTypeFromValue(
  input: string | null,
): ScheduledTaskEventType | undefined {
  return SCHEDULED_TASK_EVENT_OPTIONS.find((option) => option.type === input)?.type;
}

export function isWorkflowScheduledTaskEvent(eventType: ScheduledTaskEventType): boolean {
  return eventType === "workflow.run_ended" || eventType === "workflow.needs_input";
}

export function scheduledTaskEventFromDraft(
  eventType: ScheduledTaskEventType = DEFAULT_SCHEDULED_TASK_EVENT,
  workflow?: string,
): EventSchedule {
  const name = workflow?.trim();
  return {
    type: "event",
    eventType,
    ...(name && isWorkflowScheduledTaskEvent(eventType) ? { workflow: name } : {}),
  };
}
