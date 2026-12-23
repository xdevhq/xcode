import { asProjectWorkActivity, type ProjectWorkScope } from "@xcode/client-runtime/project-work";
import { pageWindow } from "@xcode/client-runtime/project-work-logic";
import { workActivityLabel } from "@xcode/client-runtime/project-work-team";
import type {
  ProjectWorkActivityRead,
  ProjectWorkTaskId,
  ProjectWorkTraceRow,
} from "@xcode/contracts";
import { CheckIcon, ChevronRightIcon, EllipsisIcon, MinusIcon } from "lucide-react";
import { Fragment, useState } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { saveBlob } from "../../lib/saveBlob";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkClock, WorkMeta, WorkPaneHeading } from "./WorkLayout";
import { WorkNotice, WorkPager } from "./WorkNotice";
import { ActivityTaskTitle } from "./WorkOverviewSections";
import { useWorkRead } from "./useWorkRead";
import { useWorkPage } from "./useWorkRecords";
import { workStateLabel } from "./workModel";

const TRACE_PAGE = 50;
const AUDIT_PAGE = 40;
const GAP_LIST = 6;

type Cell = "done" | "active" | "gap" | "none";
type Stage = "spec" | "approval" | "criteria" | "work" | "tests" | "review" | "done";
type Gap =
  | "failed"
  | "blocked"
  | "started-unspecified"
  | "unspecified"
  | "unapproved"
  | "unmet"
  | "unverified";

const STAGES: ReadonlyArray<Stage> = [
  "spec",
  "approval",
  "criteria",
  "work",
  "tests",
  "review",
  "done",
];
const STARTED = new Set(["in-progress", "blocked", "in-review", "completed", "failed"]);

/** Where one task stands at each step from specification to done, and its first gap. */
function traceTask(row: ProjectWorkTraceRow) {
  const started = STARTED.has(row.state) || row.attempts > 0;
  const finished = row.state === "in-review" || row.state === "completed";
  const satisfied = row.criteria.met + row.criteria.waived;
  const criteriaMet = row.criteria.total > 0 && satisfied >= row.criteria.required;
  const cells: Record<Stage, Cell> = {
    spec: row.specified ? "done" : started ? "gap" : "none",
    approval: row.approved ? "done" : !row.specified ? "none" : started ? "gap" : "active",
    criteria:
      row.criteria.total === 0
        ? "none"
        : criteriaMet
          ? "done"
          : finished
            ? "gap"
            : satisfied > 0
              ? "active"
              : "none",
    work: finished
      ? "done"
      : row.state === "in-progress"
        ? "active"
        : row.state === "failed" || row.state === "blocked"
          ? "gap"
          : "none",
    tests: row.tests > 0 ? "done" : finished && row.evidence === 0 ? "gap" : "none",
    review: row.reviews > 0 ? "done" : row.state === "in-review" ? "active" : "none",
    done: row.state === "completed" ? "done" : "none",
  };
  const gap: Gap | null =
    row.state === "failed"
      ? "failed"
      : row.state === "blocked"
        ? "blocked"
        : !row.specified
          ? started
            ? "started-unspecified"
            : "unspecified"
          : !row.approved
            ? "unapproved"
            : finished && row.criteria.required > 0 && !criteriaMet
              ? "unmet"
              : finished && row.evidence === 0
                ? "unverified"
                : null;
  return { cells, gap };
}

function useTraceCopy() {
  const gt = useGT();
  const stage: Record<Stage, string> = {
    spec: gt("Spec"),
    approval: gt("Approval"),
    criteria: gt("Criteria"),
    work: gt("Work", { $context: "Trace stage: the work done on a task" }),
    tests: gt("Proof"),
    review: gt("Review"),
    done: gt("Done"),
  };
  const gap: Record<Gap, { note: string; action: string }> = {
    failed: { note: gt("Last attempt failed"), action: gt("Resolve") },
    blocked: { note: gt("Waiting on a blocker"), action: gt("Unblock") },
    "started-unspecified": {
      note: gt("Work started without a specification"),
      action: gt("Write spec"),
    },
    unspecified: { note: gt("No specification yet"), action: gt("Write spec") },
    unapproved: { note: gt("Specification not approved"), action: gt("Review spec") },
    unmet: { note: gt("Required criteria unmet"), action: gt("Check criteria") },
    unverified: { note: gt("Done without evidence"), action: gt("Add proof") },
  };
  const cell: Record<Cell, string> = {
    done: gt("Done"),
    active: gt("In progress"),
    gap: gt("Gap"),
    none: gt("Not yet"),
  };
  return { stage, gap, cell };
}

