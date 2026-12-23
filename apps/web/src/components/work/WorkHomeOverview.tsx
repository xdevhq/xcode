import { deriveWorkFlow, type WorkHomeProject } from "@xcode/client-runtime/state/work-home";
import type {
  ProjectWorkActivityTask,
  ProjectWorkAttentionItem,
  ProjectWorkTaskId,
} from "@xcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { FolderIcon, Maximize2Icon } from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { useAttentionEntries, useWorkHome } from "../../state/attention";
import { useProjects } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { WorkClock, WorkMeta, WorkPaneHeading } from "./WorkLayout";
import { workStateLabel } from "./workModel";
import { ActivityTaskTitle } from "./WorkOverviewSections";
import { WorkStatusGlyph } from "./WorkStatus";
import { useWorkRead } from "./useWorkRead";
import { WorkHomeLive } from "./WorkHomeLive";
import { WorkHomeMonitor } from "./WorkHomeMonitor";
import {
  itemTarget,
  type ProjectRef,
  projectsKey,
  refKey,
  type WorkEntry,
  workHomeActivityAtom,
  type WorkHomeTarget,
} from "./workHomeShared";

const WORK_HOME_VIEWS = ["canvases", "live", "monitor"] as const;
export type WorkHomeView = (typeof WORK_HOME_VIEWS)[number];

const FEED_SHOWN = 8;
/** Every canvas follows its project's stream, so the rest wait for a click. */
const PROJECTS_SHOWN = 12;
const ACTIVITY_SHOWN = 10;

