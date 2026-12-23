import { scopeThreadRef } from "@xcode/client-runtime/environment";
import { asProjectWorkActivity } from "@xcode/client-runtime/project-work";
import { workActivityLabel } from "@xcode/client-runtime/project-work-team";
import type {
  EnvironmentId,
  ProjectId,
  ProjectWorkAttentionItem,
  ProjectWorkTaskId,
  ScopedThreadRef,
  ThreadId,
} from "@xcode/contracts";
import { Atom } from "effect/reactivity";
import { useLocale } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import type { useAttentionEntries } from "../../state/attention";
import { projectWorkEnvironment } from "../../state/projectWork";

export interface WorkHomeTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly section: "overview" | "tasks";
  readonly taskId?: ProjectWorkTaskId;
}
export type ProjectRef = Pick<WorkHomeTarget, "environmentId" | "projectId">;
export type WorkEntry = Extract<ReturnType<typeof useAttentionEntries>[number], { type: "work" }>;

export const refKey = (ref: ProjectRef) => `${ref.environmentId}:${ref.projectId}`;
export const taskKey = (ref: ProjectRef, taskId: string) => `${refKey(ref)}:${taskId}`;

export const itemTarget = (
  environmentId: EnvironmentId,
  item: ProjectWorkAttentionItem,
): WorkHomeTarget => ({
  environmentId,
  projectId: item.projectId,
  ...(item.taskId !== undefined && item.surface === "tasks"
    ? { section: "tasks", taskId: item.taskId }
    : { section: item.surface === "tasks" ? "tasks" : "overview" }),
});

/** Labeled Work activity of the projects in a JSON list of [environment, project], newest first. */
export const workHomeActivityAtom = Atom.family((key: string) => {
  const refs = JSON.parse(key) as ReadonlyArray<readonly [EnvironmentId, ProjectId]>;
  return Atom.make((get) =>
    refs
      .flatMap(([environmentId, projectId]) => {
        const view = get(
          projectWorkEnvironment.read({
            environmentId,
            input: { projectId, operation: "activities", limit: 24, offset: 0 },
          }),
        );
        return (view.page?.items ?? []).flatMap((item) => {
          const activity = asProjectWorkActivity(item.value);
          const label = activity === null ? null : workActivityLabel(activity.kind);
          return activity === null || label === null
            ? []
            : [{ environmentId, projectId, activity, label }];
        });
      })
      .sort((a, b) => b.activity.occurredAt.localeCompare(a.activity.occurredAt)),
  ).pipe(Atom.setIdleTTL(0));
});

const LIVE_BINDINGS = new Set(["running", "reserved", "stopping", "quarantined"]);

/** The thread each task is being worked in, for the projects in a JSON list, keyed by task. */
export const workHomeThreadsAtom = Atom.family((key: string) => {
  const refs = JSON.parse(key) as ReadonlyArray<readonly [EnvironmentId, ProjectId]>;
  return Atom.make((get): ReadonlyMap<string, ScopedThreadRef> => {
    const threads = new Map<string, ScopedThreadRef>();
    for (const [environmentId, projectId] of refs) {
      const { special } = get(
        projectWorkEnvironment.read({
          environmentId,
          input: { projectId, operation: "supervision" },
        }),
      );
      const summary = special?.operation === "supervision" ? special.value : null;
      if (summary?.availability !== "available") continue;
      for (const binding of summary.bindings.items) {
        if (!("taskId" in binding) || !LIVE_BINDINGS.has(binding.status)) continue;
        const task = taskKey({ environmentId, projectId }, binding.taskId);
        if (!threads.has(task))
          threads.set(task, scopeThreadRef(environmentId, binding.workerThreadId as ThreadId));
      }
    }
    return threads;
  }).pipe(Atom.setIdleTTL(0));
});

/** Trace rows of the projects in a JSON list of [environment, project]. */
export const workHomeTraceAtom = Atom.family((key: string) => {
  const refs = JSON.parse(key) as ReadonlyArray<readonly [EnvironmentId, ProjectId]>;
  return Atom.make((get) =>
    refs.flatMap(([environmentId, projectId]) => {
      const { special } = get(
        projectWorkEnvironment.read({
          environmentId,
          input: { projectId, operation: "trace", offset: 0, limit: 50 },
        }),
      );
      return special?.operation === "trace" && special.value !== null
        ? special.value.rows.map((row) => ({ environmentId, projectId, row }))
        : [];
    }),
  ).pipe(Atom.setIdleTTL(0));
});

/** One atom key per set of projects, whatever order they are listed in. */
export const projectsKey = (projects: ReadonlyArray<ProjectRef>) =>
  JSON.stringify(projects.map((project) => [project.environmentId, project.projectId]).sort());

/** How long since something changed, as short as it goes: "12m", "3h", "2d". */
export function WorkAge({ at }: { readonly at: string }) {
  const locale = useLocale();
  const minutes = Math.max(
    0,
    Math.floor((Date.parse(`${useNowMinute()}Z`) - Date.parse(at)) / 60_000),
  );
  const [value, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 1_440
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / 1_440), "day"];
  return (
    <time dateTime={at}>
      {new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(value)}
    </time>
  );
}
