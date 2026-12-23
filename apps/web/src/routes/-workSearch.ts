import { ProjectWorkTaskId } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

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
  overview: msg("Overview", { $context: "Work section" }),
  board: msg("Board", { $context: "Work section" }),
  tasks: msg("Tasks", { $context: "Work section" }),
  roadmap: msg("Roadmap", { $context: "Work section" }),
  graph: msg("Graph", { $context: "Work section" }),
  trace: msg("Trace", { $context: "Work section" }),
  health: msg("Health", { $context: "Work section" }),
  team: msg("Team", { $context: "Work section" }),
  knowledge: msg("Knowledge", { $context: "Work section" }),
  intake: msg("Intake", { $context: "Work section" }),
} satisfies Record<WorkSection, ReturnType<typeof msg>>;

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
