import { ProjectWorkTaskId } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import { type Msg, msg } from "gt-react";

export const WORK_SECTIONS = [
  "overview",
  "board",
  "roadmap",
  "tasks",
  "graph",
  "trace",
  "health",
  "team",
  "knowledge",
  "intake",
] as const;
export type WorkSection = (typeof WORK_SECTIONS)[number];

export const WORK_SECTION_LABELS = {
  overview: msg({ context: "Work section" })`Overview`,
  board: msg({ context: "Work section" })`Board`,
  tasks: msg({ context: "Work section" })`Tasks`,
  roadmap: msg({ context: "Work section" })`Roadmap`,
  graph: msg({ context: "Work section" })`Graph`,
  trace: msg({ context: "Work section" })`Trace`,
  health: msg({ context: "Work section" })`Health`,
  team: msg({ context: "Work section" })`Team`,
  knowledge: msg({ context: "Work section" })`Knowledge`,
  intake: msg({ context: "Work section" })`Intake`,
} satisfies Record<WorkSection, string | Msg>;

export interface WorkRouteSearch {
  readonly section: WorkSection;
  readonly taskId?: ProjectWorkTaskId;
}

const isTaskId = Schema.is(ProjectWorkTaskId);
const isSection = (value: unknown): value is WorkSection =>
  WORK_SECTIONS.some((section) => section === value);

/** A task in the URL only selects bounded detail; malformed search never selects anything. */
export function validateWorkRouteSearch(search: Record<string, unknown>): WorkRouteSearch {
  if (isTaskId(search.taskId) && search.taskId.trim() === search.taskId)
    return { section: "tasks", taskId: search.taskId };
  return { section: isSection(search.section) ? search.section : "overview" };
}
