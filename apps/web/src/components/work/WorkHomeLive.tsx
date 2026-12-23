import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { WorkHome } from "@xcode/client-runtime/state/work-home";
import {
  workPipeline,
  type WorkPipelineProgress,
  type WorkPipelineStage,
} from "@xcode/client-runtime/state/work-live";
import type {
  ProjectWorkAttentionItem,
  ProjectWorkTaskId,
  ProjectWorkTraceRow,
} from "@xcode/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  itemTarget,
  type ProjectRef,
  projectsKey,
  taskKey,
  WorkAge,
  type WorkEntry,
  workHomeActivityAtom,
  type WorkHomeTarget,
  workHomeTraceAtom,
} from "./workHomeShared";
import { WorkClock, WorkMeta, WorkPaneHeading } from "./WorkLayout";
import { workStateLabel, workStateVariant } from "./workModel";
import { ActivityTaskTitle } from "./WorkOverviewSections";
import { WorkStatusGlyph } from "./WorkStatus";
import { useWorkTaskThread, WorkTaskOutput } from "./WorkTaskOutput";
import { WorkTaskQuestion } from "./WorkTaskQuestion";

/** Every project here follows its own stream. */
const PROJECTS_SHOWN = 12;
const TASKS_SHOWN = 12;
const NEEDS_SHOWN = 8;
const ACTIVITY_SHOWN = 10;
const OUTPUT_LINES = 8;
const ROW_GRID = "gap-x-4 @3xl/work:grid-cols-[minmax(0,1fr)_20rem_8rem_2.5rem]";

const STUCK_REASONS = new Set(["Blocked", "Failed"]);
const STATE_RANK = ["failed", "blocked", "in-review", "in-progress", "ready", "specified", "draft"];

interface LiveTask {
  readonly project: ProjectRef;
  readonly row: ProjectWorkTraceRow;
  readonly who: string | undefined;
  readonly waiting: ProjectWorkAttentionItem | undefined;
}
type Selection =
  | { readonly type: "task"; readonly key: string }
  | { readonly type: "entry"; readonly key: string };

const isAsking = (task: LiveTask) => task.waiting?.kind === "question";
const entryProject = (entry: WorkEntry): ProjectRef => ({
  environmentId: entry.environmentId,
  projectId: entry.item.projectId,
});

