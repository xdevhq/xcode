import {
  asProjectTeamRecord,
  asProjectWorkBriefing,
  type ProjectWorkScope,
} from "@xcode/client-runtime/project-work";
import type { WorkMissionProgress } from "@xcode/client-runtime/project-work-team";
import { ProjectWorkAttentionRead, type ProjectWorkTaskId } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { WorkStatus, WorkStatusGlyph } from "./WorkStatus";
import { Button } from "../ui/button";
import { WorkMeta, WorkPaneHeading, WorkRevision, WorkRow } from "./WorkLayout";
import { WorkNotice, WorkPager } from "./WorkNotice";
import { WorkTaskLink } from "./WorkTaskRefs";
import { WorkMissionTrack, WorkRecentActivity } from "./WorkOverviewSections";
import { WorkInbox, WorkSupervision } from "./WorkSupervision";
import { WorkHealthSummary } from "./WorkHealth";
import { WorkRoadmapNext } from "./WorkRoadmap";
import { MiddleTruncate } from "../ui/middle-truncate";
import { useWorkTeamRoster } from "./useWorkTeamRoster";
import { WorkTeamRail } from "./WorkTeamRoster";
import { useWorkRead } from "./useWorkRead";
import { useWorkPage } from "./useWorkRecords";
import type { WorkWriter } from "./useWorkWriter";
import { pageWindow } from "@xcode/client-runtime/project-work-logic";
import { isMissionRecord, workStateLabel, type WorkMissionRecord } from "./workModel";

const isAttention = Schema.is(ProjectWorkAttentionRead);
const REQUIRED_TASK_WINDOW = 10;

export function WorkOverview({
  scope,
  title,
  environmentLabel,
  writer,
  onOpenTask,
  onOpenTeam,
  onOpenRoadmap,
  onOpenHealth,
  onOpenAudit,
}: {
  readonly scope: ProjectWorkScope;
  readonly title: string;
  readonly environmentLabel: string | undefined;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
  readonly onOpenTeam: () => void;
  readonly onOpenRoadmap: () => void;
  readonly onOpenHealth: () => void;
  readonly onOpenAudit: () => void;
}) {
  const gt = useGT();
  const [briefOpen, setBriefOpen] = useState(false);
  const briefId = useId();
  const briefingView = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "briefing",
    kind: "standard",
  });
  const attention = useWorkPage(
    scope.environmentId,
    { projectId: scope.projectId, operation: "attention" },
    6,
  );
  const missions = useWorkPage(
    scope.environmentId,
    { projectId: scope.projectId, operation: "foundation-records", recordKind: "mission" },
    32,
  );
  const briefing = asProjectWorkBriefing(briefingView.value);
  const { summary } = useWorkTeamRoster(scope);
  // Needs you already lists each blocker with its owner and reason.
  const listedBlockers = new Set((summary?.blockers.items ?? []).map((blocker) => blocker.taskId));
  const attentionItems = (attention.view.page?.items ?? [])
    .map((item) => item.value)
    .filter(isAttention)
    .filter((entry) => entry.resolvedAt === undefined)
    .filter((entry) => entry.reason !== "blocked" || !listedBlockers.has(entry.taskId));
  // The summary counts required tasks for its most recently updated missions.
  const missionProgress = new Map(
    (summary?.missions.items ?? []).flatMap((item) =>
      "title" in item && item.progress ? [[item.recordId, item.progress] as const] : [],
    ),
  );
  const missionItems = (missions.view.page?.items ?? []).flatMap((item): WorkMissionRecord[] => {
    const record = asProjectTeamRecord(item.value);
    return record !== null && isMissionRecord(record) ? [record] : [];
  });

  const needsYou =
    (summary?.questions.items.length ?? 0) +
    (summary?.blockers.items.length ?? 0) +
    (summary?.bindings.items ?? []).filter((binding) => binding.status === "quarantined").length +
    attentionItems.length;

  return (
    <div className="flex min-w-0 flex-1 flex-col @5xl/work:min-h-0 @5xl/work:flex-row">
      <div className="flex min-w-0 flex-1 flex-col gap-8 px-6 py-6 @3xl/work:px-9 @5xl/work:overflow-y-auto">
        <header className="flex min-w-0 flex-col gap-1.5">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <span className="min-w-0 max-w-md">
              <MiddleTruncate value={scope.checkoutPath} />
            </span>
            {environmentLabel ? <span>{environmentLabel}</span> : null}
            {briefing ? <WorkRevision>r{briefing.sourceRevision}</WorkRevision> : null}
          </p>
          {briefing ? (
            <div className="flex min-w-0 max-w-3xl flex-col items-start gap-1">
              <Button
                size="xs"
                variant="ghost"
                className="-ms-2"
                aria-expanded={briefOpen}
                aria-controls={briefId}
                onClick={() => setBriefOpen(!briefOpen)}
              >
                {briefOpen ? gt("Hide the project brief") : gt("Read the project brief")}
              </Button>
              {briefOpen ? (
                <p
                  id={briefId}
                  className="text-sm whitespace-pre-wrap break-words text-muted-foreground"
                >
                  {briefing.narrative ?? briefing.text}
                </p>
              ) : null}
            </div>
          ) : (
            <WorkNotice view={briefingView} subject="the brief" />
          )}
        </header>
        <WorkSupervision scope={scope} writer={writer} count={needsYou} onOpenTask={onOpenTask}>
          {attention.view.status !== "ready" ? (
            <WorkRow>
              <WorkNotice view={attention.view} subject="attention" />
            </WorkRow>
          ) : null}
          {attentionItems.map((entry) => (
            <WorkRow key={`${entry.taskId}:${entry.reason}`} className="gap-2 py-3.5">
              <WorkStatus state={entry.reason} />
              <WorkTaskLink scope={scope} taskId={entry.taskId} onOpen={onOpenTask} />
              {entry.detail ? <WorkMeta>{entry.detail}</WorkMeta> : null}
            </WorkRow>
          ))}
          <WorkPager pager={attention} noun="Decisions" />
        </WorkSupervision>
        <WorkInbox scope={scope} writer={writer} onOpenTask={onOpenTask} />
        <section aria-label={gt("Missions")} className="flex min-w-0 flex-col gap-2">
          <WorkPaneHeading
            title={gt("Missions")}
            detail={
              missionItems.length > 0
                ? gt("{count} active", {
                    count: missionItems.filter((mission) => mission.status === "active").length,
                  })
                : undefined
            }
            actions={
              <Button size="xs" variant="ghost" onClick={onOpenRoadmap}>
                <T>Roadmap</T>
              </Button>
            }
          />
          {missions.view.status !== "ready" ? (
            <WorkNotice view={missions.view} subject="missions" />
          ) : null}
          {missionItems.length === 0 && missions.view.page !== null ? (
            <WorkMeta>
              {missions.offset === 0
                ? gt("No missions yet. New missions come from refining an issue in Intake.")
                : gt("No more missions.")}
            </WorkMeta>
          ) : null}
          {missionItems.length > 0 ? (
            <ul className="flex min-w-0 flex-col divide-y divide-border/60 border-y border-border/60">
              {missionItems.map((mission) => (
                <MissionRow
                  key={mission.recordId}
                  scope={scope}
                  mission={mission}
                  progress={missionProgress.get(mission.recordId)}
                  onOpenTask={onOpenTask}
                />
              ))}
            </ul>
          ) : null}
          <WorkPager pager={missions} noun="Missions" />
        </section>
        <WorkRecentActivity scope={scope} onOpenTask={onOpenTask} onOpenAudit={onOpenAudit} />
      </div>
      <aside
        aria-label={gt("Project status")}
        className="flex w-full min-w-0 shrink-0 flex-col gap-6 border-t border-border/60 px-6 py-6 *:not-first:border-t *:not-first:border-border/60 *:not-first:pt-6 @5xl/work:w-96 @5xl/work:overflow-y-auto @5xl/work:border-t-0 @5xl/work:border-l"
      >
        <WorkTeamRail scope={scope} onManage={onOpenTeam} onOpenTask={onOpenTask} />
        <WorkHealthSummary scope={scope} onOpen={onOpenHealth} />
        <WorkRoadmapNext scope={scope} onOpen={onOpenRoadmap} />
      </aside>
    </div>
  );
}

