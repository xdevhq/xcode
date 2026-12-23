import { asProjectWorkActivity, type ProjectWorkScope } from "@xcode/client-runtime/project-work";
import { pageWindow } from "@xcode/client-runtime/project-work-logic";
import { workActivityLabel } from "@xcode/client-runtime/project-work-team";
import {
  ProjectWorkTaskId,
  type ProjectWorkHealthCheck,
  type ProjectWorkRoadmapMission,
  type ProjectWorkTraceRow,
} from "@xcode/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { uuidv4 } from "../../lib/uuid";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { newCommandId, useWorkRead, workWriteBlockedReason, type WorkWriter } from "./useWork";
import { useWorkPage } from "./useWorkRecords";
import { workStateLabel } from "./workModel";
import { ActivityRow, WorkMissionTrack } from "./WorkOverviewSections";
import { WorkPager, WorkReadNotice } from "./WorkParts";
import {
  WorkEmptyRow,
  WorkHeading,
  WorkSeparator,
  WorkStatTile,
  WorkStatRow,
  WorkStatusChip,
} from "./WorkStatus";

function Rows<T>(props: {
  readonly items: ReadonlyArray<T>;
  readonly keyOf: (item: T) => string;
  readonly render: (item: T) => React.ReactNode;
}) {
  return props.items.map((item, index) => (
    <View key={props.keyOf(item)}>
      {index > 0 ? <WorkSeparator /> : null}
      {props.render(item)}
    </View>
  ));
}

const laneOf = (status: string) =>
  status === "active"
    ? "now"
    : status === "completed"
      ? "done"
      : status === "paused"
        ? "paused"
        : "next";

/** Missions as Now / Next / Paused / Done, like web's roadmap. */
export function WorkRoadmap(props: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTasks: () => void;
}) {
  const gt = useGT();
  const { scope } = props;
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "roadmap",
  });
  const roadmap = view.special?.operation === "roadmap" ? view.special.value : null;
  if (roadmap === null) return <WorkReadNotice view={view} subject="the roadmap" />;
  const lanes = [
    { id: "now", title: gt("Now") },
    { id: "next", title: gt("Next") },
    { id: "paused", title: gt("Paused") },
    { id: "done", title: gt("Done") },
  ];
  const open = roadmap.unplanned.total - roadmap.unplanned.completed - roadmap.unplanned.canceled;
  return (
    <View className="gap-6">
      <WorkReadNotice view={view} subject="the roadmap" />
      {roadmap.missions.length === 0 ? (
        <ListSection>
          <WorkEmptyRow
            title={gt("No missions yet")}
            detail={gt(
              "A mission groups tasks toward one outcome. Missions appear here when your team plans work.",
            )}
          />
        </ListSection>
      ) : (
        lanes.map((lane) => {
          const missions = roadmap.missions.filter((m) => laneOf(m.status) === lane.id);
          if (missions.length === 0 && lane.id === "paused") return null;
          return (
            <View key={lane.id} className="gap-2">
              <WorkHeading title={lane.title} count={missions.length} />
              <ListSection>
                {missions.length === 0 ? <WorkEmptyRow title={gt("Nothing here")} /> : null}
                <Rows
                  items={missions}
                  keyOf={(m) => m.recordId}
                  render={(m) => <RoadmapMission mission={m} />}
                />
              </ListSection>
            </View>
          );
        })
      )}
      {open > 0 ? (
        <ListSection>
          <ListRow
            label={gt("Not in a mission")}
            description={gt(
              "{count, plural, one {{count} open task isn't part of any mission.} other {{count} open tasks aren't part of any mission.}}",
              { count: open },
            )}
            onPress={props.onOpenTasks}
          />
        </ListSection>
      ) : null}
    </View>
  );
}

function RoadmapMission({ mission }: { readonly mission: ProjectWorkRoadmapMission }) {
  return (
    <View className="gap-1.5 px-4 py-3">
      <View className="flex-row items-center gap-2">
        <Text textRole="body" className="flex-1 font-xcode-medium text-foreground">
          {mission.title}
        </Text>
        <WorkStatusChip state={mission.status} />
      </View>
      {mission.objective ? (
        <Text textRole="footnote" numberOfLines={2} className="text-foreground-muted">
          {mission.objective}
        </Text>
      ) : null}
      <WorkMissionTrack progress={mission.progress} />
      <Text textRole="label" className="text-foreground-tertiary">
        <RelativeTime timestamp={mission.updatedAt} />
      </Text>
    </View>
  );
}

