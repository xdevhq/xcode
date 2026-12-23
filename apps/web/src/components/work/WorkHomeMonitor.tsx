import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { WorkHomeProject } from "@xcode/client-runtime/state/work-home";
import type {
  ProjectWorkAttentionItem,
  ProjectWorkTaskId,
  ScopedThreadRef,
} from "@xcode/contracts";
import { XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { useDiffPanelStore } from "../../diffPanelStore";
import { cn } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import SideThreadPane from "../chat/SideThreadPane";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkAgentStream } from "./WorkAgentStream";
import {
  type ProjectRef,
  projectsKey,
  taskKey,
  WorkAge,
  type WorkEntry,
  type WorkHomeTarget,
  workHomeThreadsAtom,
} from "./workHomeShared";
import { WorkMeta } from "./WorkLayout";
import { workStateLabel } from "./workModel";
import { WorkStatusGlyph } from "./WorkStatus";
import { WorkTaskQuestion } from "./WorkTaskQuestion";

/** Each card follows a thread, so the rest wait for a click. */
const AGENTS_SHOWN = 12;
const WALL_ENTRIES = 14;
const SIDE_ENTRIES = 6;

interface LiveTask {
  readonly project: WorkHomeProject;
  readonly taskId: ProjectWorkTaskId;
  readonly title: string;
  readonly state: string;
  readonly at: string;
  readonly who: string | undefined;
  readonly waiting: ProjectWorkAttentionItem | undefined;
}
interface Agent extends LiveTask {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
}

const isStuck = (state: string) => state === "blocked" || state === "failed";

/** Tasks someone is on, plus the stuck ones, with what needs you first. */
function liveTasks(
  projects: ReadonlyArray<WorkHomeProject>,
  entries: ReadonlyArray<WorkEntry>,
): ReadonlyArray<LiveTask> {
  const tasks = projects.flatMap((project) => {
    const waiting = new Map(
      entries
        .flatMap(({ environmentId, item }) =>
          environmentId === project.environmentId &&
          item.projectId === project.projectId &&
          item.taskId !== undefined
            ? [[item.taskId, item] as const]
            : [],
        )
        // Last one wins: a blocked task that asked something is waiting for that answer.
        .sort(([, a], [, b]) => Number(a.kind === "question") - Number(b.kind === "question")),
    );
    const known = [...project.active, ...project.recent.filter((task) => isStuck(task.state))];
    const listed = new Set(known.map((task) => task.taskId));
    return [
      ...known.map((task) => ({
        project,
        taskId: task.taskId,
        title: task.title,
        state: task.state,
        at: task.at,
        who: task.worker?.name ?? task.assignee,
        waiting: waiting.get(task.taskId),
      })),
      // A stuck task that changed too long ago for the feed still waits on someone.
      ...[...waiting.values()].flatMap((item) =>
        item.kind === "task" &&
        (item.reason === "Blocked" || item.reason === "Failed") &&
        !listed.has(item.taskId!)
          ? [
              {
                project,
                taskId: item.taskId!,
                title: item.title,
                state: item.reason.toLowerCase(),
                at: item.at,
                who: undefined,
                waiting: item,
              },
            ]
          : [],
      ),
    ];
  });
  const rank = (task: LiveTask) =>
    task.waiting?.kind === "question" ? 0 : isStuck(task.state) ? 1 : task.waiting ? 2 : 3;
  // Not by time: a card that jumps whenever its agent does something can't be followed.
  return tasks.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
}

const cardBorder = (task: LiveTask) =>
  task.waiting?.kind === "question"
    ? "border-warning"
    : isStuck(task.state)
      ? "border-destructive"
      : task.waiting
        ? "border-warning"
        : "border-border";

/** Columns that fill the wall for this many agents, so a few of them get larger cards. */
const wallColumns = (count: number) =>
  count <= 1
    ? ""
    : count === 2
      ? "@3xl/work:grid-cols-2"
      : count === 3 || count === 5 || count === 6 || count === 9
        ? "@3xl/work:grid-cols-2 @5xl/work:grid-cols-3"
        : "@3xl/work:grid-cols-2 @5xl/work:grid-cols-3 @7xl/work:grid-cols-4";

/**
 * Every agent's thread at once, side by side. Picking one puts its whole thread on the left, to
 * read and answer, with the others still running beside it.
 */