/** Requirement-to-proof coverage per task beside the append-only audit log. */
export function WorkTrace({
  scope,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const copy = useTraceCopy();
  const [filter, setFilter] = useState<"all" | "gaps">("all");
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "trace",
    offset,
    limit: TRACE_PAGE,
    ...(filter === "gaps" ? { state: "gaps" } : {}),
  });
  const trace = view.special?.operation === "trace" ? view.special.value : null;
  const window = pageWindow(offset, trace?.rows.length ?? 0, TRACE_PAGE, trace?.hasMore ?? false);
  const missions = new Map(trace?.missions.map((m) => [m.recordId, m.title]) ?? []);
  const selected = trace?.rows.find((row) => row.taskId === selectedId) ?? trace?.rows[0];
  const gapCount = trace
    ? trace.gaps.unspecified + trace.gaps.unapproved + trace.gaps.unmet + trace.gaps.unverified
    : 0;
  const gapped = (trace?.rows ?? []).flatMap((row) => {
    const { gap } = traceTask(row);
    return gap === null ? [] : [{ row, gap }];
  });

  return (
    <div className="flex min-w-0 flex-1 flex-col @5xl/work:min-h-0 @5xl/work:flex-row">
      <div className="flex min-w-0 flex-1 flex-col gap-7 px-6 py-5 @5xl/work:overflow-y-auto">
        {view.status !== "ready" ? <WorkNotice view={view} subject="the trace" /> : null}
        {selected ? (
          <TraceChain
            row={selected}
            mission={selected.missionId ? (missions.get(selected.missionId) ?? null) : null}
            onOpenTask={onOpenTask}
          />
        ) : null}
        <section className="flex min-w-0 flex-col gap-2">
          <WorkPaneHeading
            title={
              <T>
                Requirements{" "}
                <span className="font-normal text-muted-foreground">
                  <Var>{trace?.gaps.tasks ?? 0}</Var>
                </span>
              </T>
            }
            detail={gt("· every task traced from its specification to the proof that it works")}
            actions={
              <ToggleGroup
                aria-label={gt("Trace filter")}
                value={[filter]}
                onValueChange={(next) => {
                  if (next[0] === "all" || next[0] === "gaps") {
                    setFilter(next[0]);
                    setOffset(0);
                  }
                }}
              >
                <Toggle value="all">
                  <T>All</T>
                </Toggle>
                <Toggle value="gaps">
                  <T>
                    Gaps only{" "}
                    <span className="tabular-nums text-warning-foreground">
                      <Var>{gapCount}</Var>
                    </span>
                  </T>
                </Toggle>
              </ToggleGroup>
            }
          />
          {trace === null ? null : trace.rows.length === 0 ? (
            <WorkMeta className="py-2">
              {filter === "gaps" ? gt("No gaps. Every task is traced.") : gt("No tasks yet.")}
            </WorkMeta>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      <span className="text-muted-foreground">
                        <T>Task</T>
                      </span>
                    </TableHead>
                    {STAGES.map((stage) => (
                      <TableHead key={stage}>
                        <span className="block text-center text-muted-foreground">
                          {copy.stage[stage]}
                        </span>
                      </TableHead>
                    ))}
                    <TableHead>
                      <span className="text-muted-foreground">
                        <T>Note</T>
                      </span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {trace.rows.map((row) => (
                    <TraceRow
                      key={row.taskId}
                      row={row}
                      mission={row.missionId ? (missions.get(row.missionId) ?? null) : null}
                      selected={row.taskId === selected?.taskId}
                      onSelect={() => setSelectedId(row.taskId)}
                    />
                  ))}
                </TableBody>
              </Table>
              <TraceLegend />
            </>
          )}
          <WorkPager
            pager={{
              window,
              next: () => window.nextOffset !== null && setOffset(window.nextOffset),
              previous: () => window.previousOffset !== null && setOffset(window.previousOffset),
            }}
            noun="Tasks"
          />
        </section>
        {gapped.length > 0 ? (
          <section className="flex min-w-0 flex-col gap-2">
            <WorkPaneHeading
              title={gt("Close the gaps")}
              detail={gt("each gap opens in its task, so nothing slips through quietly")}
            />
            <ul className="flex min-w-0 flex-col divide-y divide-border/60 border-y border-border/60">
              {gapped.slice(0, GAP_LIST).map(({ row, gap }) => (
                <li key={row.taskId} className="flex min-w-0 items-center gap-4 py-2.5">
                  <span className="w-48 shrink-0 truncate text-xs text-muted-foreground">
                    {row.title}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm">{copy.gap[gap].note}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => onOpenTask(row.taskId as ProjectWorkTaskId)}
                  >
                    {copy.gap[gap].action}
                  </Button>
                </li>
              ))}
            </ul>
            {gapped.length > GAP_LIST ? (
              <WorkMeta>
                {gt(
                  "{count, plural, one {{count} more gap on this page.} other {{count} more gaps on this page.}}",
                  { count: gapped.length - GAP_LIST },
                )}
              </WorkMeta>
            ) : null}
          </section>
        ) : null}
      </div>
      <WorkAuditLog
        scope={scope}
        selectedTaskId={selected ? (selected.taskId as ProjectWorkTaskId) : null}
        onOpenTask={onOpenTask}
      />
    </div>
  );
}

