import type { ProjectWorkScope } from "@xcode/client-runtime/project-work";
import { missionStage } from "@xcode/client-runtime/project-work-team";
import type { ProjectWorkRoadmapMission } from "@xcode/contracts";
import { useState } from "react";
import { T, useGT, useLocale } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import { Toggle as GroupToggle, ToggleGroup } from "../ui/toggle-group";
import { WorkEmpty, WorkMeta, WorkPaneHeading, WorkSection } from "./WorkLayout";
import { WorkNotice } from "./WorkNotice";
import { useWorkRead } from "./useWorkRead";

const DAY = 86_400_000;
const LABEL_W = 240;
const LANE_H = 32;
const ROW_H = 56;
const HEAD_H = 40;
/** Bars sit at top-3.5 with h-7 inside each mission row. */
const BAR_BOTTOM = 42;
const PX_PER_DAY = { weeks: 16, months: 4, quarters: 1.5 } as const;
const FORECAST_LIMIT = 180 * DAY;

type Scale = keyof typeof PX_PER_DAY;
type Lane = "now" | "next" | "done" | "paused";
const laneOf = (status: string): Lane =>
  status === "active"
    ? "now"
    : status === "completed"
      ? "done"
      : status === "paused"
        ? "paused"
        : "next";

const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const startOfWeek = (ms: number) => {
  const d = new Date(startOfDay(ms));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
};
const startOfMonth = (ms: number) => {
  const d = new Date(startOfDay(ms));
  d.setDate(1);
  return d.getTime();
};
const startOfQuarter = (ms: number) => {
  const d = new Date(startOfMonth(ms));
  d.setMonth(d.getMonth() - (d.getMonth() % 3));
  return d.getTime();
};
const SCALE_START = { weeks: startOfWeek, months: startOfMonth, quarters: startOfQuarter };
const nextTick = (ms: number, scale: Scale) => {
  const d = new Date(ms);
  if (scale === "weeks") d.setDate(d.getDate() + 7);
  else d.setMonth(d.getMonth() + (scale === "months" ? 1 : 3));
  return d.getTime();
};
const parse = (value: string | undefined) => (value === undefined ? null : Date.parse(value));

/** When the remaining tasks land if the mission keeps the pace it has had since its first attempt. */
const forecastEnd = (mission: ProjectWorkRoadmapMission, now: number) => {
  const started = parse(mission.startedAt);
  if (mission.status !== "active" || started === null) return null;
  const stage = missionStage(mission.progress);
  const remaining = stage.counted - stage.done;
  // A blocked or failed task stalls the pace, so a forecast would only mislead.
  if (remaining <= 0 || stage.done === 0 || stage.blocked > 0) return null;
  const elapsed = Math.max(DAY, now - started);
  return now + Math.min(FORECAST_LIMIT, (remaining * elapsed) / stage.done);
};

interface Bar {
  readonly from: number;
  readonly to: number;
  readonly kind: "plan" | "planned" | "build" | "done" | "forecast";
  readonly label: string;
}

/** Plan runs from the first task to the first attempt; build from there to done, or to now. */
function missionBars(
  mission: ProjectWorkRoadmapMission,
  now: number,
  forecast: boolean,
  stageLabel: string,
  planLabel: string,
  forecastLabel: string,
): ReadonlyArray<Bar> {
  const planned = parse(mission.plannedAt);
  if (planned === null) return [];
  const started = parse(mission.startedAt);
  const finished = parse(mission.finishedAt);
  const bars: Array<Bar> = [];
  if (started === null) {
    bars.push({
      from: planned,
      to: finished ?? now,
      kind: mission.status === "draft" ? "planned" : "plan",
      label: planLabel,
    });
  } else {
    if (started > planned)
      bars.push({ from: planned, to: started, kind: "plan", label: planLabel });
    bars.push({
      from: started,
      to: finished ?? now,
      kind: finished === null ? "build" : "done",
      label: stageLabel,
    });
  }
  const end = forecast ? forecastEnd(mission, now) : null;
  if (end !== null) bars.push({ from: now, to: end, kind: "forecast", label: forecastLabel });
  return bars;
}

