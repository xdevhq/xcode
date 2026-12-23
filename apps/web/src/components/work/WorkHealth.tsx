import type { ProjectWorkScope } from "@xcode/client-runtime/project-work";
import {
  ProjectWorkTaskId,
  type ProjectWorkHealthCheck,
  type ProjectWorkHealthRead,
} from "@xcode/contracts";
import { CheckIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { T, useGT, Var } from "gt-react";

import { cn, randomUUID } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkFormStatus, WorkMeta, WorkPaneHeading, WorkTime } from "./WorkLayout";
import { WorkNotice } from "./WorkNotice";
import { useWorkRead, workWriteBlockedReason } from "./useWorkRead";
import type { WorkWriter } from "./useWorkWriter";
import { newCommandId } from "./workTaskSurface";

interface CheckCopy {
  /** The dimension the check measures, short enough for a chart axis. */
  readonly dimension: string;
  readonly title: string;
  readonly detail: string;
  readonly fix: string;
}

function useCheckCopy(): (check: string) => CheckCopy {
  const gt = useGT();
  const copy: Record<string, CheckCopy> = {
    "dependency-cycle": {
      dimension: gt("Dependencies"),
      title: gt("Dependency cycles"),
      detail: gt("These tasks depend on each other in a loop, so none of them can start."),
      fix: gt("Break the dependency cycle"),
    },
    failed: {
      dimension: gt("Failures"),
      title: gt("Failed tasks"),
      detail: gt("The last attempt failed and nobody has resolved it."),
      fix: gt("Resolve failed tasks"),
    },
    "unverified-completion": {
      dimension: gt("Proof"),
      title: gt("Completed without proof"),
      detail: gt("Completed tasks with unmet required criteria or no evidence."),
      fix: gt("Add proof to completed tasks"),
    },
    blocked: {
      dimension: gt("Flow"),
      title: gt("Blocked tasks"),
      detail: gt("Open tasks waiting on a blocker."),
      fix: gt("Unblock tasks"),
    },
    "dangling-dependency": {
      dimension: gt("Links"),
      title: gt("Depends on canceled work"),
      detail: gt("A prerequisite of these tasks was canceled."),
      fix: gt("Fix dependencies on canceled tasks"),
    },
    "stale-in-progress": {
      dimension: gt("Momentum"),
      title: gt("Stalled in progress"),
      detail: gt("In progress with no change for more than 3 days."),
      fix: gt("Restart stalled tasks"),
    },
    "review-backlog": {
      dimension: gt("Review"),
      title: gt("Waiting on review"),
      detail: gt("In review for more than 2 days."),
      fix: gt("Clear the review backlog"),
    },
    unapproved: {
      dimension: gt("Approval"),
      title: gt("Unapproved specifications"),
      detail: gt("Work started on a specification revision nobody approved."),
      fix: gt("Approve specifications"),
    },
    unplanned: {
      dimension: gt("Planning"),
      title: gt("Not in a mission"),
      detail: gt("Open tasks that no mission tracks."),
      fix: gt("Plan tasks outside missions"),
    },
  };
  return (check) => copy[check] ?? { dimension: check, title: check, detail: "", fix: check };
}

const SEVERITY_TONE = { high: "error", medium: "warning", low: "secondary" } as const;
const SEVERITY_WEIGHT: Record<string, number> = { high: 3, medium: 2, low: 1 };

/** The server's score formula, so a projection matches what a re-score would return. */
const scoreOf = (checks: ReadonlyArray<ProjectWorkHealthCheck>) => {
  let weight = 0;
  let penalty = 0;
  for (const check of checks) {
    if (check.applicable === 0) continue;
    const w = SEVERITY_WEIGHT[check.severity] ?? 1;
    weight += w;
    penalty += w * Math.min(1, check.count / check.applicable);
  }
  return weight === 0 ? 100 : Math.round(100 * (1 - penalty / weight));
};

/** How much of a check's applicable work passes, 0 to 100. */
const passRate = (check: ProjectWorkHealthCheck) =>
  Math.round(100 * (1 - Math.min(1, check.count / Math.max(1, check.applicable))));

const scoreTone = (score: number) =>
  score >= 80
    ? "text-success-foreground"
    : score >= 50
      ? "text-warning-foreground"
      : "text-destructive-foreground";

/** The lowest-passing check that has something to fix. */
const weakestCheck = (health: ProjectWorkHealthRead) =>
  health.checks
    .filter((check) => check.applicable > 0 && check.count > 0)
    .toSorted((a, b) => passRate(a) - passRate(b))[0];

