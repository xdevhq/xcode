import {
  asProjectTeamRecord,
  asProjectWorkTaskContext,
  type ProjectWorkScope,
} from "@xcode/client-runtime/project-work";
import type { ProjectTeamRecordRead, ProjectWorkTaskId } from "@xcode/contracts";

import { useWorkRead, workWriteBlockedReason } from "./useWorkRead";
import { useWorkRecords, workRecordsBlockedReason } from "./useWorkRecords";
import type { WorkWriter } from "./useWorkWriter";
import { deriveWorkTask } from "./workModel";
import type { WorkTaskSurface } from "./workTaskSurface";

/**
 * Loads one task and its whole team record set at a single revision. The
 * surface stays null until both are present, since a partial set could make a
 * guided task look simple.
 */
export function useWorkTaskSurface(
  scope: ProjectWorkScope,
  taskId: ProjectWorkTaskId,
  writer: WorkWriter,
) {
  const contextView = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "task-context",
    taskId,
  });
  // Membership and current gates may sit anywhere in a task's history, so the
  // whole task-filtered set must load at one revision before the kind is known.
  const records = useWorkRecords(scope.environmentId, {
    projectId: scope.projectId,
    operation: "foundation-records",
    taskId,
  });
  const loaded = asProjectWorkTaskContext(contextView.value);
  const context =
    loaded !== null &&
    loaded.projectId === scope.projectId &&
    loaded.task.taskId === taskId &&
    loaded.task.projectId === scope.projectId
      ? loaded
      : null;
  if (context === null || !records.complete)
    return { contextView, records, context, surface: null };

  const teamRecords = records.records.flatMap((value): ProjectTeamRecordRead[] => {
    const record = asProjectTeamRecord(value);
    return record === null ? [] : [record];
  });
  const surface: WorkTaskSurface = {
    scope,
    current: { ...scope, taskId, revision: context.revision, taskRevision: context.task.revision },
    context,
    model: deriveWorkTask({ context, records: teamRecords, recordsRevision: records.revision }),
    records: teamRecords,
    writer,
    blocked:
      workWriteBlockedReason(contextView, writer.canWrite) ??
      workRecordsBlockedReason(records, "team records") ??
      (records.revision === context.revision
        ? null
        : "Team records are catching up with this task."),
  };
  return { contextView, records, context, surface };
}