function TraceMark({ cell, label }: { readonly cell: Cell; readonly label?: string }) {
  const a11y = label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label };
  if (cell === "none")
    return (
      <span {...a11y} className="inline-flex size-5 shrink-0 items-center justify-center">
        <MinusIcon aria-hidden="true" className="size-3 text-muted-foreground/50" />
      </span>
    );
  return (
    <span
      {...a11y}
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center rounded-sm",
        cell === "done" && "bg-success/16 text-success-foreground",
        cell === "active" && "bg-info/16 text-info-foreground",
        cell === "gap" && "bg-destructive/16 text-destructive-foreground",
      )}
    >
      {cell === "done" ? (
        <CheckIcon aria-hidden="true" className="size-3.5" />
      ) : cell === "active" ? (
        <EllipsisIcon aria-hidden="true" className="size-3.5" />
      ) : (
        <span aria-hidden="true" className="text-xs font-semibold">
          !
        </span>
      )}
    </span>
  );
}

function TraceLegend() {
  const copy = useTraceCopy();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
      {(["done", "active", "gap", "none"] as const).map((cell) => (
        <span key={cell} className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <TraceMark cell={cell} />
          {copy.cell[cell]}
        </span>
      ))}
    </div>
  );
}

function TraceRow({
  row,
  mission,
  selected,
  onSelect,
}: {
  readonly row: ProjectWorkTraceRow;
  readonly mission: string | null;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const copy = useTraceCopy();
  const { cells, gap } = traceTask(row);
  return (
    <TableRow data-state={selected ? "selected" : undefined}>
      <TableCell>
        <button
          type="button"
          aria-pressed={selected}
          className="flex min-w-0 max-w-80 flex-col rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={onSelect}
        >
          <span className="truncate text-sm text-foreground">{row.title}</span>
          {mission ? (
            <span className="truncate text-xs text-muted-foreground">{mission}</span>
          ) : null}
        </button>
      </TableCell>
      {STAGES.map((stage) => (
        <TableCell key={stage}>
          <span className="flex justify-center">
            <TraceMark
              cell={cells[stage]}
              label={`${copy.stage[stage]}: ${copy.cell[cells[stage]]}`}
            />
          </span>
        </TableCell>
      ))}
      <TableCell>
        <span className="block max-w-56 truncate text-muted-foreground">
          {gap === null ? null : copy.gap[gap].note}
        </span>
      </TableCell>
    </TableRow>
  );
}

/** The selected task as a chain of cards, specification to done. */
function TraceChain({
  row,
  mission,
  onOpenTask,
}: {
  readonly row: ProjectWorkTraceRow;
  readonly mission: string | null;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = useTraceCopy();
  const { cells } = traceTask(row);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "trace",
      unavailableMessage: msg("Clipboard API is unavailable while copying the trace."),
      failureMessage: msg("Failed to copy the trace to the clipboard."),
    },
  });
  const satisfied = row.criteria.met + row.criteria.waived;
  const otherEvidence = row.evidence - row.tests - row.reviews;
  const values: Record<Stage, { value: string; detail: string | null }> = {
    spec: { value: row.specified ? gt("Written") : gt("Missing"), detail: null },
    approval: {
      value: row.approved ? gt("Approved") : row.specified ? gt("Waiting") : gt("Missing"),
      detail: null,
    },
    criteria: {
      value:
        row.criteria.total === 0
          ? gt("None")
          : gt("{met} of {required} met", { met: satisfied, required: row.criteria.required }),
      detail:
        row.criteria.total > row.criteria.required
          ? gt("{count} optional", { count: row.criteria.total - row.criteria.required })
          : null,
    },
    work: {
      value: gt("{count, plural, one {{count} attempt} other {{count} attempts}}", {
        count: row.attempts,
      }),
      detail: row.failedAttempts > 0 ? gt("{count} failed", { count: row.failedAttempts }) : null,
    },
    tests: {
      value: gt("{count, plural, one {{count} test} other {{count} tests}}", { count: row.tests }),
      detail: otherEvidence > 0 ? gt("{count} other evidence", { count: otherEvidence }) : null,
    },
    review: {
      value: gt("{count, plural, one {{count} review} other {{count} reviews}}", {
        count: row.reviews,
      }),
      detail: null,
    },
    done: { value: m(workStateLabel(row.state)), detail: null },
  };
  const evidence = [
    mission ? `${row.title} (${mission})` : row.title,
    ...STAGES.map((stage) => {
      const { value, detail } = values[stage];
      return `- ${copy.stage[stage]}: ${detail ? `${value}, ${detail}` : value}`;
    }),
  ].join("\n");
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <WorkPaneHeading
        title={
          <button
            type="button"
            className="rounded-sm text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => onOpenTask(row.taskId as ProjectWorkTaskId)}
          >
            {row.title}
          </button>
        }
        detail={
          mission
            ? gt("{mission} · from specification to done", { mission })
            : gt("from specification to done")
        }
        actions={
          <Button size="xs" variant="outline" onClick={() => copyToClipboard(evidence, undefined)}>
            {isCopied ? <T>Copied</T> : <T>Copy as evidence</T>}
          </Button>
        }
      />
      <ol className="flex min-w-0 items-stretch gap-1 overflow-x-auto pb-1">
        {STAGES.map((stage, index) => (
          <Fragment key={stage}>
            {index > 0 ? (
              <li aria-hidden="true" className="flex shrink-0 items-center">
                <ChevronRightIcon className="size-3 text-muted-foreground/50" />
              </li>
            ) : null}
            <li
              className={cn(
                "flex min-w-24 flex-1 flex-col gap-1 rounded-lg border bg-card px-2.5 py-2",
                cells[stage] === "gap" ? "border-destructive/40" : "border-border",
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                <TraceMark
                  cell={cells[stage]}
                  label={`${copy.stage[stage]}: ${copy.cell[cells[stage]]}`}
                />
                <span className="truncate">{copy.stage[stage]}</span>
              </span>
              <span className="text-sm font-medium tabular-nums">{values[stage].value}</span>
              {values[stage].detail ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {values[stage].detail}
                </span>
              ) : null}
            </li>
          </Fragment>
        ))}
      </ol>
    </section>
  );
}