/** Where every open task stands, what just happened, and the one thing you picked in detail. */
export function WorkHomeLive({
  home,
  entries,
  titleOf,
  onOpen,
}: {
  readonly home: WorkHome;
  readonly entries: ReadonlyArray<WorkEntry>;
  readonly titleOf: (ref: ProjectRef) => string;
  readonly onOpen: (target: WorkHomeTarget) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [showAllNeeds, setShowAllNeeds] = useState(false);
  const projects = home.active.slice(0, PROJECTS_SHOWN);
  const key = projectsKey(projects);
  const traced = useAtomValue(workHomeTraceAtom(key));
  const activity = useAtomValue(workHomeActivityAtom(key)).slice(0, ACTIVITY_SHOWN);

  const people = new Map(
    projects.flatMap((project) =>
      [...project.recent, ...project.active].map((task) => [
        taskKey(project, task.taskId),
        task.worker?.name ?? task.assignee,
      ]),
    ),
  );
  const needs = entries.toSorted(
    (a, b) =>
      // A question holds an agent up right now, so it comes before work that waits for a look.
      Number(b.item.kind === "question") - Number(a.item.kind === "question") ||
      a.item.at.localeCompare(b.item.at),
  );
  const waiting = new Map(
    needs
      .toReversed()
      .flatMap((entry) =>
        entry.item.taskId === undefined
          ? []
          : [[taskKey(entryProject(entry), entry.item.taskId), entry.item] as const],
      ),
  );
  const rank = (task: LiveTask) =>
    (isAsking(task) ? -STATE_RANK.length : 0) +
    (task.waiting ? 0 : STATE_RANK.length) +
    Math.max(0, STATE_RANK.indexOf(task.row.state));
  const tasks = traced
    .filter(({ row }) => row.state !== "completed")
    .map(({ row, ...project }): LiveTask => {
      const id = taskKey(project, row.taskId);
      return { project, row, who: people.get(id), waiting: waiting.get(id) };
    })
    .sort((a, b) => rank(a) - rank(b) || b.row.updatedAt.localeCompare(a.row.updatedAt));
  const shown = showAll ? tasks : tasks.slice(0, TASKS_SHOWN);

  // Nothing picked, or it is gone: the first thing that needs you, else the first task.
  const pickedEntry =
    selection?.type === "entry" ? needs.find((entry) => entry.key === selection.key) : undefined;
  const pickedTask =
    selection?.type === "task"
      ? tasks.find((task) => taskKey(task.project, task.row.taskId) === selection.key)
      : undefined;
  const entry = pickedTask ? undefined : (pickedEntry ?? needs[0]);
  const task =
    pickedTask ??
    (entry
      ? tasks.find(
          (candidate) =>
            entry.item.taskId !== undefined &&
            taskKey(candidate.project, candidate.row.taskId) ===
              taskKey(entryProject(entry), entry.item.taskId),
        )
      : tasks[0]);
  const activeKey = task ? taskKey(task.project, task.row.taskId) : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto @5xl/work:flex-row @5xl/work:overflow-hidden">
      <div className="flex min-w-0 flex-1 flex-col gap-6 p-5 @5xl/work:overflow-y-auto">
        <section
          aria-label={gt("Totals")}
          className="grid min-w-0 grid-cols-2 gap-2 @xl/work:grid-cols-4"
        >
          <Stat
            value={home.stats.needsYou}
            label={gt("Need you")}
            className="text-warning-foreground"
          />
          <Stat value={home.stats.running} label={gt("Running")} className="text-info-foreground" />
          <Stat value={home.stats.inReview} label={gt("In review")} />
          <Stat
            value={home.stats.doneThisWeek}
            label={gt("Done this week")}
            className="text-success-foreground"
          />
        </section>

        <section aria-label={gt("Active work")} className="flex min-w-0 flex-col gap-2">
          <WorkPaneHeading
            title={<T>Active work</T>}
            actions={
              <WorkMeta className="tabular-nums">
                {gt(
                  "{count, plural, one {{count} active project} other {{count} active projects}}",
                  {
                    count: home.active.length,
                  },
                )}
              </WorkMeta>
            }
          />
          {tasks.length === 0 ? (
            <WorkMeta>
              <T>No open tasks yet.</T>
            </WorkMeta>
          ) : (
            <div className="min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card/40">
              <div
                aria-hidden
                className={cn(
                  "hidden border-b border-border/60 px-3.5 py-2 text-xs text-muted-foreground @3xl/work:grid",
                  ROW_GRID,
                )}
              >
                <span>{gt("Task / agent")}</span>
                <span>{gt("Pipeline")}</span>
                <span>{gt("Status")}</span>
                <span className="text-right">{gt("Age")}</span>
              </div>
              <ul className="flex min-w-0 flex-col divide-y divide-border/60">
                {shown.map((item) => {
                  const id = taskKey(item.project, item.row.taskId);
                  return (
                    <TaskRow
                      key={id}
                      task={item}
                      projectTitle={titleOf(item.project)}
                      selected={id === activeKey}
                      onSelect={() => setSelection({ type: "task", key: id })}
                    />
                  );
                })}
              </ul>
            </div>
          )}
          {tasks.length > TASKS_SHOWN ? (
            <Button
              size="xs"
              variant="ghost"
              className="self-start"
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? gt("Show fewer") : gt("Show all {count}", { count: tasks.length })}
            </Button>
          ) : null}
        </section>

        <section aria-label={gt("Recent activity")} className="flex min-w-0 flex-col gap-2">
          <WorkPaneHeading title={<T>Recent activity</T>} />
          {activity.length === 0 ? (
            <WorkMeta>
              <T>Nothing has happened here yet.</T>
            </WorkMeta>
          ) : (
            <ul className="flex min-w-0 flex-col divide-y divide-border/60 rounded-xl border border-border/70 bg-card/40">
              {activity.map(({ environmentId, projectId, activity: event, label }) => {
                const project = { environmentId, projectId };
                const actor = event.attribution?.actor;
                return (
                  <li
                    key={`${environmentId}:${event.activityId}`}
                    className="flex min-w-0 items-baseline gap-3 px-3.5 py-2"
                  >
                    <WorkClock value={event.occurredAt} className="w-16" />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      <span className="font-medium">{label}</span>{" "}
                      <span className="text-muted-foreground">
                        {event.taskId === undefined ? null : (
                          <ActivityTaskTitle
                            scope={{ ...project, checkoutPath: "" }}
                            taskId={event.taskId}
                          />
                        )}
                        {actor ? ` · ${actor.displayName ?? m(workStateLabel(actor.kind))}` : ""}
                      </span>
                    </span>
                    <WorkMeta className="shrink-0">{titleOf(project)}</WorkMeta>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <aside
        aria-label={gt("Details")}
        className="flex w-full min-w-0 shrink-0 flex-col gap-6 border-t border-border/60 px-5 py-5 @5xl/work:w-96 @5xl/work:overflow-y-auto @5xl/work:border-t-0 @5xl/work:border-l"
      >
        <WorkPaneHeading
          title={<T>Details</T>}
          detail={task ? titleOf(task.project) : entry ? titleOf(entryProject(entry)) : undefined}
        />
        {task ? (
          <TaskDetails
            key={activeKey}
            task={task}
            projectTitle={titleOf(task.project)}
            onOpen={onOpen}
          />
        ) : entry ? (
          <EntryDetails entry={entry} projectTitle={titleOf(entryProject(entry))} onOpen={onOpen} />
        ) : null}
        <section aria-label={gt("Needs you")} className="flex min-w-0 flex-col gap-2">
          <WorkPaneHeading
            title={<T>Needs you</T>}
            detail={needs.length > 0 ? String(needs.length) : undefined}
          />
          {needs.length === 0 ? (
            <WorkMeta>
              <T>Nothing needs you right now.</T>
            </WorkMeta>
          ) : (
            <ul className="flex min-w-0 flex-col divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card/40">
              {(showAllNeeds ? needs : needs.slice(0, NEEDS_SHOWN)).map((candidate) => (
                <li key={candidate.key}>
                  <button
                    type="button"
                    aria-pressed={candidate.key === entry?.key}
                    className={cn(
                      "flex w-full min-w-0 items-center gap-2.5 px-3 py-2.5 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      candidate.key === entry?.key && "bg-accent/60",
                    )}
                    onClick={() => setSelection({ type: "entry", key: candidate.key })}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        STUCK_REASONS.has(candidate.item.reason) ? "bg-destructive" : "bg-warning",
                      )}
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium">{candidate.item.title}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {titleOf(entryProject(candidate))} · {m(candidate.item.reason)}
                      </span>
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {needs.length > NEEDS_SHOWN ? (
            <Button
              size="xs"
              variant="ghost"
              className="self-start"
              onClick={() => setShowAllNeeds(!showAllNeeds)}
            >
              {showAllNeeds ? gt("Show fewer") : gt("Show all {count}", { count: needs.length })}
            </Button>
          ) : null}
        </section>
      </aside>
    </div>
  );
}

function Stat({
  value,
  label,
  className,
}: {
  readonly value: number;
  readonly label: string;
  readonly className?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col rounded-lg border border-border/60 bg-card/40 px-3.5 py-2.5">
      <span className={cn("text-lg font-semibold tabular-nums", value > 0 && className)}>
        {value}
      </span>
      <span className="truncate text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

const STEP_CLASS: Record<WorkPipelineProgress, string> = {
  done: "bg-success/16 text-success-foreground",
  running: "bg-info/16 text-info-foreground",
  waiting: "bg-warning/16 text-warning-foreground",
  stuck: "bg-destructive/16 text-destructive-foreground",
  pending: "bg-muted text-muted-foreground",
};

function Pipeline({ task }: { readonly task: LiveTask }) {
  const gt = useGT();
  const stages: Record<WorkPipelineStage, string> = {
    scope: gt("Scope"),
    build: gt("Build"),
    verify: gt("Verify"),
    review: gt("Review"),
  };
  const progress: Record<WorkPipelineProgress, string> = {
    done: gt("done"),
    running: gt("in progress"),
    waiting: gt("waiting on you"),
    stuck: gt("stuck"),
    pending: gt("not started"),
  };
  return (
    <ol aria-label={gt("Pipeline")} className="grid min-w-0 grid-cols-4 gap-1">
      {workPipeline(task.row, isAsking(task)).map((step) => (
        <li
          key={step.stage}
          className={cn(
            "truncate rounded-sm px-1.5 py-0.5 text-center text-xs tabular-nums",
            STEP_CLASS[step.progress],
          )}
        >
          {stages[step.stage]}
          {step.of === undefined ? null : ` ${step.met}/${step.of}`}
          <span className="sr-only">, {progress[step.progress]}</span>
        </li>
      ))}
    </ol>
  );
}

function TaskStatus({ task }: { readonly task: LiveTask }) {
  const m = useMessages();
  const { state } = task.row;
  return (
    <Badge
      variant={
        task.waiting && (isAsking(task) || (state !== "failed" && state !== "blocked"))
          ? "warning"
          : workStateVariant(state)
      }
    >
      {m(task.waiting?.reason ?? workStateLabel(state))}
    </Badge>
  );
}

function TaskRow({
  task,
  projectTitle,
  selected,
  onSelect,
}: {
  readonly task: LiveTask;
  readonly projectTitle: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        className={cn(
          "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-y-2 px-3.5 py-2.5 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          ROW_GRID,
          selected && "bg-accent/60",
        )}
        onClick={onSelect}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <WorkStatusGlyph state={task.row.state} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium">{task.row.title}</span>
            <span className="truncate text-xs text-muted-foreground">
              {task.who ?? gt("Unassigned")} · {projectTitle}
            </span>
          </span>
        </span>
        <span className="order-last col-span-full min-w-0 @3xl/work:order-none @3xl/work:col-span-1">
          <Pipeline task={task} />
        </span>
        <span className="flex min-w-0">
          <TaskStatus task={task} />
        </span>
        <span className="hidden text-right text-xs text-muted-foreground tabular-nums @3xl/work:block">
          <WorkAge at={task.row.updatedAt} />
        </span>
      </button>
    </li>
  );
}

function TaskDetails({
  task,
  projectTitle,
  onOpen,
}: {
  readonly task: LiveTask;
  readonly projectTitle: string;
  readonly onOpen: (target: WorkHomeTarget) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, projectId } = task.project;
  const taskId = task.row.taskId as ProjectWorkTaskId;
  const threadRef = useWorkTaskThread(task.project, taskId);
  const { attempts, failedAttempts, criteria } = task.row;
  return (
    <section aria-label={task.row.title} className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="text-base font-semibold break-words">{task.row.title}</h2>
        <WorkMeta className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span>
            {task.who ?? gt("Unassigned")} · {projectTitle}
          </span>
          <TaskStatus task={task} />
        </WorkMeta>
      </div>
      {task.waiting?.detail ? <p className="text-sm break-words">{task.waiting.detail}</p> : null}
      <WorkTaskQuestion project={task.project} taskId={taskId} />
      <Pipeline task={task} />
      <WorkMeta className="tabular-nums">
        {[
          gt("{met} of {total} criteria met", {
            met: criteria.met + criteria.waived,
            total: criteria.total,
          }),
          gt("{count, plural, one {{count} attempt} other {{count} attempts}}", {
            count: attempts,
          }),
          failedAttempts > 0 ? gt("{count} failed", { count: failedAttempts }) : null,
        ]
          .filter((part) => part !== null)
          .join(" · ")}
      </WorkMeta>
      <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/60 bg-card/40 px-3 py-2.5">
        <WorkTaskOutput
          project={task.project}
          taskId={taskId}
          threadRef={threadRef}
          lines={OUTPUT_LINES}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          variant="outline"
          onClick={() => onOpen({ environmentId, projectId, section: "tasks", taskId })}
        >
          <T>Open task</T>
        </Button>
        {threadRef === null ? null : (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              })
            }
          >
            <T>Open thread</T>
          </Button>
        )}
      </div>
    </section>
  );
}

/** Something that needs you and is not about one open task, such as a decision. */
function EntryDetails({
  entry,
  projectTitle,
  onOpen,
}: {
  readonly entry: WorkEntry;
  readonly projectTitle: string;
  readonly onOpen: (target: WorkHomeTarget) => void;
}) {
  const m = useMessages();
  const { item } = entry;
  return (
    <section aria-label={item.title} className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="text-base font-semibold break-words">{item.title}</h2>
        <WorkMeta>
          {projectTitle} · {m(item.reason)} · <WorkAge at={item.at} />
        </WorkMeta>
      </div>
      {item.detail ? <p className="text-sm break-words">{item.detail}</p> : null}
      <div>
        <Button
          size="xs"
          variant="outline"
          onClick={() => onOpen(itemTarget(entry.environmentId, item))}
        >
          <T>Open</T>
        </Button>
      </div>
    </section>
  );
}