const TRACE_PAGE = 32;

/** Coverage gaps, each task's trace, then the full event log. */
export function WorkTrace(props: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const { scope } = props;
  const [gapsOnly, setGapsOnly] = useState(false);
  const [offset, setOffset] = useState(0);
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "trace",
    offset,
    limit: TRACE_PAGE,
    ...(gapsOnly ? { state: "gaps" } : {}),
  });
  const trace = view.special?.operation === "trace" ? view.special.value : null;
  const window = pageWindow(offset, trace?.rows.length ?? 0, TRACE_PAGE, trace?.hasMore ?? false);
  const filter = (next: boolean) => {
    setGapsOnly(next);
    setOffset(0);
  };
  return (
    <View className="gap-6">
      {trace ? (
        <View className="gap-2">
          <WorkHeading
            title={gt("Coverage")}
            detail={gt("Gaps across {count} tasks, excluding canceled ones.", {
              count: trace.gaps.tasks,
            })}
          />
          <WorkStatRow>
            <WorkStatTile value={trace.gaps.unspecified} label={gt("No specification")} />
            <WorkStatTile value={trace.gaps.unapproved} label={gt("Not approved")} />
          </WorkStatRow>
          <WorkStatRow>
            <WorkStatTile value={trace.gaps.unmet} label={gt("Criteria unmet")} />
            <WorkStatTile value={trace.gaps.unverified} label={gt("No evidence")} />
          </WorkStatRow>
        </View>
      ) : null}
      <View className="gap-2">
        <WorkHeading
          title={gt("Requirements trace")}
          trailing={
            <View className="flex-row gap-2">
              <Chip label={gt("All")} selected={!gapsOnly} onPress={() => filter(false)} />
              <Chip label={gt("Gaps only")} selected={gapsOnly} onPress={() => filter(true)} />
            </View>
          }
        />
        <WorkReadNotice view={view} subject="the trace" />
        <ListSection>
          {trace !== null && trace.rows.length === 0 ? (
            <WorkEmptyRow
              title={gapsOnly ? gt("No gaps. Every task is traced.") : gt("No tasks yet.")}
            />
          ) : null}
          <Rows
            items={trace?.rows ?? []}
            keyOf={(row) => row.taskId}
            render={(row) => <TraceRow row={row} onOpenTask={props.onOpenTask} />}
          />
          <WorkPager
            pager={{
              window,
              next: () => window.nextOffset !== null && setOffset(window.nextOffset),
              previous: () => window.previousOffset !== null && setOffset(window.previousOffset),
            }}
            noun={gt("Tasks")}
          />
        </ListSection>
      </View>
      <WorkAuditLog scope={scope} onOpenTask={props.onOpenTask} />
    </View>
  );
}