/** The overview rail's next landing: the active mission forecast to finish first. */
export function WorkRoadmapNext({
  scope,
  onOpen,
}: {
  readonly scope: ProjectWorkScope;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const now = Date.parse(`${useNowMinute()}Z`);
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "roadmap",
  });
  const roadmap = view.special?.operation === "roadmap" ? view.special.value : null;
  const active = (roadmap?.missions ?? [])
    .filter((mission) => mission.status === "active")
    .map((mission) => ({
      mission,
      stage: missionStage(mission.progress),
      end: forecastEnd(mission, now),
    }))
    .toSorted((a, b) => (a.end ?? Infinity) - (b.end ?? Infinity));
  const next = active[0];
  const shortDate = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
  return (
    <section aria-label={gt("Up next")} className="flex min-w-0 flex-col gap-2">
      <WorkPaneHeading
        title={gt("Up next")}
        actions={
          <Button size="xs" variant="ghost" onClick={onOpen}>
            <T>Roadmap</T>
          </Button>
        }
      />
      {roadmap === null ? (
        view.status !== "ready" ? (
          <WorkNotice view={view} subject="the roadmap" />
        ) : null
      ) : next === undefined ? (
        <WorkMeta>
          <T>No mission is in progress.</T>
        </WorkMeta>
      ) : (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate">{next.mission.title}</span>
            <span
              className={cn(
                "shrink-0 text-xs",
                next.stage.blocked > 0 ? "text-destructive-foreground" : "text-muted-foreground",
              )}
            >
              {next.stage.blocked > 0
                ? gt("{count, plural, one {{count} task blocked} other {{count} tasks blocked}}", {
                    count: next.stage.blocked,
                  })
                : next.end !== null
                  ? gt("Lands around {date}", { date: shortDate.format(next.end) })
                  : gt("No forecast yet")}
            </span>
          </div>
          <div className="flex min-w-0 items-baseline justify-between gap-3 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {active.length > 1
                ? gt(
                    "{count, plural, one {{count} more in progress} other {{count} more in progress}}",
                    {
                      count: active.length - 1,
                    },
                  )
                : null}
            </span>
            <span className="shrink-0 tabular-nums">
              {gt("{done} of {total} tasks", {
                done: next.stage.done,
                total: next.stage.counted,
              })}
            </span>
          </div>
        </div>
      )}
    </section>
  );
}