/** The overview rail's health line: the score and the weakest dimension. */
export function WorkHealthSummary({
  scope,
  onOpen,
}: {
  readonly scope: ProjectWorkScope;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "health",
  });
  const health = view.special?.operation === "health" ? view.special.value : null;
  const weakest = health === null ? undefined : weakestCheck(health);
  return (
    <section aria-label={gt("Health")} className="flex min-w-0 flex-col gap-2">
      <WorkPaneHeading
        title={gt("Health")}
        actions={
          <Button size="xs" variant="ghost" onClick={onOpen}>
            <T>Details</T>
          </Button>
        }
      />
      {health === null ? (
        view.status !== "ready" ? (
          <WorkNotice view={view} subject="project health" />
        ) : null
      ) : (
        <div className="flex min-w-0 items-center gap-4">
          <span className="text-4xl font-semibold tracking-tight tabular-nums">{health.score}</span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className={cn("text-sm font-medium", scoreTone(health.score))}>
              {health.score >= 80 ? gt("Solid") : health.score >= 50 ? gt("Fair") : gt("At risk")}
            </span>
            <WorkMeta className="truncate">
              {weakest
                ? gt("Weakest: {dimension} {score}", {
                    dimension: copyFor(weakest.check).dimension,
                    score: passRate(weakest),
                  })
                : gt("Every check passes.")}
            </WorkMeta>
          </div>
        </div>
      )}
    </section>
  );
}

/** Deterministic project checks, the score derived from them, and what to fix first. */
export function WorkHealth({
  scope,
  writer,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "health",
  });
  const health = view.special?.operation === "health" ? view.special.value : null;
  const notice =
    view.status !== "ready" ? <WorkNotice view={view} subject="project health" /> : null;
  if (health === null)
    return (
      <div className="px-6 py-5">
        {notice ?? (
          <WorkMeta>
            <T>This server sent health checks this client can't read.</T>
          </WorkMeta>
        )}
      </div>
    );
  const blocked = workWriteBlockedReason(view, writer.canWrite);
  const selection = { ...scope, revision: health.revision, taskRevision: 0 };

  const fixAsTask = async (check: ProjectWorkHealthCheck) => {
    const copy = copyFor(check.check);
    const taskId = ProjectWorkTaskId.make(randomUUID());
    const listed = check.tasks.map((task) => `- ${task.title} (${task.taskId})`).join("\n");
    const more =
      check.count > check.tasks.length
        ? `\n${gt("…and {count} more.", { count: check.count - check.tasks.length })}`
        : "";
    const sent = await writer.submit(`health:${check.check}`, selection, selection, {
      type: "project-work.task.create",
      commandId: newCommandId(),
      projectId: scope.projectId,
      expectedRevision: health.revision,
      taskId,
      title: copy.fix,
      summary: `${copy.detail}\n\n${gt("Affected tasks:")}\n${listed}${more}`,
      createdAt: new Date().toISOString(),
    });
    if (sent) onOpenTask(taskId);
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col @6xl/work:min-h-0 @6xl/work:flex-row">
      <HealthOverall health={health} notice={notice} />
      <HealthDimensions health={health} />
      <aside className="flex w-full min-w-0 shrink-0 flex-col gap-7 border-t border-border/60 px-5 py-5 @6xl/work:w-[26rem] @6xl/work:overflow-y-auto @6xl/work:border-t-0 @6xl/work:border-l">
        <WorthFixing
          health={health}
          blocked={blocked}
          writer={writer}
          onFix={(check) => void fixAsTask(check)}
          onOpenTask={onOpenTask}
        />
        <QuickWins health={health} onRescore={view.retry} />
      </aside>
    </div>
  );
}

