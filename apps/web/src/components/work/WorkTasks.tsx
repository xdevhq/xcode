import {
  asProjectWorkTask,
  type ProjectWorkScope,
  type ProjectWorkSelection,
} from "@xcode/client-runtime/project-work";
import { ProjectWorkTaskId, type ProjectWorkTaskRead } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  EyeIcon,
  InboxIcon,
  ListChecksIcon,
  OctagonPauseIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShieldIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { observeResize } from "../../lib/observeResize";
import { cn, randomUUID } from "../../lib/utils";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Textarea } from "../ui/textarea";
import { Toggle as GroupToggle, ToggleGroup } from "../ui/toggle-group";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkEmpty, WorkField, WorkFormStatus, WorkMeta, WorkRow, WorkTime } from "./WorkLayout";
import { WorkNotice, WorkPager } from "./WorkNotice";
import { WorkTaskDetail } from "./WorkTaskDetail";
import { useWorkRead, WORK_PAGE_SIZE, workWriteBlockedReason } from "./useWorkRead";
import { useWorkPage } from "./useWorkRecords";
import { useWorkTeamRoster } from "./useWorkTeamRoster";
import { taskMember, type WorkRosterMember, WorkTaskAssignee } from "./WorkTaskAssignee";
import type { WorkWriter } from "./useWorkWriter";
import { workStateLabel } from "./workModel";
import { WorkStatusGlyph } from "./WorkStatus";
import { newCommandId } from "./workTaskSurface";
import {
  boardWorkTasks,
  groupWorkTasks,
  taskApprovalBadge,
  workTaskFilterOptions,
  workTaskFlag,
  type WorkBoardColumnId,
  type WorkTaskCounts,
  type WorkTaskFilter,
  type WorkTaskFlag,
} from "@xcode/client-runtime/project-work-team";

const DELIVERABLES = {
  code: msg("Code change"),
  research: msg("Research"),
  plan: msg("Plan"),
  review: msg("Review"),
  "non-code": msg("Other deliverable"),
  reminder: msg("Reminder"),
} as const;
type Deliverable = keyof typeof DELIVERABLES;

type TaskFilter = WorkTaskFilter;

const EMPTY_TITLES: Record<TaskFilter, string> = {
  all: msg("No tasks yet"),
  "in-progress": msg("No in progress tasks"),
  "in-review": msg("No in review tasks"),
  blocked: msg("No blocked tasks"),
  failed: msg("No failed tasks"),
  ready: msg("No ready tasks"),
  specified: msg("No specified tasks"),
  draft: msg("No draft tasks"),
  completed: msg("No completed tasks"),
  canceled: msg("No canceled tasks"),
};
type TaskCounts = WorkTaskCounts;

const COLUMN_DOT: Record<WorkBoardColumnId, string> = {
  backlog: "bg-muted-foreground/60",
  ready: "bg-muted-foreground",
  running: "bg-info",
  review: "bg-warning",
  done: "bg-success",
};

/** The board needs room for its columns; the @3xl container width the page used before. */
// Five 12rem columns plus gaps: below this the board would clip, so the grouped list shows instead.
const BOARD_MIN_WIDTH = 5 * 192 + 4 * 12;
const COLLAPSED_GROUPS_KEY = "xcode:work:collapsed-task-groups";
const GroupIds = Schema.Array(Schema.String);
const DEFAULT_COLLAPSED_GROUPS: ReadonlyArray<string> = ["done"];