/** Missions on a timeline: Now, Next and Done lanes, with forecasts and cross-mission dependencies. */
export function WorkRoadmap({
  scope,
  onOpenTasks,
}: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTasks: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [scale, setScale] = useState<Scale>("weeks");
  const [forecast, setForecast] = useState(true);
  const [dependencies, setDependencies] = useState(true);
  const nowIso = `${useNowMinute()}Z`;
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "roadmap",
  });
  const roadmap = view.special?.operation === "roadmap" ? view.special.value : null;
  const notice =
    view.status !== "ready" ? (
      <div className="px-6 pt-3">
        <WorkNotice view={view} subject="the roadmap" />
      </div>
    ) : null;
  if (roadmap === null)
    return (
      <div className="py-5">
        {notice ?? (
          <WorkMeta className="px-6">
            <T>This server sent a roadmap this client can't read.</T>
          </WorkMeta>
        )}
      </div>
    );
  const unplanned = roadmap.unplanned;
  const openUnplanned = unplanned.total - unplanned.completed - unplanned.canceled;
  const unplannedNote =
    openUnplanned > 0 ? (
      <div className="flex min-w-0 items-center justify-between gap-3 px-6">
        <WorkMeta>
          {gt(
            "{count, plural, one {{count} open task isn't part of any mission.} other {{count} open tasks aren't part of any mission.}}",
            { count: openUnplanned },
          )}
        </WorkMeta>
        <Button size="xs" variant="outline" onClick={onOpenTasks}>
          <T>View tasks</T>
        </Button>
      </div>
    ) : null;
  if (roadmap.missions.length === 0)
    return (
      <div className="flex min-w-0 flex-col gap-4 py-5">
        {notice}
        <WorkSection title={gt("Roadmap")} className="px-6">
          <WorkEmpty
            title={gt("No missions yet")}
            detail={gt(
              "A mission groups tasks toward one outcome. Missions appear here when your team plans work.",
            )}
          />
        </WorkSection>
        {unplannedNote}
      </div>
    );

  const now = Date.parse(nowIso);
  const pxPerDay = PX_PER_DAY[scale];
  const lanes: ReadonlyArray<{ id: Exclude<Lane, "paused">; title: string }> = [
    { id: "now", title: gt("Now") },
    { id: "next", title: gt("Next") },
    { id: "done", title: gt("Done") },
  ];
  const paused = roadmap.missions.filter((m) => laneOf(m.status) === "paused");
  const stageLabels: Record<string, string> = {
    scope: gt("Scope"),
    plan: gt("Plan"),
    build: gt("Build"),
    review: gt("Review"),
    done: gt("Done"),
  };
  const rows = lanes.flatMap((lane) => {
    const missions = roadmap.missions.filter((m) => laneOf(m.status) === lane.id);
    return missions.length === 0
      ? []
      : [
          { kind: "lane" as const, id: lane.id, title: lane.title },
          ...missions.map((mission) => {
            const stage = missionStage(mission.progress);
            return {
              kind: "mission" as const,
              id: mission.recordId,
              mission,
              stage,
              bars: missionBars(
                mission,
                now,
                forecast,
                stage.current === null ? gt("Build") : (stageLabels[stage.current] ?? gt("Build")),
                gt("Plan"),
                gt("Forecast"),
              ),
            };
          }),
        ];
  });
  const times = rows.flatMap((row) =>
    row.kind === "mission" ? row.bars.flatMap((bar) => [bar.from, bar.to]) : [],
  );
  const rangeStart = SCALE_START[scale](Math.min(now - 14 * DAY, ...times));
  const ticks: Array<number> = [];
  for (
    let tick = rangeStart;
    tick <= Math.max(now + 28 * DAY, ...times) || ticks.length < 2;
    tick = nextTick(tick, scale)
  )
    ticks.push(tick);
  const rangeEnd = nextTick(ticks.at(-1)!, scale);
  const width = ((rangeEnd - rangeStart) / DAY) * pxPerDay;
  const x = (ms: number) => ((ms - rangeStart) / DAY) * pxPerDay;
  const tickFormat = new Intl.DateTimeFormat(
    locale,
    scale === "weeks" ? { month: "short", day: "numeric" } : { month: "short", year: "numeric" },
  );
  const shortDate = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });

  const top = new Map<string, number>();
  let y = 0;
  for (const row of rows) {
    if (row.kind === "mission") top.set(row.id, y);
    y += row.kind === "lane" ? LANE_H : ROW_H;
  }
  const bodyHeight = y;
  const span = new Map(
    rows.flatMap((row) =>
      row.kind === "mission" && row.bars.length > 0
        ? [
            [
              row.id,
              {
                from: Math.min(...row.bars.map((bar) => bar.from)),
                to: Math.max(...row.bars.map((bar) => bar.to)),
              },
            ] as const,
          ]
        : [],
    ),
  );
  const links = dependencies
    ? rows.flatMap((row) =>
        row.kind !== "mission"
          ? []
          : row.mission.dependsOn.flatMap((prerequisite) => {
              const from = span.get(prerequisite);
              const to = span.get(row.id);
              const fromY = top.get(prerequisite);
              const toY = top.get(row.id);
              return from && to && fromY !== undefined && toY !== undefined
                ? [{ id: `${prerequisite}>${row.id}`, from, to, fromY, toY }]
                : [];
            }),
      )
    : [];

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {notice}
      <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border/60 px-6 py-2.5">
        <ToggleGroup
          aria-label={gt("Timeline scale")}
          value={[scale]}
          onValueChange={(next) => {
            if (next[0] === "weeks" || next[0] === "months" || next[0] === "quarters")
              setScale(next[0]);
          }}
        >
          <GroupToggle value="weeks">
            <T>Weeks</T>
          </GroupToggle>
          <GroupToggle value="months">
            <T>Months</T>
          </GroupToggle>
          <GroupToggle value="quarters">
            <T>Quarters</T>
          </GroupToggle>
        </ToggleGroup>
        <Toggle variant="pill" size="xs" pressed={forecast} onPressedChange={setForecast}>
          <span className="text-xs">
            <T>Forecast</T>
          </span>
        </Toggle>
        <Toggle variant="pill" size="xs" pressed={dependencies} onPressedChange={setDependencies}>
          <span className="text-xs">
            <T>Dependencies</T>
          </span>
        </Toggle>
        <WorkMeta className="ml-auto">
          <T>
            Dashed = forecast or not started, solid = happening, tinted = done. Forecasts follow
            each mission's pace since its first attempt.
          </T>
        </WorkMeta>
      </div>
      <div className="min-h-80 min-w-0 flex-1 overflow-auto">
        <div className="relative flex min-h-full flex-col" style={{ width: LABEL_W + width }}>
          <div className="flex" style={{ height: HEAD_H }}>
            <div className="sticky left-0 z-20 shrink-0 bg-background" style={{ width: LABEL_W }} />
            <div className="relative" style={{ width }}>
              {ticks.map((tick) => (
                <span
                  key={tick}
                  className="absolute top-3 pl-1.5 text-xs whitespace-nowrap text-muted-foreground"
                  style={{ left: x(tick) }}
                >
                  {tickFormat.format(tick)}
                </span>
              ))}
            </div>
          </div>
          <div className="relative flex flex-1 pb-6" style={{ minHeight: bodyHeight }}>
            <div className="sticky left-0 z-20 shrink-0 bg-background" style={{ width: LABEL_W }}>
              {rows.map((row) =>
                row.kind === "lane" ? (
                  <div
                    key={row.id}
                    className="flex items-end px-6 pb-1.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase"
                    style={{ height: LANE_H }}
                  >
                    {row.title}
                  </div>
                ) : (
                  <div
                    key={row.id}
                    className="flex min-w-0 flex-col justify-center px-6"
                    style={{ height: ROW_H }}
                  >
                    <span className="truncate text-sm font-medium">{row.mission.title}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {row.stage.counted === 0
                        ? gt("No tasks yet")
                        : gt("{stage} · {done} of {total} tasks", {
                            stage:
                              row.stage.current === null
                                ? ""
                                : (stageLabels[row.stage.current] ?? ""),
                            done: row.stage.done,
                            total: row.stage.counted,
                          })}
                    </span>
                  </div>
                ),
              )}
            </div>
            <div className="relative" style={{ width }}>
              {ticks.map((tick) => (
                <span
                  key={tick}
                  aria-hidden="true"
                  className="absolute inset-y-0 w-px bg-border/60"
                  style={{ left: x(tick) }}
                />
              ))}
              {rows.map((row) =>
                row.kind === "mission" ? (
                  <MissionTrack
                    key={row.id}
                    top={top.get(row.id) ?? 0}
                    bars={row.bars}
                    x={x}
                    note={
                      row.stage.blocked > 0
                        ? {
                            tone: "risk",
                            text: gt(
                              "{count, plural, one {{count} task blocked or failed} other {{count} tasks blocked or failed}}",
                              { count: row.stage.blocked },
                            ),
                          }
                        : row.mission.finishedAt
                          ? {
                              tone: "quiet",
                              text: gt("Done {date}", {
                                date: shortDate.format(Date.parse(row.mission.finishedAt)),
                              }),
                            }
                          : (() => {
                              const end = row.bars.find((bar) => bar.kind === "forecast");
                              return end
                                ? {
                                    tone: "quiet" as const,
                                    text: gt("Lands around {date}", {
                                      date: shortDate.format(end.to),
                                    }),
                                  }
                                : row.bars.length === 0
                                  ? { tone: "quiet" as const, text: gt("Add tasks to plan it") }
                                  : null;
                            })()
                    }
                    emptyAt={x(now)}
                  />
                ) : null,
              )}
              {links.length > 0 ? (
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 overflow-visible"
                  width={width}
                  height={bodyHeight}
                >
                  <defs>
                    <marker
                      id="roadmap-arrow"
                      viewBox="0 0 6 6"
                      refX="5"
                      refY="3"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto"
                    >
                      <path d="M0,0 L6,3 L0,6 z" className="fill-muted-foreground" />
                    </marker>
                  </defs>
                  {links.map((link) => {
                    const end = x(link.from.to);
                    const x2 = x(link.to.from) - 2;
                    const y2 = link.toY + ROW_H / 2;
                    const after = x2 - end >= 24;
                    // A dependent that starts before its prerequisite ends gets its arrow from
                    // under the prerequisite's bar, so the line never doubles back.
                    const x1 = after ? end : Math.max(x(link.from.from) + 8, x2 - 48);
                    const y1 = after ? link.fromY + ROW_H / 2 : link.fromY + BAR_BOTTOM;
                    const bend = Math.max(40, Math.abs(x2 - x1) / 2);
                    const d = after
                      ? `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`
                      : `M${x1},${y1} C${x1},${y2} ${x1},${y2} ${x2},${y2}`;
                    return (
                      <path
                        key={link.id}
                        d={d}
                        fill="none"
                        className="stroke-muted-foreground"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        markerEnd="url(#roadmap-arrow)"
                      />
                    );
                  })}
                </svg>
              ) : null}
              <span
                aria-hidden="true"
                className="absolute inset-y-0 w-px bg-primary/70"
                style={{ left: x(now) }}
              />
            </div>
          </div>
          <span
            className="absolute z-10 -translate-x-1/2 rounded-sm bg-primary px-1.5 py-0.5 text-2xs font-medium text-primary-foreground"
            style={{ left: LABEL_W + x(now), top: HEAD_H - 12 }}
          >
            <T>Today</T>
          </span>
        </div>
      </div>
      {paused.length > 0 || roadmap.hasMore || unplannedNote ? (
        <div className="flex min-w-0 flex-col gap-3 border-t border-border/60 py-3">
          {paused.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2 px-6">
              <span className="mr-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                <T>Paused</T>
              </span>
              {paused.map((mission) => (
                <span
                  key={mission.recordId}
                  className="rounded-md border border-border bg-card px-2 py-1 text-xs text-muted-foreground"
                >
                  {mission.title}
                </span>
              ))}
            </div>
          ) : null}
          {roadmap.hasMore ? (
            <WorkMeta className="px-6">
              <T>Showing the 64 most recently changed missions.</T>
            </WorkMeta>
          ) : null}
          {unplannedNote}
        </div>
      ) : null}
    </div>
  );
}