function HealthOverall({
  health,
  notice,
}: {
  readonly health: ProjectWorkHealthRead;
  readonly notice: ReactNode;
}) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const applicable = health.checks.filter((check) => check.applicable > 0);
  const passing = applicable.filter((check) => check.count === 0).length;
  const weakest = weakestCheck(health);
  const label = health.score >= 80 ? gt("Solid") : health.score >= 50 ? gt("Fair") : gt("At risk");
  return (
    <section
      aria-label={gt("Overall")}
      className="flex w-full min-w-0 shrink-0 flex-col gap-5 border-b border-border/60 px-6 py-5 @6xl/work:w-80 @6xl/work:overflow-y-auto @6xl/work:border-r @6xl/work:border-b-0"
    >
      {notice}
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium">
            <T>Overall</T>
          </h2>
          <WorkMeta>
            <T>
              checked{" "}
              <Var>
                <WorkTime value={health.checkedAt} />
              </Var>
            </T>
          </WorkMeta>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-6xl font-semibold tracking-tight tabular-nums">{health.score}</span>
          <span className={cn("text-base font-medium", scoreTone(health.score))}>{label}</span>
        </div>
        <div
          role="meter"
          aria-label={gt("Health score")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={health.score}
          className="h-1 overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn(
              "h-full rounded-full",
              health.score >= 80
                ? "bg-success"
                : health.score >= 50
                  ? "bg-warning"
                  : "bg-destructive",
            )}
            style={{ width: `${health.score}%` }}
          />
        </div>
        <WorkMeta>
          {weakest
            ? gt("{passing} of {total} checks pass. Weakest: {dimension}.", {
                passing,
                total: applicable.length,
                dimension: copyFor(weakest.check).dimension,
              })
            : gt("{passing} of {total} checks pass.", { passing, total: applicable.length })}
        </WorkMeta>
      </div>
      <div className="flex min-w-0 flex-col gap-2 border-t border-border/60 pt-4">
        <h3 className="text-sm font-medium">
          <T>Checks</T>
        </h3>
        <ul className="grid grid-cols-2 gap-x-3 gap-y-1.5">
          {health.checks.map((check) => {
            const state =
              check.applicable === 0 ? "none" : check.count === 0 ? "pass" : check.severity;
            return (
              <li key={check.check} className="flex min-w-0 items-center gap-1.5 text-xs">
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-flex size-4 shrink-0 items-center justify-center rounded-sm",
                    state === "pass" && "bg-success/16 text-success-foreground",
                    state === "high" && "bg-destructive/16 text-destructive-foreground",
                    (state === "medium" || state === "low") &&
                      "bg-warning/16 text-warning-foreground",
                    state === "none" && "bg-muted text-muted-foreground",
                  )}
                >
                  {state === "pass" ? (
                    <CheckIcon className="size-3" />
                  ) : state === "none" ? null : (
                    <span className="text-3xs font-semibold">!</span>
                  )}
                </span>
                <span
                  className={cn(
                    "truncate",
                    state === "none" ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  {copyFor(check.check).dimension}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
      {health.missions.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1 border-t border-border/60 pt-4">
          <h3 className="pb-1 text-sm font-medium">
            <T>By mission</T>
          </h3>
          {health.missions.map((mission) => (
            <div
              key={mission.recordId}
              className="flex min-w-0 items-baseline justify-between gap-3 py-0.5"
            >
              <span className="min-w-0 truncate text-sm">
                {mission.title}
                <span className="text-xs text-muted-foreground">
                  {" · "}
                  {gt("{count, plural, one {{count} task} other {{count} tasks}}", {
                    count: mission.tasks,
                  })}
                </span>
              </span>
              <span className={cn("text-sm font-semibold tabular-nums", scoreTone(mission.score))}>
                {mission.score}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

const RADIUS = 110;

function HealthDimensions({ health }: { readonly health: ProjectWorkHealthRead }) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const dimensions = health.checks.filter((check) => check.applicable > 0);
  const canChart = dimensions.length >= 3;
  const [mode, setMode] = useState<"radar" | "table">("radar");
  const shown = canChart ? mode : "table";
  const ranked = dimensions.toSorted((a, b) => passRate(a) - passRate(b));
  const weakest = ranked[0] !== undefined && ranked[0].count > 0 ? ranked[0] : undefined;
  const strongest = ranked.at(-1);
  return (
    <section
      aria-label={gt("Dimensions")}
      className="flex min-w-0 flex-1 flex-col gap-3 px-6 py-5 @6xl/work:overflow-y-auto"
    >
      <div className="flex min-h-7 items-center justify-between gap-3">
        <h2 className="min-w-0 text-sm font-medium">
          {gt("{count, plural, one {{count} dimension} other {{count} dimensions}}", {
            count: dimensions.length,
          })}
          <span className="font-normal text-muted-foreground">
            {" "}
            <T>· the share of applicable tasks each check passes</T>
          </span>
        </h2>
        {canChart ? (
          <ToggleGroup
            aria-label={gt("Dimensions view")}
            value={[shown]}
            onValueChange={(next) => {
              if (next[0] === "radar" || next[0] === "table") setMode(next[0]);
            }}
          >
            <Toggle value="radar">
              <T>Radar</T>
            </Toggle>
            <Toggle value="table">
              <T>Table</T>
            </Toggle>
          </ToggleGroup>
        ) : null}
      </div>
      {dimensions.length === 0 ? (
        <WorkMeta>
          <T>No check applies yet. Checks start once tasks have dependencies, attempts or proof.</T>
        </WorkMeta>
      ) : shown === "radar" ? (
        <HealthRadar dimensions={dimensions} weakest={weakest?.check ?? null} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <T>Dimension</T>
              </TableHead>
              <TableHead>
                <T>Check</T>
              </TableHead>
              <TableHead>
                <T>Affected</T>
              </TableHead>
              <TableHead>
                <T>Score</T>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {dimensions.map((check) => (
              <TableRow key={check.check}>
                <TableCell>{copyFor(check.check).dimension}</TableCell>
                <TableCell>
                  <span className="text-muted-foreground">{copyFor(check.check).title}</span>
                </TableCell>
                <TableCell>
                  <span className="tabular-nums">
                    {gt("{count} of {total}", { count: check.count, total: check.applicable })}
                  </span>
                </TableCell>
                <TableCell>
                  <span className={cn("font-semibold tabular-nums", scoreTone(passRate(check)))}>
                    {passRate(check)}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {dimensions.length > 0 ? (
        <div className="mt-auto grid gap-4 pt-2 @2xl/work:grid-cols-2">
          {strongest && strongest.count === 0 ? (
            <div>
              <p className="text-sm font-medium text-success-foreground">
                {gt("Doing well · {dimension}", { dimension: copyFor(strongest.check).dimension })}
              </p>
              <WorkMeta>
                {gt(
                  "{count, plural, one {The {count} task it covers passes.} other {All {count} tasks it covers pass.}}",
                  { count: strongest.applicable },
                )}
              </WorkMeta>
            </div>
          ) : null}
          {weakest ? (
            <div>
              <p className="text-sm font-medium text-warning-foreground">
                {gt("Weakest · {dimension} {score}", {
                  dimension: copyFor(weakest.check).dimension,
                  score: passRate(weakest),
                })}
              </p>
              <WorkMeta>{copyFor(weakest.check).detail}</WorkMeta>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function HealthRadar({
  dimensions,
  weakest,
}: {
  readonly dimensions: ReadonlyArray<ProjectWorkHealthCheck>;
  readonly weakest: string | null;
}) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const angle = (index: number) => (index / dimensions.length) * Math.PI * 2 - Math.PI / 2;
  const point = (index: number, value: number) => ({
    x: Math.cos(angle(index)) * RADIUS * (value / 100),
    y: Math.sin(angle(index)) * RADIUS * (value / 100),
  });
  const ring = (value: number) =>
    dimensions.map((_, index) => {
      const p = point(index, value);
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    });
  const shape = dimensions
    .map((check, index) => {
      const p = point(index, passRate(check));
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      role="img"
      aria-label={gt("Health by dimension: {summary}", {
        summary: dimensions
          .map((check) => `${copyFor(check.check).dimension} ${passRate(check)}`)
          .join(", "),
      })}
      viewBox="-200 -160 400 320"
      className="mx-auto my-auto aspect-[5/4] w-full max-w-2xl"
    >
      {[25, 50, 75, 100].map((value) => (
        <polygon
          key={value}
          points={ring(value).join(" ")}
          fill="none"
          className="stroke-border"
          strokeWidth={1}
        />
      ))}
      {dimensions.map((check, index) => {
        const end = point(index, 100);
        return (
          <line
            key={check.check}
            x1={0}
            y1={0}
            x2={end.x}
            y2={end.y}
            className="stroke-border"
            strokeWidth={1}
          />
        );
      })}
      <polygon
        points={shape}
        className="fill-primary/16 stroke-primary"
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
      {dimensions.map((check, index) => {
        const value = passRate(check);
        const p = point(index, value);
        const label = point(index, 100 + 22);
        const anchor = Math.abs(label.x) < 8 ? "middle" : label.x > 0 ? "start" : "end";
        const isWeakest = check.check === weakest;
        return (
          <g key={check.check}>
            <circle
              cx={p.x}
              cy={p.y}
              r={isWeakest ? 4.5 : 3}
              className={isWeakest ? "fill-destructive" : "fill-primary"}
            />
            <text
              x={label.x}
              y={label.y - 2}
              textAnchor={anchor}
              className="fill-foreground text-2xs"
            >
              {copyFor(check.check).dimension}
            </text>
            <text
              x={label.x}
              y={label.y + 11}
              textAnchor={anchor}
              className={cn(
                "text-2xs font-semibold",
                value >= 80
                  ? "fill-success-foreground"
                  : value >= 50
                    ? "fill-warning-foreground"
                    : "fill-destructive-foreground",
              )}
            >
              {value}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function WorthFixing({
  health,
  blocked,
  writer,
  onFix,
  onOpenTask,
}: {
  readonly health: ProjectWorkHealthRead;
  readonly blocked: string | null;
  readonly writer: WorkWriter;
  readonly onFix: (check: ProjectWorkHealthCheck) => void;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const failing = health.checks.filter((check) => check.count > 0);
  const applicable = health.checks.filter((check) => check.applicable > 0).length;
  const severityLabel = (severity: string) =>
    severity === "high"
      ? gt("High")
      : severity === "medium"
        ? gt("Medium")
        : severity === "low"
          ? gt("Low")
          : severity;
  return (
    <section aria-label={gt("Worth fixing")} className="flex min-w-0 flex-col gap-1">
      <h2 className="pb-1 text-sm font-medium">
        <T>
          Worth fixing{" "}
          <span className="font-normal text-muted-foreground">
            <Var>{failing.length}</Var> of <Var>{applicable}</Var>
          </span>
        </T>
      </h2>
      {failing.length === 0 ? (
        <WorkMeta>
          <T>Nothing to fix. Every applicable check passes.</T>
        </WorkMeta>
      ) : null}
      {failing.map((check) => {
        const copy = copyFor(check.check);
        const key = `health:${check.check}`;
        const failure = writer.failureFor(key);
        return (
          <div
            key={check.check}
            className="flex min-w-0 flex-col gap-1.5 border-b border-border/60 py-3 last:border-0"
          >
            <div className="flex items-center gap-2">
              <Badge
                size="sm"
                variant={SEVERITY_TONE[check.severity as keyof typeof SEVERITY_TONE] ?? "secondary"}
              >
                {severityLabel(check.severity)}
              </Badge>
              <span className="text-xs text-muted-foreground">{copy.dimension}</span>
              <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                {gt("{count} of {total} tasks", { count: check.count, total: check.applicable })}
              </span>
            </div>
            <div className="flex min-w-0 items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="text-sm">{copy.title}</p>
                <WorkMeta>{copy.detail}</WorkMeta>
                <div className="flex min-w-0 flex-col">
                  {check.tasks.slice(0, 3).map((task) => (
                    <button
                      key={task.taskId}
                      type="button"
                      className="truncate rounded-sm text-left text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      onClick={() => onOpenTask(task.taskId as ProjectWorkTaskId)}
                    >
                      {task.title}
                    </button>
                  ))}
                  {check.count > 3 ? (
                    <span className="text-xs text-muted-foreground">
                      {gt("and {count} more", { count: check.count - 3 })}
                    </span>
                  ) : null}
                </div>
              </div>
              <Button
                size="xs"
                variant="outline"
                className="shrink-0"
                disabled={blocked !== null || writer.pendingKey === key}
                title={blocked ?? undefined}
                onClick={() => onFix(check)}
              >
                <T>Fix as task</T>
              </Button>
            </div>
            {failure ? <WorkFormStatus message={failure} /> : null}
          </div>
        );
      })}
    </section>
  );
}

function QuickWins({
  health,
  onRescore,
}: {
  readonly health: ProjectWorkHealthRead;
  readonly onRescore: () => void;
}) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const failing = health.checks.filter((check) => check.count > 0);
  const wins = failing
    .map((check) => ({
      check,
      gain:
        scoreOf(health.checks.map((c) => (c === check ? { ...c, count: 0 } : c))) - health.score,
    }))
    .filter((win) => win.gain > 0)
    .toSorted((a, b) => b.gain / b.check.count - a.gain / a.check.count)
    .slice(0, 3);
  const projected = scoreOf(health.checks.map((check) => ({ ...check, count: 0 })));
  return (
    <section aria-label={gt("Quick wins")} className="flex min-w-0 flex-col gap-1">
      {wins.length > 0 ? (
        <>
          <div className="flex items-baseline justify-between gap-2 pb-1">
            <h2 className="text-sm font-medium">
              <T>Quick wins</T>
            </h2>
            <WorkMeta>{gt("projected {score} if all land", { score: projected })}</WorkMeta>
          </div>
          {wins.map(({ check, gain }) => (
            <div
              key={check.check}
              className="flex min-w-0 items-baseline justify-between gap-3 py-1"
            >
              <span className="min-w-0 text-sm">{copyFor(check.check).fix}</span>
              <span className="shrink-0 text-xs text-success-foreground tabular-nums">+{gain}</span>
            </div>
          ))}
        </>
      ) : null}
      <div className="flex gap-2 pt-2">
        <Button size="xs" variant="outline" onClick={onRescore}>
          <T>Re-score</T>
        </Button>
      </div>
    </section>
  );
}
