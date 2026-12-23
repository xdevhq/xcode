import {
  asProjectTeamRecord,
  asProjectWorkActivity,
  asProjectWorkTask,
  type ProjectWorkScope,
} from "@xcode/client-runtime/project-work";
import { recordsOfKind } from "@xcode/client-runtime/project-work-presentation";
import {
  missionStage,
  workActivityLabel,
  type WorkMissionProgress,
} from "@xcode/client-runtime/project-work-team";
import type { ProjectWorkActivityRead, ProjectWorkTaskId } from "@xcode/contracts";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { useWorkRead } from "./useWork";
import { useWorkPage, useWorkRecords } from "./useWorkRecords";
import { workStateLabel } from "./workModel";
import { WorkPager, WorkReadNotice } from "./WorkParts";
import { WorkEmptyRow, WorkHeading, WorkSeparator } from "./WorkStatus";

/** Where a mission stands: its least advanced task's stage, then plain counts. */
export function WorkMissionTrack({ progress }: { readonly progress: WorkMissionProgress }) {
  const gt = useGT();
  const stage = missionStage(progress);
  const currentIndex = stage.stages.findIndex((entry) => entry.id === stage.current);
  if (stage.counted === 0) return null;
  return (
    <View className="gap-0.5">
      <Text textRole="label" accessibilityLabel={gt("Mission stage")}>
        {stage.stages.map((entry, index) => (
          <Text
            key={entry.id}
            textRole="label"
            className={
              index === currentIndex
                ? "font-xcode-medium text-foreground"
                : index < currentIndex
                  ? "text-foreground-muted"
                  : "text-foreground-tertiary"
            }
          >
            {index > 0 ? "  ·  " : ""}
            {entry.label}
          </Text>
        ))}
      </Text>
      <Text textRole="label" className="text-foreground-muted">
        {gt("{done} of {total} done", { done: stage.done, total: stage.counted })}
        {stage.blocked > 0 ? ` · ${gt("{count} blocked or failed", { count: stage.blocked })}` : ""}
      </Text>
    </View>
  );
}

/** A pending question's text; the supervision summary carries ids only. */
export function useWorkQuestionBody(
  scope: ProjectWorkScope,
  taskId: ProjectWorkTaskId,
  questionId: string,
) {
  const questions = useWorkRecords(scope.environmentId, {
    projectId: scope.projectId,
    operation: "foundation-records",
    recordKind: "question",
    taskId,
  });
  return recordsOfKind(
    questions.records.flatMap((value) => {
      const record = asProjectTeamRecord(value);
      return record === null ? [] : [record];
    }),
    "question",
  ).find((entry) => entry.recordId === questionId)?.body;
}

/** Rows read per page; heartbeats and bookkeeping are dropped, so a page shows fewer. */
const ACTIVITY_PAGE = 24;
const ACTIVITY_SHOWN = 8;

/** Recent Work events across the project, newest first. */
export function WorkRecentActivity(props: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const { scope } = props;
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
    <View className="gap-2">
      <WorkHeading title={gt("Recent activity")} />
      <WorkReadNotice view={pager.view} subject="activity" />
      <ListSection>
        {rows.length === 0 && pager.view.page !== null ? (
          <WorkEmptyRow title={gt("Nothing has happened here yet.")} />
        ) : null}
        {rows.map(({ activity, label }, index) => (
          <View key={activity.activityId}>
            {index > 0 ? <WorkSeparator /> : null}
            <ActivityRow
              scope={scope}
              activity={activity}
              label={label}
              onOpenTask={props.onOpenTask}
            />
          </View>
        ))}
        <WorkPager pager={pager} noun={gt("Activity")} />
      </ListSection>
    </View>
  );
}

export function ActivityRow(props: {
  readonly scope: ProjectWorkScope;
  readonly activity: ProjectWorkActivityRead;
  readonly label: string;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const { activity } = props;
  const actor = activity.attribution?.actor;
  const who = actor ? (actor.displayName ?? workStateLabel(actor.kind)) : null;
  const meta = (
    <Text textRole="label" className="text-foreground-tertiary">
      <RelativeTime timestamp={activity.occurredAt} />
    </Text>
  );
  if (activity.taskId === undefined)
    return (
      <ListRow
        label={props.label}
        description={who ?? ""}
        meta={meta}
        disabled
        onPress={() => {}}
      />
    );
  return (
    <TaskActivityRow
      scope={props.scope}
      taskId={activity.taskId}
      label={props.label}
      who={who}
      meta={meta}
      onOpenTask={props.onOpenTask}
    />
  );
}

function TaskActivityRow(props: {
  readonly scope: ProjectWorkScope;
  readonly taskId: ProjectWorkTaskId;
  readonly label: string;
  readonly who: string | null;
  readonly meta: ReactNode;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  // The same read a task link makes, so rows naming one task share it.
  const view = useWorkRead(props.scope.environmentId, {
    projectId: props.scope.projectId,
    operation: "task",
    taskId: props.taskId,
  });
  const task = asProjectWorkTask(view.value);
  return (
    <ListRow
      label={task?.title ?? props.label}
      description={[task ? props.label : null, props.who].filter(Boolean).join(" · ")}
      meta={props.meta}
      onPress={() => props.onOpenTask(props.taskId)}
    />
  );
}