const BAR_CLASS: Record<Bar["kind"], string> = {
  plan: "border-border bg-muted text-muted-foreground",
  planned: "border-dashed border-border text-muted-foreground",
  build: "border-info/60 bg-info/32 text-foreground",
  done: "border-success/40 bg-success/16 text-success-foreground",
  forecast: "border-dashed border-info/60 text-muted-foreground",
};

function MissionTrack({
  top,
  bars,
  x,
  note,
  emptyAt,
}: {
  readonly top: number;
  readonly bars: ReadonlyArray<Bar>;
  readonly x: (ms: number) => number;
  readonly note: { readonly tone: "risk" | "quiet"; readonly text: string } | null;
  readonly emptyAt: number;
}) {
  const end = bars.length === 0 ? emptyAt : Math.max(...bars.map((bar) => x(bar.to)));
  return (
    <div className="absolute inset-x-0" style={{ top, height: ROW_H }}>
      {bars.map((bar) => {
        const left = x(bar.from);
        const barWidth = Math.max(6, x(bar.to) - left);
        return (
          <span
            key={`${bar.kind}:${bar.from}`}
            className={cn(
              "absolute top-3.5 flex h-7 items-center overflow-hidden rounded-md border px-2 text-xs whitespace-nowrap",
              BAR_CLASS[bar.kind],
            )}
            style={{ left, width: barWidth }}
          >
            {barWidth > 44 ? bar.label : null}
          </span>
        );
      })}
      {note ? (
        <span
          className={cn(
            "absolute top-5 text-xs whitespace-nowrap",
            note.tone === "risk" ? "text-destructive-foreground" : "text-muted-foreground",
          )}
          style={{ left: end + 8 }}
        >
          {note.text}
        </span>
      ) : null}
    </div>
  );
}