export function WorkHomeMonitor({
  projects,
  entries,
  titleOf,
  onOpen,
  onShowLive,
}: {
  readonly projects: ReadonlyArray<WorkHomeProject>;
  readonly entries: ReadonlyArray<WorkEntry>;
  readonly titleOf: (ref: ProjectRef) => string;
  readonly onOpen: (target: WorkHomeTarget) => void;
  readonly onShowLive: () => void;
}) {
  const gt = useGT();
  const [showAll, setShowAll] = useState(false);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  /** The card to put focus back on when its thread closes. */
  const [returnKey, setReturnKey] = useState<string | null>(null);
  const closeStage = () => {
    setReturnKey(pickedKey);
    setPickedKey(null);
  };
  const threads = useAtomValue(workHomeThreadsAtom(projectsKey(projects)));
  const tasks = liveTasks(projects, entries);
  const agents = tasks.flatMap((task): ReadonlyArray<Agent> => {
    const key = taskKey(task.project, task.taskId);
    const threadRef = threads.get(key);
    return threadRef === undefined ? [] : [{ ...task, key, threadRef }];
  });
  const shown = showAll ? agents : agents.slice(0, AGENTS_SHOWN);
  const picked = agents.find((agent) => agent.key === pickedKey);
  const without = tasks.length - agents.length;

  const footer =
    agents.length > AGENTS_SHOWN || without > 0 ? (
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
        {agents.length > AGENTS_SHOWN ? (
          <Button size="xs" variant="outline" onClick={() => setShowAll(!showAll)}>
            {showAll ? gt("Show fewer") : gt("Show all {count}", { count: agents.length })}
          </Button>
        ) : null}
        {without > 0 ? (
          <>
            <WorkMeta>
              {gt(
                "{count, plural, one {{count} more task has no agent running.} other {{count} more tasks have no agent running.}}",
                { count: without },
              )}
            </WorkMeta>
            <Button size="xs" variant="ghost" onClick={onShowLive}>
              <T>See them in Live</T>
            </Button>
          </>
        ) : null}
      </div>
    ) : null;

  if (picked) {
    const others = shown.filter((agent) => agent !== picked);
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 gap-3 p-3"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          if (
            event.target instanceof Element &&
            event.target.closest("input,textarea,[contenteditable=true]")
          )
            return;
          closeStage();
        }}
      >
        <Stage
          key={picked.key}
          agent={picked}
          projectTitle={titleOf(picked.project)}
          onOpen={onOpen}
          onClose={closeStage}
        />
        {others.length > 0 ? (
          <section
            aria-label={gt("Other agents")}
            className="hidden min-h-0 min-w-0 flex-[6] auto-rows-[minmax(14rem,1fr)] grid-cols-1 gap-3 overflow-y-auto @4xl/work:grid @6xl/work:grid-cols-2"
          >
            {others.map((agent) => (
              <AgentCard
                key={agent.key}
                agent={agent}
                projectTitle={titleOf(agent.project)}
                entries={SIDE_ENTRIES}
                onPick={() => setPickedKey(agent.key)}
              />
            ))}
          </section>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      {shown.length === 0 ? (
        <WorkMeta>
          <T>No agents are working right now.</T>
        </WorkMeta>
      ) : (
        <section
          aria-label={gt("Agents at work")}
          className={cn(
            "grid min-w-0 flex-1 auto-rows-[minmax(22rem,1fr)] gap-3",
            wallColumns(shown.length),
          )}
        >
          {shown.map((agent) => (
            <AgentCard
              key={agent.key}
              agent={agent}
              projectTitle={titleOf(agent.project)}
              entries={WALL_ENTRIES}
              question
              focused={agent.key === returnKey}
              onPick={() => setPickedKey(agent.key)}
            />
          ))}
        </section>
      )}
      {footer}
    </div>
  );
}

function AgentCard({
  agent,
  projectTitle,
  entries,
  question = false,
  focused = false,
  onPick,
}: {
  readonly agent: Agent;
  readonly projectTitle: string;
  readonly entries: number;
  /** Answer the agent's question on the card. */
  readonly question?: boolean;
  readonly focused?: boolean;
  readonly onPick: () => void;
}) {
  const gt = useGT();
  return (
    <article
      aria-label={agent.title}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border-2 bg-card has-[>header>button:hover]:bg-accent/40",
        cardBorder(agent),
      )}
    >
      <header className="flex h-10 min-w-0 shrink-0 items-center gap-2 border-b border-border px-3">
        <WorkStatusGlyph state={agent.state} />
        <button
          type="button"
          className="min-w-0 flex-1 truncate text-left text-sm outline-none after:absolute after:inset-0 after:z-1 after:rounded-[inherit] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
          autoFocus={focused}
          onClick={onPick}
        >
          <span className="font-semibold">{agent.who ?? gt("Unassigned")}</span>{" "}
          <span className="text-muted-foreground">{agent.title}</span>
        </button>
        <WorkMeta className="max-w-1/3 shrink-0 truncate">{projectTitle}</WorkMeta>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col px-3 pb-2">
        <WorkAgentStream threadRef={agent.threadRef} entries={entries} />
      </div>
      {question && agent.waiting?.kind === "question" ? (
        <div className="relative z-10 shrink-0 px-3 pb-2">
          <WorkTaskQuestion project={agent.project} taskId={agent.taskId} />
        </div>
      ) : null}
      <AgentStatus agent={agent} />
    </article>
  );
}