function MissionRow({
  scope,
  mission,
  progress,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly mission: WorkMissionRecord;
  readonly progress: WorkMissionProgress | undefined;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const required = mission.requiredTaskIds;
  const shown = required.slice(offset, offset + REQUIRED_TASK_WINDOW);
  const window = pageWindow(
    offset,
    shown.length,
    REQUIRED_TASK_WINDOW,
    offset + REQUIRED_TASK_WINDOW < required.length,
  );
  return (
    <li className="flex min-w-0 flex-col gap-2 py-3">
      <div className="grid min-w-0 items-center gap-x-6 gap-y-1.5 @3xl/work:grid-cols-[minmax(0,15rem)_minmax(0,1fr)_auto]">
        <div className="flex min-w-0 items-center gap-2.5">
          <WorkStatusGlyph state={mission.status} />
          <span className="min-w-0 truncate text-sm font-medium">{mission.title}</span>
        </div>
        {progress ? (
          <WorkMissionTrack progress={progress} />
        ) : (
          <WorkMeta className="truncate">
            {mission.objective || m(workStateLabel(mission.status))}
          </WorkMeta>
        )}
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          disabled={required.length === 0}
          onClick={() => setOpen(!open)}
        >
          {gt("{count, plural, one {{count} required task} other {{count} required tasks}}", {
            count: required.length,
          })}
        </Button>
      </div>
      {open ? (
        <div className="flex flex-col gap-0.5 @3xl/work:ps-6">
          {shown.map((taskId) => (
            <WorkTaskLink key={taskId} scope={scope} taskId={taskId} onOpen={onOpenTask} />
          ))}
          {required.length > REQUIRED_TASK_WINDOW ? (
            <div className="flex items-center justify-between gap-2 px-2">
              <WorkMeta className="tabular-nums">
                {gt("{from}–{to} of {total}", {
                  from: window.from,
                  to: window.to,
                  total: required.length,
                })}
              </WorkMeta>
              <div className="flex gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={window.previousOffset === null}
                  onClick={() => window.previousOffset !== null && setOffset(window.previousOffset)}
                >
                  <T>Previous</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={window.nextOffset === null}
                  onClick={() => window.nextOffset !== null && setOffset(window.nextOffset)}
                >
                  <T>Next</T>
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
