import { useAtomValue } from "@effect/atom-react";
import { workLiveLines, type WorkLiveLine } from "@xcode/client-runtime/state/work-live";
import type { ScopedThreadRef } from "@xcode/contracts";
import { T, useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { useThreadVisibleTurnItems } from "../../state/entities";
import {
  type ProjectRef,
  projectsKey,
  taskKey,
  workHomeActivityAtom,
  workHomeThreadsAtom,
} from "./workHomeShared";
import { WorkClock, WorkMeta } from "./WorkLayout";

/** The thread an agent is working a task in, or null when nobody is on it. */
export function useWorkTaskThread(project: ProjectRef, taskId: string): ScopedThreadRef | null {
  return (
    useAtomValue(workHomeThreadsAtom(projectsKey([project]))).get(taskKey(project, taskId)) ?? null
  );
}

/** The last few things a task's agent said or did, else what Work recorded about the task. */
export function WorkTaskOutput({
  project,
  taskId,
  threadRef,
  lines: limit,
}: {
  readonly project: ProjectRef;
  readonly taskId: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly lines: number;
}) {
  const lines = workLiveLines(useThreadVisibleTurnItems(threadRef), limit);
  return lines.length > 0 ? (
    lines.map((line) => <LiveLine key={line.key} line={line} />)
  ) : (
    <TaskHistory project={project} taskId={taskId} lines={limit} />
  );
}

function LiveLine({ line }: { readonly line: WorkLiveLine }) {
  const gt = useGT();
  const verbs: Record<WorkLiveLine["kind"], string | null> = {
    said: null,
    edited: gt("Edited"),
    ran: gt("Ran"),
    searched: gt("Searched"),
    used: gt("Used"),
    asked: gt("Asked"),
    failed: gt("Failed"),
  };
  const verb = verbs[line.kind];
  return (
    <p className="flex min-w-0 items-baseline gap-2 text-xs">
      <WorkClock value={line.at} className="w-14" />
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          line.tone === "failed"
            ? "text-destructive-foreground"
            : line.tone === "waiting"
              ? "text-warning-foreground"
              : line.tone === "running"
                ? "text-foreground"
                : "text-foreground/80",
        )}
      >
        {verb === null ? null : <span className="text-muted-foreground">{verb} </span>}
        {line.text}
      </span>
      {line.additions ? (
        <span className="shrink-0 text-success-foreground tabular-nums">+{line.additions}</span>
      ) : null}
      {line.deletions ? (
        <span className="shrink-0 text-destructive-foreground tabular-nums">-{line.deletions}</span>
      ) : null}
    </p>
  );
}

/** What Work recorded for a task whose agent has no thread to follow. */
function TaskHistory({
  project,
  taskId,
  lines,
}: {
  readonly project: ProjectRef;
  readonly taskId: string;
  readonly lines: number;
}) {
  const rows = useAtomValue(workHomeActivityAtom(projectsKey([project])))
    .filter((row) => row.activity.taskId === taskId)
    .slice(0, lines)
    .toReversed();
  if (rows.length === 0)
    return (
      <WorkMeta>
        <T>No output yet.</T>
      </WorkMeta>
    );
  return rows.map(({ activity, label }) => (
    <p key={activity.activityId} className="flex min-w-0 items-baseline gap-2 text-xs">
      <WorkClock value={activity.occurredAt} className="w-14" />
      <span className="min-w-0 flex-1 truncate text-foreground/80">
        {label}
        {activity.attribution?.actor.displayName ? (
          <span className="text-muted-foreground"> · {activity.attribution.actor.displayName}</span>
        ) : null}
      </span>
    </p>
  ));
}