function AgentStatus({ agent }: { readonly agent: Agent }) {
  const m = useMessages();
  return (
    <footer className="flex min-w-0 shrink-0 items-baseline gap-2 px-3 pb-2 text-xs">
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          agent.waiting?.kind !== "question" && isStuck(agent.state)
            ? "text-destructive-foreground"
            : agent.waiting
              ? "text-warning-foreground"
              : "text-muted-foreground",
        )}
      >
        {agent.waiting
          ? [m(agent.waiting.reason), agent.waiting.detail].filter(Boolean).join(" · ")
          : m(workStateLabel(agent.state))}
      </span>
      <span className="shrink-0 text-muted-foreground tabular-nums">
        <WorkAge at={agent.at} />
      </span>
    </footer>
  );
}

/** One agent's own thread, with its composer. */
function Stage({
  agent,
  projectTitle,
  onOpen,
  onClose,
}: {
  readonly agent: Agent;
  readonly projectTitle: string;
  readonly onOpen: (target: WorkHomeTarget) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { threadRef } = agent;
  const openThread = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  const onPanelOpened = useEffectEvent(openThread);
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- the stage has no side panel, so opening a file or diff here goes to the thread, which shows it
  useEffect(
    () =>
      useRightPanelStore.subscribe((next, previous) => {
        const now = selectThreadRightPanelState(next.byThreadKey, threadRef);
        const before = selectThreadRightPanelState(previous.byThreadKey, threadRef);
        if (now.isOpen && (!before.isOpen || now.activeSurfaceId !== before.activeSurfaceId))
          onPanelOpened();
      }),
    [threadRef],
  );
  return (
    <section
      aria-label={agent.title}
      className={cn(
        "flex min-h-0 min-w-0 flex-[5] flex-col overflow-hidden rounded-xl border-2 bg-background",
        cardBorder(agent),
      )}
    >
      <header className="flex h-11 min-w-0 shrink-0 items-center gap-2 border-b border-border bg-card pr-2 pl-3">
        <WorkStatusGlyph state={agent.state} />
        <h2 className="min-w-0 flex-1 truncate text-sm">
          <span className="font-semibold">{agent.who ?? gt("Unassigned")}</span>{" "}
          <span className="text-muted-foreground">
            {agent.title} · {projectTitle}
          </span>
        </h2>
        <Button
          size="xs"
          variant="ghost"
          onClick={() =>
            onOpen({
              environmentId: agent.project.environmentId,
              projectId: agent.project.projectId,
              section: "tasks",
              taskId: agent.taskId,
            })
          }
        >
          <T>Open task</T>
        </Button>
        <Button size="xs" variant="ghost" onClick={openThread}>
          <T>Open thread</T>
        </Button>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                autoFocus
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Back to all agents")}
                onClick={onClose}
              />
            }
          >
            <XIcon />
          </TooltipTrigger>
          <TooltipPopup>{gt("Back to all agents")}</TooltipPopup>
        </Tooltip>
      </header>
      {agent.waiting?.kind === "question" ? (
        <div className="shrink-0 border-b border-border p-3">
          <WorkTaskQuestion project={agent.project} taskId={agent.taskId} />
        </div>
      ) : null}
      <div className="min-h-0 min-w-0 flex-1">
        <SideThreadPane
          parentRef={threadRef}
          surface={{
            id: `thread:${threadRef.threadId}`,
            kind: "thread",
            threadId: threadRef.threadId,
          }}
          parentPanel={{
            hostRef: threadRef,
            openToolDiff: (target) => {
              useDiffPanelStore.getState().selectToolCall(threadRef, target);
              useRightPanelStore.getState().open(threadRef, "diff");
            },
          }}
          onClose={onClose}
        />
      </div>
    </section>
  );
}