function TraceRow(props: {
  readonly row: ProjectWorkTraceRow;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const { row } = props;
  const parts = [
    row.specified ? (row.approved ? gt("Approved") : gt("Not approved")) : gt("No specification"),
    row.criteria.required > 0
      ? gt("{met} of {required} criteria met", {
          met: row.criteria.met + row.criteria.waived,
          required: row.criteria.required,
        })
      : null,
    gt("{count} evidence", { count: row.evidence }),
    row.failedAttempts > 0 ? gt("{count} failed attempts", { count: row.failedAttempts }) : null,
  ];
  return (
    <ListRow
      label={row.title}
      description={workStateLabel(row.state)}
      detail={parts.filter(Boolean).join(" · ")}
      onPress={() => props.onOpenTask(ProjectWorkTaskId.make(row.taskId))}
    />
  );
}

const eventName = (kind: string) => {
  const name = kind.replace(/^project-work\./u, "").replace(/[.-]/gu, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
};

function WorkAuditLog(props: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const pager = useWorkPage(
    props.scope.environmentId,
    { projectId: props.scope.projectId, operation: "activities" },
    40,
  );
  const activities = (pager.view.page?.items ?? []).flatMap((item) => {
    const activity = asProjectWorkActivity(item.value);
    return activity === null ? [] : [activity];
  });
  return (
    <View className="gap-2">
      <WorkHeading title={gt("Audit log")} detail={gt("Every recorded change, newest first.")} />
      <WorkReadNotice view={pager.view} subject="the audit log" />
      <ListSection>
        {activities.length === 0 && pager.view.page !== null ? (
          <WorkEmptyRow title={gt("Nothing has happened here yet.")} />
        ) : null}
        <Rows
          items={activities}
          keyOf={(activity) => activity.activityId}
          render={(activity) => (
            <ActivityRow
              scope={props.scope}
              activity={activity}
              label={workActivityLabel(activity.kind) ?? eventName(activity.kind)}
              onOpenTask={props.onOpenTask}
            />
          )}
        />
        <WorkPager pager={pager} noun={gt("Events")} />
      </ListSection>
    </View>
  );
}

function useCheckCopy() {
  const gt = useGT();
  const copy: Record<string, { title: string; detail: string; fix: string }> = {
    "dependency-cycle": {
      title: gt("Dependency cycles"),
      detail: gt("These tasks depend on each other in a loop, so none of them can start."),
      fix: gt("Break the dependency cycle"),
    },
    failed: {
      title: gt("Failed tasks"),
      detail: gt("The last attempt failed and nobody has resolved it."),
      fix: gt("Resolve failed tasks"),
    },
    "unverified-completion": {
      title: gt("Completed without proof"),
      detail: gt("Completed tasks with unmet required criteria or no evidence."),
      fix: gt("Add proof to completed tasks"),
    },
    blocked: {
      title: gt("Blocked tasks"),
      detail: gt("Open tasks waiting on a blocker."),
      fix: gt("Unblock tasks"),
    },
    "dangling-dependency": {
      title: gt("Depends on canceled work"),
      detail: gt("A prerequisite of these tasks was canceled."),
      fix: gt("Fix dependencies on canceled tasks"),
    },
    "stale-in-progress": {
      title: gt("Stalled in progress"),
      detail: gt("In progress with no change for more than 3 days."),
      fix: gt("Restart stalled tasks"),
    },
    "review-backlog": {
      title: gt("Waiting on review"),
      detail: gt("In review for more than 2 days."),
      fix: gt("Clear the review backlog"),
    },
    unapproved: {
      title: gt("Unapproved specifications"),
      detail: gt("Work started on a specification revision nobody approved."),
      fix: gt("Approve specifications"),
    },
    unplanned: {
      title: gt("Not in a mission"),
      detail: gt("Open tasks that no mission tracks."),
      fix: gt("Plan tasks outside missions"),
    },
  };
  return (check: string) => copy[check] ?? { title: check, detail: "", fix: check };
}

/** Deterministic project checks and their score, with a task to fix each failing one. */
export function WorkHealth(props: {
  readonly scope: ProjectWorkScope;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const copyFor = useCheckCopy();
  const { scope, writer } = props;
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "health",
  });
  const health = view.special?.operation === "health" ? view.special.value : null;
  if (health === null) return <WorkReadNotice view={view} subject="project health" />;
  const applicable = health.checks.filter((check) => check.applicable > 0);
  const passing = applicable.filter((check) => check.count === 0).length;
  const blocked = workWriteBlockedReason(view, writer.canWrite);
  const selection = { ...scope, revision: health.revision, taskRevision: 0 };
  const fix = async (check: ProjectWorkHealthCheck) => {
    const copy = copyFor(check.check);
    const taskId = ProjectWorkTaskId.make(uuidv4());
    const listed = check.tasks.map((task) => `- ${task.title} (${task.taskId})`).join("\n");
    const sent = await writer.submit(`health:${check.check}`, selection, selection, {
      type: "project-work.task.create",
      commandId: newCommandId(),
      projectId: scope.projectId,
      expectedRevision: health.revision,
      taskId,
      title: copy.fix,
      summary: `${copy.detail}\n\n${gt("Affected tasks:")}\n${listed}`,
      createdAt: new Date().toISOString(),
    });
    if (sent) props.onOpenTask(taskId);
  };
  return (
    <View className="gap-6">
      <WorkReadNotice view={view} subject="project health" />
      <View className="gap-2">
        <WorkHeading
          title={gt("Health")}
          detail={gt("{passing} of {total} checks pass", {
            passing,
            total: applicable.length,
          })}
        />
        <WorkStatRow>
          <WorkStatTile
            value={health.score}
            label={gt("Score out of 100")}
            state={health.score >= 80 ? "completed" : "stale"}
            tone={health.score >= 80 ? "success" : health.score >= 50 ? "warning" : "error"}
          />
        </WorkStatRow>
      </View>
      <View className="gap-2">
        <WorkHeading title={gt("Checks")} />
        <ListSection>
          <Rows
            items={health.checks}
            keyOf={(check) => check.check}
            render={(check) => {
              const copy = copyFor(check.check);
              const failure = writer.failureFor(`health:${check.check}`);
              return (
                <View className="gap-2 px-4 py-3">
                  <View className="flex-row items-center gap-2">
                    <Text textRole="body" className="flex-1 font-xcode-medium text-foreground">
                      {copy.title}
                    </Text>
                    <WorkStatusChip
                      state={check.count > 0 ? "stale" : "completed"}
                      tone={
                        check.count === 0
                          ? "success"
                          : check.severity === "high"
                            ? "error"
                            : "warning"
                      }
                      label={
                        check.applicable === 0
                          ? gt("Not applicable")
                          : gt("{count} of {total}", {
                              count: check.count,
                              total: check.applicable,
                            })
                      }
                    />
                  </View>
                  {copy.detail ? (
                    <Text textRole="footnote" className="text-foreground-muted">
                      {copy.detail}
                    </Text>
                  ) : null}
                  {check.count > 0 ? (
                    <>
                      <Text textRole="footnote" className="text-foreground-muted">
                        {check.tasks.map((task) => task.title).join(", ")}
                      </Text>
                      {failure ? <Notice tone="danger" message={failure} /> : null}
                      <View className="flex-row justify-end">
                        <Button
                          label={gt("Fix as task")}
                          size="compact"
                          disabled={blocked !== null}
                          loading={writer.pendingKey === `health:${check.check}`}
                          onPress={() => void fix(check)}
                        />
                      </View>
                    </>
                  ) : null}
                </View>
              );
            }}
          />
        </ListSection>
      </View>
    </View>
  );
}

/** The project board as a list, grouped by the section each item sits in; drawing is on web and desktop. */
export function WorkBoard(props: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const { scope } = props;
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "board",
  });
  const board = view.special?.operation === "board" ? view.special.value : null;
  if (board === null) return <WorkReadNotice view={view} subject="the board" />;
  const kinds: Record<string, string> = {
    note: gt("Note"),
    step: gt("Step"),
    choice: gt("Decision"),
    terminal: gt("Start or end"),
    table: gt("Table"),
    text: gt("Text"),
    frame: gt("Section"),
  };
  type Item = (typeof board.items)[number];
  const frames = board.items.filter((item) => item.kind === "frame");
  const inside = (frame: Item, item: Item) => {
    const cx = item.x + item.w / 2;
    const cy = item.y + item.h / 2;
    return cx >= frame.x && cx <= frame.x + frame.w && cy >= frame.y && cy <= frame.y + frame.h;
  };
  const byPosition = (a: Item, b: Item) => a.y - b.y || a.x - b.x;
  const rest = board.items.filter((item) => item.kind !== "frame").sort(byPosition);
  const groups = [
    ...[...frames].sort(byPosition).map((frame) => ({
      id: frame.itemId,
      title: frame.text.split("\n")[0] || gt("Section"),
      items: rest.filter((item) => inside(frame, item)),
    })),
    {
      id: "loose",
      title: frames.length > 0 ? gt("Elsewhere on the board") : gt("On the board"),
      items: rest.filter((item) => !frames.some((frame) => inside(frame, item))),
    },
  ].filter((group) => group.items.length > 0 || group.id !== "loose");
  return (
    <View className="gap-6">
      <WorkReadNotice view={view} subject="the board" />
      <Notice
        message={gt(
          "{items, plural, one {{items} item} other {{items} items}} and {links, plural, one {{links} link} other {{links} links}}. Open the board on desktop or web to draw and move things.",
          { items: board.items.length, links: board.links.length },
        )}
      />
      {board.items.length === 0 ? (
        <ListSection>
          <WorkEmptyRow
            title={gt("An empty board")}
            detail={gt("Notes and flowcharts drawn on desktop or web, or by agents, show up here.")}
          />
        </ListSection>
      ) : (
        groups.map((group) => (
          <View key={group.id} className="gap-2">
            <WorkHeading title={group.title} count={group.items.length} />
            <ListSection>
              {group.items.length === 0 ? (
                <WorkEmptyRow title={gt("Nothing in this section")} />
              ) : null}
              <Rows
                items={group.items}
                keyOf={(item) => item.itemId}
                render={(item) => {
                  const [first, ...more] = item.text.split("\n");
                  const taskId = item.taskId;
                  return (
                    <ListRow
                      label={first || (kinds[item.kind] ?? item.kind)}
                      description={[kinds[item.kind] ?? item.kind, ...more].join(" · ")}
                      disabled={taskId === undefined}
                      onPress={() => taskId !== undefined && props.onOpenTask(taskId)}
                    />
                  );
                }}
              />
            </ListSection>
          </View>
        ))
      )}
    </View>
  );
}