/** "project-work.task.created" → "Task created", for events without a curated label. */
const eventName = (kind: string) => {
  const name = kind.replace(/^project-work\./u, "").replace(/[.-]/gu, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
};

/** Every recorded Work event, newest first, for the project or the selected task. */
function WorkAuditLog({
  scope,
  selectedTaskId,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly selectedTaskId: ProjectWorkTaskId | null;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState<"all" | "task">("all");
  const taskId = filter === "task" ? selectedTaskId : null;
  const pager = useWorkPage(
    scope.environmentId,
    {
      projectId: scope.projectId,
      operation: "activities",
      ...(taskId === null ? {} : { taskId }),
    },
    AUDIT_PAGE,
  );
  const activities = (pager.view.page?.items ?? []).flatMap((item) => {
    const activity = asProjectWorkActivity(item.value);
    return activity === null ? [] : [activity];
  });
  return (
    <aside className="flex w-full min-w-0 shrink-0 flex-col gap-3 border-t border-border/60 px-5 py-5 @5xl/work:w-96 @5xl/work:overflow-y-auto @5xl/work:border-t-0 @5xl/work:border-l">
      <WorkPaneHeading
        title={gt("Audit log")}
        detail={gt("append-only")}
        actions={
          <Button
            size="xs"
            variant="outline"
            disabled={activities.length === 0}
            onClick={() =>
              saveBlob(
                new Blob([activities.map((activity) => JSON.stringify(activity)).join("\n")], {
                  type: "application/x-ndjson",
                }),
                "work-audit-log.jsonl",
              )
            }
          >
            <T>Export JSONL</T>
          </Button>
        }
      />
      <ToggleGroup
        aria-label={gt("Audit log filter")}
        variant="default"
        value={[taskId === null ? "all" : "task"]}
        onValueChange={(next) => {
          if (next[0] === "all" || next[0] === "task") setFilter(next[0]);
        }}
      >
        <Toggle value="all" variant="pill" size="xs">
          <T>All</T>
        </Toggle>
        <Toggle value="task" variant="pill" size="xs" disabled={selectedTaskId === null}>
          <T>Selected task</T>
        </Toggle>
      </ToggleGroup>
      {pager.view.status !== "ready" ? (
        <WorkNotice view={pager.view} subject="the audit log" />
      ) : null}
      {activities.length === 0 && pager.view.page !== null ? (
        <WorkMeta>
          <T>Nothing has happened here yet.</T>
        </WorkMeta>
      ) : null}
      <ol className="flex min-w-0 flex-col">
        {activities.map((activity) => (
          <AuditRow
            key={activity.activityId}
            scope={scope}
            activity={activity}
            onOpenTask={onOpenTask}
          />
        ))}
      </ol>
      <WorkPager pager={pager} noun="Events" />
    </aside>
  );
}

function AuditRow({
  scope,
  activity,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly activity: ProjectWorkActivityRead;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const m = useMessages();
  const actor = activity.attribution?.actor;
  const who = actor ? (actor.displayName ?? m(workStateLabel(actor.kind))) : null;
  const label = m(workActivityLabel(activity.kind) ?? eventName(activity.kind));
  const source = activity.attribution?.source.kind;
  const taskId = activity.taskId;
  return (
    <li className="flex min-w-0 gap-3 border-b border-border/60 py-2.5 last:border-0">
      <WorkClock value={activity.occurredAt} className="w-16 pt-0.5" />
      <span
        aria-hidden="true"
        className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-3xs font-semibold uppercase text-muted-foreground"
      >
        {(who ?? "?").slice(0, 1)}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-sm">
          {who ? <span className="font-medium">{who} </span> : null}
          <span className="text-muted-foreground">{label}</span>
        </p>
        {taskId ? (
          <button
            type="button"
            className="truncate rounded-sm text-left text-xs text-foreground/80 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => onOpenTask(taskId)}
          >
            <ActivityTaskTitle scope={scope} taskId={taskId} />
          </button>
        ) : null}
        <span className="truncate font-mono text-2xs text-muted-foreground">
          {source ? `${source} · r${activity.revision}` : `r${activity.revision}`}
        </span>
      </div>
    </li>
  );
}
