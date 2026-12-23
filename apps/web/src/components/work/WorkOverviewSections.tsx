import {
  asProjectWorkActivity,
  asProjectWorkTask,
  type ProjectWorkScope,
} from "@xcode/client-runtime/project-work";
import {
  missionStage,
  workActivityLabel,
  type WorkMissionProgress,
} from "@xcode/client-runtime/project-work-team";
import type { ProjectWorkActivityRead, ProjectWorkTaskId } from "@xcode/contracts";
import { T, useGT, useMessages, Var } from "gt-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { WorkClock, WorkMeta, WorkPaneHeading } from "./WorkLayout";
import { WorkNotice, WorkPager } from "./WorkNotice";
import { useWorkRead } from "./useWorkRead";
import { useWorkPage } from "./useWorkRecords";
import { workStateLabel } from "./workModel";

/** Where a mission stands: its least advanced task's stage, then plain counts. */
export function WorkMissionTrack({ progress }: { readonly progress: WorkMissionProgress }) {
  const m = useMessages();
  const gt = useGT();
  const stage = missionStage(progress);
  const currentIndex = stage.stages.findIndex((entry) => entry.id === stage.current);
  if (stage.counted === 0)
    return (
      <WorkMeta>
        <T>No required tasks to track yet.</T>
      </WorkMeta>
    );
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
      <ol aria-label={gt("Mission stage")} className="flex items-center gap-2.5 text-xs">
        {stage.stages.map((entry, index) => (
          <li
            key={entry.id}
            aria-current={index === currentIndex ? "step" : undefined}
            className={cn(
              index === currentIndex
                ? "font-medium text-foreground"
                : index < currentIndex
                  ? "text-muted-foreground"
                  : "text-muted-foreground/50",
            )}
          >
            {m(entry.label)}
          </li>
        ))}
      </ol>
      <WorkMeta className="tabular-nums">
        {gt("{done} of {total} done", { done: stage.done, total: stage.counted })}
        {stage.blocked > 0 ? (
          <span className="text-destructive-foreground">
            {" · "}
            {gt("{count} blocked or failed", { count: stage.blocked })}
          </span>
        ) : null}
      </WorkMeta>
    </div>
  );
}

/** Rows read per page; heartbeats and bookkeeping are dropped, so a page shows fewer. */
const ACTIVITY_PAGE = 24;
const ACTIVITY_SHOWN = 8;

/** Recent Work events across the project, newest first. */
export function WorkRecentActivity({
  scope,
  onOpenTask,
  onOpenAudit,
}: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
  readonly onOpenAudit: () => void;
}) {
  const gt = useGT();
  const pager = useWorkPage(
    scope.environmentId,
    { projectId: scope.projectId, operation: "activities" },
    ACTIVITY_PAGE,
  );
  const rows = (pager.view.page?.items ?? [])
    .flatMap((item): Array<{ activity: ProjectWorkActivityRead; label: string }> => {
      const activity = asProjectWorkActivity(item.value);
      const label = activity === null ? null : workActivityLabel(activity.kind);
      return activity === null || label === null ? [] : [{ activity, label }];
    })
    .slice(0, ACTIVITY_SHOWN);
  return (
    <section aria-label={gt("Recent activity")} className="flex min-w-0 flex-col gap-1">
      <WorkPaneHeading
        title={gt("Recent activity")}
        actions={
          <Button size="xs" variant="ghost" onClick={onOpenAudit}>
            <T>Full audit</T>
          </Button>
        }
      />
      {pager.view.status !== "ready" ? <WorkNotice view={pager.view} subject="activity" /> : null}
      {rows.length === 0 && pager.view.page !== null ? (
        <WorkMeta>
          <T>Nothing has happened here yet.</T>
        </WorkMeta>
      ) : null}
      {rows.map(({ activity, label }) => (
        <ActivityRow
          key={activity.activityId}
          scope={scope}
          activity={activity}
          label={label}
          onOpenTask={onOpenTask}
        />
      ))}
      <WorkPager pager={pager} noun="Activity" />
    </section>
  );
}

function ActivityRow({
  scope,
  activity,
  label,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly activity: ProjectWorkActivityRead;
  readonly label: string;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const m = useMessages();
  const actor = activity.attribution?.actor;
  const who = actor ? (actor.displayName ?? m(workStateLabel(actor.kind))) : null;
  const body = (
    <>
      <WorkClock value={activity.occurredAt} className="w-16" />
      <span className="shrink-0 text-sm font-medium">{m(label)}</span>
      <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
        {activity.taskId ? <ActivityTaskTitle scope={scope} taskId={activity.taskId} /> : null}
      </span>
      {who ? (
        <span className="max-w-40 shrink-0 truncate text-xs text-muted-foreground">{who}</span>
      ) : null}
    </>
  );
  const rowClass = "-mx-2 flex min-w-0 items-center gap-3 rounded-md px-2 py-1.5";
  if (activity.taskId === undefined) return <div className={rowClass}>{body}</div>;
  const taskId = activity.taskId;
  return (
    <button
      type="button"
      className={cn(
        rowClass,
        "w-full text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
      onClick={() => onOpenTask(taskId)}
    >
      {body}
    </button>
  );
}

export function ActivityTaskTitle({
  scope,
  taskId,
}: {
  readonly scope: ProjectWorkScope;
  readonly taskId: ProjectWorkTaskId;
}) {
  // The same read a task link makes, so rows naming one task share it.
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "task",
    taskId,
  });
  const task = asProjectWorkTask(view.value);
  if (task === null || task.taskId !== taskId)
    return view.status === "loading" ? null : (
      <T>
        Task <Var>{taskId.slice(0, 8)}</Var>
      </T>
    );
  return <>{task.title}</>;
}