export function WorkTasks({
  scope,
  writer,
  taskId,
  onSelectTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly writer: WorkWriter;
  readonly taskId: ProjectWorkTaskId | undefined;
  readonly onSelectTask: (taskId: ProjectWorkTaskId | undefined, title?: string) => void;
}) {
  const [filter, setFilter] = useState<TaskFilter>("all");
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "supervision",
  });
  const rawSummary = view.special?.operation === "supervision" ? view.special.value : null;
  const counts: TaskCounts | null =
    view.status === "ready" && rawSummary?.availability === "available"
      ? rawSummary.taskCounts
      : null;
  if (taskId !== undefined) {
    return (
      <WorkTaskDetail
        key={taskId}
        scope={scope}
        taskId={taskId}
        writer={writer}
        onOpenTask={onSelectTask}
        onBack={() => onSelectTask(undefined)}
      />
    );
  }
  return (
    <TaskList
      key={filter}
      scope={scope}
      writer={writer}
      filter={filter}
      counts={counts}
      onFilterChange={setFilter}
      onSelectTask={onSelectTask}
    />
  );
}

function TaskList({
  scope,
  writer,
  filter,
  counts,
  onFilterChange,
  onSelectTask,
}: {
  scope: ProjectWorkScope;
  writer: WorkWriter;
  filter: TaskFilter;
  counts: TaskCounts | null;
  onFilterChange: (filter: TaskFilter) => void;
  onSelectTask: (id: ProjectWorkTaskId, title?: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [creating, setCreating] = useState(false);
  const [wide, setWide] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useLocalStorage(
    COLLAPSED_GROUPS_KEY,
    DEFAULT_COLLAPSED_GROUPS,
    GroupIds,
  );
  const pager = useWorkPage(
    scope.environmentId,
    {
      projectId: scope.projectId,
      operation: "tasks",
      ...(filter === "all" ? {} : { state: filter }),
    },
    WORK_PAGE_SIZE,
  );
  const view = pager.view;
  const { roster } = useWorkTeamRoster(scope);
  const createBlocked = workWriteBlockedReason(view, writer.canWrite);
  const tasks = (view.page?.items ?? []).flatMap((item): ProjectWorkTaskRead[] => {
    const task = asProjectWorkTask(item.value);
    return task === null || task.projectId !== scope.projectId ? [] : [task];
  });
  const unknown = (view.page?.items.length ?? 0) - tasks.length;
  const groups = groupWorkTasks(tasks, counts, filter);
  const columns = boardWorkTasks(tasks, counts, filter);
  const hasGroups = groups.some((group) => !group.empty);
  const toggleGroup = (id: string) =>
    setCollapsedGroups((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  const filterOptions = workTaskFilterOptions(counts, filter);
  return (
    <div
      className="flex min-w-0 flex-1 flex-col"
      ref={(element) => {
        if (!element) return;
        const measure = () => setWide(element.clientWidth >= BOARD_MIN_WIDTH);
        measure();
        return observeResize(element, measure);
      }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-6 py-2.5">
        <h2 className="sr-only">
          <T>Tasks</T>
        </h2>
        <div
          role="group"
          aria-label={gt("Filter tasks")}
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          {filterOptions.map(({ state, label, count }) => (
            <Toggle
              key={state}
              variant="pill"
              size="xs"
              pressed={filter === state}
              aria-label={count === undefined ? m(label) : `${m(label)} ${count}`}
              onPressedChange={() => onFilterChange(state)}
            >
              <span className="text-xs">{state === "all" ? gt("All") : m(label)}</span>
              {count === undefined ? null : (
                <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
              )}
            </Toggle>
          ))}
        </div>
        <span className="flex-1" />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                disabled={creating || createBlocked !== null}
                onClick={() => setCreating(true)}
              />
            }
          >
            <PlusIcon />
            <T>Task</T>
          </TooltipTrigger>
          <TooltipPopup>{m(createBlocked) ?? gt("New task")}</TooltipPopup>
        </Tooltip>
      </div>
      {creating && view.page ? (
        <div className="border-b border-border/60 px-6 py-4">
          <SettingsGroup className="max-w-2xl">
            <NewTaskForm
              scope={scope}
              writer={writer}
              selection={{ ...scope, revision: view.page.revision, taskRevision: 0 }}
              blocked={createBlocked}
              onCancel={() => setCreating(false)}
              onCreated={(id) => {
                setCreating(false);
                onSelectTask(id);
              }}
            />
          </SettingsGroup>
        </div>
      ) : null}
      {view.status !== "ready" ? (
        <div className="px-6 pt-4">
          <WorkNotice view={view} subject="tasks" />
        </div>
      ) : null}
      {view.page !== null && view.page.items.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-6 py-10">
          <WorkEmpty
            title={m(EMPTY_TITLES[filter])}
            detail={
              filter === "all"
                ? gt("Start with a title. Scope, plan and approvals come next.")
                : gt("Try another status to find work.")
            }
          />
          {filter !== "all" ? (
            <Button size="sm" variant="ghost" onClick={() => onFilterChange("all")}>
              <T>Show all tasks</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {/* Narrow: what needs you first. Wide: the lifecycle board, with needs-you as card flags. */}
      {hasGroups && !wide ? (
        <div className="flex min-w-0 flex-col">
          {groups.map((group) => {
            if (group.empty) return null;
            const collapsed = collapsedGroups.includes(group.id);
            return (
              <section
                key={group.id}
                aria-label={m(group.label)}
                className="flex min-w-0 flex-col border-b border-border/60"
              >
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroup(group.id)}
                  className={cn(
                    "flex w-full shrink-0 items-center gap-1.5 px-6 py-2.5 text-left text-xs font-medium outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    group.id === "needs-you" ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  <ChevronRightIcon
                    aria-hidden="true"
                    className={cn("size-3 shrink-0", !collapsed && "rotate-90")}
                  />
                  <span className="flex-1">{m(group.label)}</span>
                  <span className="tabular-nums">{group.count}</span>
                </button>
                {collapsed
                  ? null
                  : group.tasks.map((task) => (
                      <TaskItem
                        key={task.taskId}
                        layout="row"
                        task={task}
                        worker={taskMember(roster, task)}
                        onSelectTask={onSelectTask}
                      />
                    ))}
              </section>
            );
          })}
        </div>
      ) : null}
      {hasGroups && wide ? (
        <div
          role="list"
          aria-label={gt("Task board")}
          className="grid min-h-0 min-w-0 flex-1 auto-cols-[minmax(13rem,1fr)] grid-flow-col gap-4 overflow-x-auto px-6 py-4"
        >
          {columns.map((column) => (
            <section
              key={column.id}
              role="listitem"
              aria-label={m(column.label)}
              className="flex min-h-0 min-w-0 flex-col gap-2.5"
            >
              <h3 className="m-0 flex shrink-0 items-center gap-2 px-0.5 text-sm font-medium text-foreground">
                <span
                  aria-hidden="true"
                  className={cn("size-2 shrink-0 rounded-full", COLUMN_DOT[column.id])}
                />
                <span>{m(column.label)}</span>
                <span className="text-xs font-normal tabular-nums text-muted-foreground">
                  {column.count}
                </span>
              </h3>
              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pb-2">
                {column.tasks.map((task) => (
                  <TaskItem
                    key={task.taskId}
                    layout="card"
                    task={task}
                    worker={taskMember(roster, task)}
                    onSelectTask={onSelectTask}
                  />
                ))}
                {column.tasks.length === 0 ? (
                  <div className="flex flex-col items-center gap-1 rounded-lg border border-dashed border-border/60 px-4 py-5 text-center text-xs text-muted-foreground">
                    <InboxIcon aria-hidden="true" className="size-4" />
                    <T>No tasks</T>
                  </div>
                ) : column.count !== undefined && column.count > column.tasks.length ? (
                  <div className="rounded-lg border border-dashed border-border/60 px-4 py-2 text-center text-xs text-muted-foreground">
                    {gt("{count} more on other pages", {
                      count: column.count - column.tasks.length,
                    })}
                  </div>
                ) : null}
              </div>
            </section>
          ))}
        </div>
      ) : null}
      {unknown > 0 ? (
        <WorkMeta className="px-6">
          {gt(
            "{count, plural, one {{count} record from a newer server can't be shown here.} other {{count} records from a newer server can't be shown here.}}",
            { count: unknown },
          )}
        </WorkMeta>
      ) : null}
      <div className="px-6">
        <WorkPager pager={pager} noun="Tasks" />
      </div>
    </div>
  );
}

function TaskFlagLine({ flag }: { readonly flag: WorkTaskFlag }) {
  const gt = useGT();
  const m = useMessages();
  const urgent = flag.kind === "failed" || flag.kind === "blocked";
  const Icon =
    flag.kind === "failed"
      ? CircleAlertIcon
      : flag.kind === "blocked"
        ? OctagonPauseIcon
        : flag.kind === "needs-review"
          ? EyeIcon
          : ShieldIcon;
  const label =
    flag.kind === "failed"
      ? flag.failureKind
        ? m(workStateLabel(flag.failureKind))
        : gt("Failed")
      : flag.kind === "blocked"
        ? gt("Blocked")
        : flag.kind === "needs-review"
          ? gt("Needs your review")
          : gt("Needs approval");
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1 text-xs font-medium",
        urgent ? "text-destructive-foreground" : "text-warning-foreground",
      )}
    >
      <Icon aria-hidden="true" className="size-3 shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  );
}

function TaskItem(props: {
  readonly layout: "row" | "card";
  readonly task: ProjectWorkTaskRead;
  readonly worker: WorkRosterMember | undefined;
  readonly onSelectTask: (id: ProjectWorkTaskId, title?: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { task, worker } = props;
  const criteria = task.specification?.criterionIds.length ?? 0;
  const flag = workTaskFlag(task);
  const approved = taskApprovalBadge(task) === "approved";
  const name = worker?.name ?? task.assignee?.displayName;
  if (props.layout === "row") {
    return (
      <button
        type="button"
        onClick={() => props.onSelectTask(task.taskId, task.title)}
        className="flex w-full min-w-0 items-start gap-2.5 border-t border-border/60 px-6 py-3 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="pt-0.5">
          <WorkStatusGlyph state={task.state} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="line-clamp-2 text-sm leading-5 font-medium break-words">
            {task.title}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            <span>{m(workStateLabel(task.state))}</span>
            {name ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{name}</span>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <WorkTime value={task.updatedAt} />
          </span>
          {flag ? <TaskFlagLine flag={flag} /> : null}
        </span>
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => props.onSelectTask(task.taskId, task.title)}
      className={cn(
        "flex w-full min-w-0 shrink-0 flex-col gap-1.5 rounded-lg border bg-card px-3 py-2.5 text-left shadow-xs outline-none hover:border-border focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        task.state === "completed" || task.state === "canceled" ? "opacity-70" : "",
        flag?.kind === "failed" || flag?.kind === "blocked"
          ? "border-destructive/40"
          : flag
            ? "border-warning/40"
            : "border-border/70",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <WorkStatusGlyph state={task.state} />
        <span className="min-w-0 truncate">{m(workStateLabel(task.state))}</span>
        {approved ? (
          <span className="ms-auto inline-flex shrink-0 items-center gap-1 text-success-foreground">
            <ShieldCheckIcon aria-hidden="true" className="size-3" />
            <T>Approved</T>
          </span>
        ) : null}
      </span>
      <span className="line-clamp-3 text-sm leading-5 font-medium break-words">{task.title}</span>
      {flag ? <TaskFlagLine flag={flag} /> : null}
      {task.summary ? (
        <span className="line-clamp-2 text-xs leading-4 text-muted-foreground">{task.summary}</span>
      ) : null}
      <span className="flex min-w-0 items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
        <WorkTaskAssignee task={task} worker={worker} />
        <span className="flex shrink-0 items-center gap-2 tabular-nums">
          {criteria > 0 ? (
            <span
              className="inline-flex items-center gap-1"
              aria-label={gt("{count, plural, one {{count} criterion} other {{count} criteria}}", {
                count: criteria,
              })}
            >
              <ListChecksIcon aria-hidden="true" className="size-3" />
              {criteria}
            </span>
          ) : null}
          {task.watchers.length > 0 ? (
            <span
              className="inline-flex items-center gap-1"
              aria-label={gt("{count} watching", { count: task.watchers.length })}
            >
              <EyeIcon aria-hidden="true" className="size-3" />
              {task.watchers.length}
            </span>
          ) : null}
          <RelativeTime timestamp={task.updatedAt} />
        </span>
      </span>
    </button>
  );
}

function NewTaskForm({
  scope,
  writer,
  selection,
  blocked,
  onCancel,
  onCreated,
}: {
  readonly scope: ProjectWorkScope;
  readonly writer: WorkWriter;
  readonly selection: ProjectWorkSelection;
  readonly blocked: string | null;
  readonly onCancel: () => void;
  readonly onCreated: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const deliverables = Object.fromEntries(
    Object.entries(DELIVERABLES).map(([value, label]) => [value, m(label)]),
  );
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [mode, setMode] = useState<"guided" | "simple">("guided");
  const [deliverable, setDeliverable] = useState<Deliverable>("code");
  const key = "task:create";
  const submit = async () => {
    const taskId = ProjectWorkTaskId.make(randomUUID());
    // A new task depends on nothing the user reviewed, so it binds to the current list revision.
    const sent = await writer.submit(key, selection, selection, {
      type: "project-work.task.create",
      commandId: newCommandId(),
      projectId: scope.projectId,
      expectedRevision: selection.revision,
      taskId,
      title: title.trim(),
      ...(summary.trim() ? { summary: summary.trim() } : {}),
      ...(mode === "guided" ? { deliverableKind: deliverable } : {}),
      createdAt: new Date().toISOString(),
    });
    if (sent) onCreated(taskId);
  };
  return (
    <WorkRow className="gap-3">
      <WorkField label={gt("Title")}>
        {(id) => (
          <Input
            id={id}
            maxLength={4000}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        )}
      </WorkField>
      <WorkField label={gt("Summary (optional)")}>
        {(id) => (
          <Textarea
            id={id}
            size="sm"
            maxLength={32000}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
          />
        )}
      </WorkField>
      <ToggleGroup
        aria-label={gt("Task kind")}
        value={[mode]}
        onValueChange={(next) => {
          if (next[0] === "guided" || next[0] === "simple") setMode(next[0]);
        }}
      >
        <GroupToggle value="guided">
          <T>Guided</T>
        </GroupToggle>
        <GroupToggle value="simple">
          <T>Simple</T>
        </GroupToggle>
      </ToggleGroup>
      {mode === "guided" ? (
        <WorkField
          label={gt("Deliverable")}
          hint={gt("Guided tasks record scope and plan approvals. Approving never starts work.")}
        >
          {(id) => (
            <Select
              value={deliverable}
              items={deliverables}
              onValueChange={(value) => {
                if (typeof value === "string" && value in DELIVERABLES)
                  setDeliverable(value as Deliverable);
              }}
            >
              <SelectTrigger id={id}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {Object.entries(deliverables).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
        </WorkField>
      ) : (
        <WorkMeta>
          <T>Simple tasks keep a scope, criteria and one approval, without a plan.</T>
        </WorkMeta>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={title.trim() === "" || blocked !== null || writer.pendingKey !== null}
          onClick={() => void submit()}
        >
          {writer.pendingKey === key ? gt("Creating…") : gt("Create task")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
      </div>
      <WorkFormStatus message={writer.failureFor(key)} />
    </WorkRow>
  );
}