/** Every project with work waiting or moving, each on a small canvas, beside what needs you. */
export function WorkHomeOverview({
  view,
  onViewChange,
  onOpen,
}: {
  readonly view: WorkHomeView;
  readonly onViewChange: (view: WorkHomeView) => void;
  readonly onOpen: (target: WorkHomeTarget) => void;
}) {
  const gt = useGT();
  const home = useWorkHome();
  const entries = useAttentionEntries().flatMap((entry) => (entry.type === "work" ? [entry] : []));
  const projects = useProjects();
  const [showAll, setShowAll] = useState(false);
  const titles = new Map(
    projects.map((project) => [
      refKey({ environmentId: project.environmentId, projectId: project.id }),
      project.title,
    ]),
  );
  const titleOf = (ref: ProjectRef) => titles.get(refKey(ref)) ?? gt("Project");
  const shown = showAll ? home.active : home.active.slice(0, PROJECTS_SHOWN);

  return (
    <div className="@container/work flex min-h-0 min-w-0 flex-1 flex-col">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
        <WorkspaceBreadcrumb ariaLabel={gt("Work breadcrumb")} className="shrink-0">
          <WorkspaceBreadcrumbItem current>
            <h1>
              <T>Work</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <WorkMeta className="min-w-0 flex-1 truncate tabular-nums">
          {[
            gt("{count, plural, one {{count} active project} other {{count} active projects}}", {
              count: home.active.length,
            }),
            gt("{count} running", { count: home.stats.running }),
            gt("{count} in review", { count: home.stats.inReview }),
            gt("{count} done this week", { count: home.stats.doneThisWeek }),
          ].join(" · ")}
          {home.stats.needsYou > 0 ? (
            <span className="font-medium text-warning-foreground">
              {" · "}
              {gt("{count, plural, one {{count} needs you} other {{count} need you}}", {
                count: home.stats.needsYou,
              })}
            </span>
          ) : null}
        </WorkMeta>
        <ToggleGroup
          aria-label={gt("Work view")}
          value={[view]}
          onValueChange={(next) => {
            const picked = WORK_HOME_VIEWS.find((candidate) => candidate === next[0]);
            if (picked) onViewChange(picked);
          }}
        >
          <Toggle value="canvases">
            <T>Canvases</T>
          </Toggle>
          <Toggle value="live">
            <T>Live</T>
          </Toggle>
          <Toggle value="monitor">
            <T>Monitor</T>
          </Toggle>
        </ToggleGroup>
      </WorkspacePageHeader>
      {view === "live" ? (
        <WorkHomeLive home={home} entries={entries} titleOf={titleOf} onOpen={onOpen} />
      ) : view === "monitor" ? (
        <WorkHomeMonitor
          projects={home.active}
          entries={entries}
          titleOf={titleOf}
          onOpen={onOpen}
          onShowLive={() => onViewChange("live")}
        />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto @5xl/work:flex-row @5xl/work:overflow-hidden">
          <aside
            aria-label={gt("Across projects")}
            className="flex w-full min-w-0 shrink-0 flex-col gap-6 border-b border-border/60 px-5 py-4 @5xl/work:order-last @5xl/work:w-88 @5xl/work:overflow-y-auto @5xl/work:border-b-0 @5xl/work:border-l"
          >
            <NeedsYou entries={entries} titleOf={titleOf} onOpen={onOpen} />
            {shown.length > 0 ? (
              <CrossProjectActivity projects={shown} titleOf={titleOf} onOpen={onOpen} />
            ) : null}
          </aside>
          <section
            aria-label={gt("Active projects")}
            className="flex min-w-0 flex-1 flex-col gap-3 p-4 @5xl/work:overflow-y-auto"
          >
            {home.active.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 px-4 py-3 text-sm text-muted-foreground">
                <T>
                  Nothing is waiting on you and nothing is running. Open a project's Work and add a
                  task to get started.
                </T>
              </p>
            ) : (
              <div className="grid min-w-0 grid-flow-row-dense gap-3 @2xl/work:grid-cols-2 @7xl/work:grid-cols-4">
                {shown.map((project) => (
                  <ProjectCanvas
                    key={refKey(project)}
                    project={project}
                    title={titleOf(project)}
                    entries={entries.filter(
                      (entry) =>
                        entry.environmentId === project.environmentId &&
                        entry.item.projectId === project.projectId,
                    )}
                    onOpen={onOpen}
                  />
                ))}
              </div>
            )}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {home.active.length > PROJECTS_SHOWN ? (
                <Button size="xs" variant="outline" onClick={() => setShowAll(!showAll)}>
                  {showAll
                    ? gt("Show fewer")
                    : gt("Show all {count}", { count: home.active.length })}
                </Button>
              ) : null}
              {home.quiet.length > 0 ? (
                <>
                  <WorkMeta>
                    {gt(
                      "{count, plural, one {{count} quiet project} other {{count} quiet projects}}",
                      {
                        count: home.quiet.length,
                      },
                    )}
                  </WorkMeta>
                  <Menu>
                    <MenuTrigger render={<Button size="xs" variant="ghost" />}>
                      <FolderIcon />
                      <T>Open a project</T>
                    </MenuTrigger>
                    <MenuPopup align="start" className="max-h-80 min-w-56">
                      {home.quiet.map((project) => (
                        <MenuItem
                          key={refKey(project)}
                          onClick={() => onOpen({ ...project, section: "overview" })}
                        >
                          <span className="min-w-0 truncate">{titleOf(project)}</span>
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                </>
              ) : null}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

const STUCK_STATES = new Set(["blocked", "failed"]);

/** One project: its name and counts over a small map of the tasks that are moving. */
function ProjectCanvas({
  project,
  title,
  entries,
  onOpen,
}: {
  readonly project: WorkHomeProject;
  readonly title: string;
  readonly entries: ReadonlyArray<WorkEntry>;
  readonly onOpen: (target: WorkHomeTarget) => void;
}) {
  const gt = useGT();
  const environment = useEnvironment(project.environmentId);
  const view = useWorkRead(project.environmentId, {
    projectId: project.projectId,
    operation: "graph",
  });
  const graph = view.special?.operation === "graph" ? view.special.value : null;
  // The card's size comes from the feed, so it doesn't jump when the graph arrives.
  const wide = project.running + project.inReview + project.needsYou > 1;
  const columns = wide ? 3 : 1;
  const flow = graph === null ? null : deriveWorkFlow(graph, columns);
  const onCanvas = new Set(flow?.items.map((item) => item.id));
  const missions = (graph?.nodes ?? []).filter(
    (node) =>
      node.kind === "mission" &&
      graph?.edges.some(
        (edge) => edge.kind === "includes" && edge.from === node.id && onCanvas.has(edge.to),
      ),
  );
  const moving = new Map(
    [...project.recent, ...project.active].map((task) => [task.taskId as string, task]),
  );
  const waiting = new Map(entries.map((entry) => [entry.item.taskId as string, entry.item]));
  const stuck = flow?.items.some((item) => STUCK_STATES.has(item.task.state ?? "")) ?? false;
  const width = wide ? 27 : 76;
  const left = (column: number) => (wide ? 2.5 + column * 34 : 12);
  const places = new Map(flow?.items.map((item) => [item.id, item]));

  return (
    <article
      aria-label={title}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card/40",
        wide && "@2xl/work:col-span-2",
        project.needsYou === 0
          ? "border-border/70"
          : stuck
            ? "border-destructive/40"
            : "border-warning/40",
      )}
    >
      <header className="flex h-10 min-w-0 shrink-0 items-center gap-2 border-b border-border/60 bg-card pr-1.5 pl-3.5">
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            project.needsYou === 0 ? "bg-info" : stuck ? "bg-destructive" : "bg-warning",
          )}
        />
        <h2
          className={cn(
            "truncate text-sm font-semibold",
            wide ? "max-w-1/2 shrink-0" : "min-w-0 flex-1",
          )}
        >
          {title}
        </h2>
        {wide ? (
          <WorkMeta className="min-w-0 flex-1 truncate">
            {missions.length > 0
              ? missions.map((mission) => mission.label).join(" · ")
              : environment?.label}
          </WorkMeta>
        ) : null}
        {wide && project.running > 0 ? (
          <WorkMeta className="shrink-0 tabular-nums">
            {gt("{count} running", { count: project.running })}
          </WorkMeta>
        ) : null}
        {project.needsYou > 0 ? (
          <span className="shrink-0 text-xs font-medium text-warning-foreground tabular-nums">
            {gt("{count, plural, one {{count} needs you} other {{count} need you}}", {
              count: project.needsYou,
            })}
          </span>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Open {project}", { project: title })}
                onClick={() => onOpen({ ...project, section: "overview" })}
              />
            }
          >
            <Maximize2Icon />
          </TooltipTrigger>
          <TooltipPopup>{gt("Open {project}", { project: title })}</TooltipPopup>
        </Tooltip>
      </header>
      <div className="relative h-56 min-w-0">
        {flow === null || flow.items.length === 0 ? (
          <WorkMeta className="absolute inset-0 flex items-center justify-center px-6 text-center">
            {flow === null && view.error === null
              ? null
              : (view.error ?? gt("No open tasks. Open the project to see what's waiting."))}
          </WorkMeta>
        ) : (
          <>
            <svg
              aria-hidden
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              className="absolute inset-0 size-full"
            >
              {flow.links.map(({ from, to }) => {
                const a = places.get(from)!;
                const b = places.get(to)!;
                const x1 = left(a.column) + width;
                const x2 = left(b.column);
                const middle = (x1 + x2) / 2;
                return (
                  <path
                    key={`${from}>${to}`}
                    d={`M${x1},${a.middle * 100} C${middle},${a.middle * 100} ${middle},${b.middle * 100} ${x2},${b.middle * 100}`}
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                    strokeDasharray={a.task.state === "completed" ? undefined : "4 3"}
                    className="stroke-muted-foreground/60"
                  />
                );
              })}
            </svg>
            {flow.items.map((item) => (
              <CanvasTask
                key={item.id}
                label={item.task.label}
                state={item.task.state ?? "unknown"}
                task={moving.get(item.task.refId)}
                waiting={waiting.get(item.task.refId)}
                style={{
                  left: `${left(item.column)}%`,
                  width: `${width}%`,
                  top: `${item.middle * 100}%`,
                }}
                onOpen={() =>
                  onOpen({
                    ...project,
                    section: "tasks",
                    taskId: item.task.refId as ProjectWorkTaskId,
                  })
                }
              />
            ))}
            {flow.hidden > 0 ? (
              <WorkMeta className="absolute right-2.5 bottom-1.5 tabular-nums">
                {gt("+{count} more", { count: flow.hidden })}
              </WorkMeta>
            ) : null}
          </>
        )}
      </div>
    </article>
  );
}

function CanvasTask({
  label,
  state,
  task,
  waiting,
  style,
  onOpen,
}: {
  readonly label: string;
  readonly state: string;
  readonly task: ProjectWorkActivityTask | undefined;
  readonly waiting: ProjectWorkAttentionItem | undefined;
  readonly style: React.CSSProperties;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const stuck = STUCK_STATES.has(state);
  const who = task?.worker?.name ?? task?.assignee;
  const status = m(waiting?.reason ?? workStateLabel(state));
  return (
    <button
      type="button"
      style={style}
      className={cn(
        "absolute flex -translate-y-1/2 flex-col gap-0.5 rounded-lg border bg-card px-2.5 py-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        stuck
          ? "border-destructive/40"
          : waiting
            ? "border-warning/40"
            : state === "ready" || state === "specified" || state === "draft"
              ? "border-dashed border-border"
              : "border-border",
      )}
      onClick={onOpen}
    >
      <span className="flex w-full min-w-0 items-start gap-1.5">
        <WorkStatusGlyph state={state} />
        <span className="line-clamp-2 min-w-0 flex-1 text-xs font-medium break-words">{label}</span>
      </span>
      <span
        className={cn(
          "w-full truncate ps-5 text-xs",
          stuck
            ? "text-destructive-foreground"
            : waiting
              ? "text-warning-foreground"
              : state === "completed"
                ? "text-success-foreground"
                : "text-muted-foreground",
        )}
      >
        {who ? `${who} · ${status}` : status}
      </span>
    </button>
  );
}

function NeedsYou({
  entries,
  titleOf,
  onOpen,
}: {
  readonly entries: ReadonlyArray<WorkEntry>;
  readonly titleOf: (ref: ProjectRef) => string;
  readonly onOpen: (target: WorkHomeTarget) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const oldestFirst = entries.toSorted((a, b) => a.item.at.localeCompare(b.item.at));
  const shown = expanded ? oldestFirst : oldestFirst.slice(0, FEED_SHOWN);
  const action = (item: ProjectWorkAttentionItem) =>
    item.kind === "question"
      ? gt("Answer")
      : item.kind === "decision" || /review|approval/i.test(item.reason)
        ? gt("Review")
        : gt("Open");
  return (
    <section aria-label={gt("Needs you")} className="flex min-w-0 flex-col gap-1">
      <WorkPaneHeading
        title={<T>Needs you</T>}
        actions={
          entries.length > 0 ? (
            <WorkMeta className="tabular-nums">
              {gt("{count} · oldest first", { count: entries.length })}
            </WorkMeta>
          ) : null
        }
      />
      {entries.length === 0 ? (
        <WorkMeta>
          <T>Nothing needs you right now.</T>
        </WorkMeta>
      ) : (
        <ul className="flex min-w-0 flex-col divide-y divide-border/60 border-y border-border/60">
          {shown.map((entry) => {
            const { item } = entry;
            const project = { environmentId: entry.environmentId, projectId: item.projectId };
            return (
              <li key={entry.key} className="flex min-w-0 items-start gap-3 py-3">
                <span
                  aria-hidden
                  className={cn(
                    "mt-1.5 size-2 shrink-0 rounded-full",
                    item.reason === "Blocked" || item.reason === "Failed"
                      ? "bg-destructive"
                      : "bg-warning",
                  )}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <p className="line-clamp-2 text-sm font-medium break-words">{item.title}</p>
                  <WorkMeta className="truncate">
                    {titleOf(project)} · {m(item.reason)} · <RelativeTime timestamp={item.at} />
                  </WorkMeta>
                </div>
                <Button
                  size="xs"
                  variant={item.kind === "question" ? "default" : "outline"}
                  aria-label={`${action(item)}: ${item.title}`}
                  onClick={() => onOpen(itemTarget(entry.environmentId, item))}
                >
                  {action(item)}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {entries.length > FEED_SHOWN ? (
        <Button
          size="xs"
          variant="ghost"
          className="self-start"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? gt("Show fewer") : gt("Show all {count}", { count: entries.length })}
        </Button>
      ) : null}
    </section>
  );
}

function CrossProjectActivity({
  projects,
  titleOf,
  onOpen,
}: {
  readonly projects: ReadonlyArray<ProjectRef>;
  readonly titleOf: (ref: ProjectRef) => string;
  readonly onOpen: (target: WorkHomeTarget) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const key = projectsKey(projects);
  const rows = useAtomValue(workHomeActivityAtom(key)).slice(0, ACTIVITY_SHOWN);
  return (
    <section aria-label={gt("Recent activity")} className="flex min-w-0 flex-col gap-1">
      <WorkPaneHeading
        title={<T>Recent activity</T>}
        actions={
          <WorkMeta>
            <T>all projects</T>
          </WorkMeta>
        }
      />
      {rows.length === 0 ? (
        <WorkMeta>
          <T>Nothing has happened here yet.</T>
        </WorkMeta>
      ) : null}
      {rows.map(({ environmentId, projectId, activity, label }) => {
        const actor = activity.attribution?.actor;
        const who = actor ? (actor.displayName ?? m(workStateLabel(actor.kind))) : null;
        const { taskId } = activity;
        return (
          <button
            key={`${environmentId}:${activity.activityId}`}
            type="button"
            className="-mx-2 flex min-w-0 items-baseline gap-3 rounded-md px-2 py-1 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() =>
              onOpen({
                environmentId,
                projectId,
                ...(taskId === undefined ? { section: "overview" } : { section: "tasks", taskId }),
              })
            }
          >
            <WorkClock value={activity.occurredAt} className="w-14" />
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
              <span className="font-medium text-foreground">
                {titleOf({ environmentId, projectId })}
              </span>{" "}
              {who ? `${who} · ` : ""}
              {m(label)}
              {taskId === undefined ? null : (
                <>
                  {" · "}
                  <ActivityTaskTitle
                    scope={{ environmentId, projectId, checkoutPath: "" }}
                    taskId={taskId}
                  />
                </>
              )}
            </span>
          </button>
        );
      })}
    </section>
  );
}
