import type {
  MilestoneEvent,
  ProjectId,
  ScheduledTaskEventType,
  ScheduledTaskId,
} from "@xcode/contracts";
import * as NodeSqliteClient from "@xcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { mergedByEventRun, type MergedPullRequest } from "./eventRunMerges.ts";

export interface ScheduledEvent {
  readonly id: string;
  readonly projectIds: readonly ProjectId[];
  readonly type: ScheduledTaskEventType;
  readonly occurredAt: string;
  readonly summary: string;
  readonly workflow?: string;
  /** Set for a merge. Every merge starts a run, so these wait their turn instead of being dropped. */
  readonly merged?: MergedPullRequest;
}

export interface PendingEventRun {
  readonly task_id: ScheduledTaskId;
  readonly task_created_at: string;
  readonly project_id: ProjectId;
  readonly schedule_json: string;
  readonly event_id: string;
  readonly event_summary: string;
}

export const scheduledEventFireKey = (taskId: ScheduledTaskId, eventId: string) =>
  `${taskId}:event:${eventId}`;

export const isScheduledEventMessage = (taskId: ScheduledTaskId, messageId: string) =>
  messageId.startsWith(`scheduled-task-message:${scheduledEventFireKey(taskId, "")}`);

export const scheduledMilestoneTypes = [
  "thread.run_settled",
  "thread.needs_input",
  "workflow.run_ended",
  "workflow.needs_input",
] as const;

export function scheduledEventFromMilestone(event: MilestoneEvent): ScheduledEvent | undefined {
  if (event.eventTriggered || event.isSubagentChild) return undefined;
  const base = {
    id: event.id,
    projectIds: event.projectId === null ? [] : [event.projectId],
    occurredAt: event.occurredAt,
  };
  switch (event.type) {
    case "thread.run_settled":
      return {
        ...base,
        type: event.type,
        summary: `Thread ${event.threadId} settled (${event.outcome}).`,
      };
    case "thread.needs_input":
      return {
        ...base,
        type: event.type,
        summary: `Thread ${event.threadId} needs ${event.kind === "approval" ? "approval" : "input"}.`,
      };
    case "workflow.run_ended":
      return {
        ...base,
        type: event.type,
        workflow: event.workflow,
        summary: `Workflow run ${event.workflowRunId} ended (${event.outcome}).`,
      };
    case "workflow.needs_input":
      return {
        ...base,
        type: event.type,
        workflow: event.workflow,
        summary: `Workflow run ${event.workflowRunId} needs input.`,
      };
    default:
      return undefined;
  }
}

const rateLimitMs = 60_000;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const repoProjects = sql<{ project_id: ProjectId }>`
    SELECT DISTINCT project_id FROM scheduled_tasks WHERE enabled = 1 AND json_valid(schedule_json)
      AND json_extract(schedule_json, '$.type') = 'event'
      AND json_extract(schedule_json, '$.eventType') = 'pr.merged'
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map(({ project_id }) => project_id)),
  );

  const record = Effect.fn("ScheduledEventTriggers.record")(function* (event: ScheduledEvent) {
    const occurredAt = Date.parse(event.occurredAt);
    if (!Number.isFinite(occurredAt)) return;
    if (
      event.merged !== undefined &&
      ((yield* repoProjects).every((id) => !event.projectIds.includes(id)) ||
        (yield* mergedByEventRun(sql, event.merged, event.projectIds, occurredAt)))
    ) {
      return;
    }
    const queued = event.merged === undefined ? 0 : 1;
    // A skipped event keeps its id so a retry cannot slide past the rate check later.
    yield* sql`
      WITH candidates AS (
        SELECT task.task_id, task.created_at, task.project_id, task.schedule_json, ${queued} = 1 OR NOT EXISTS (
          SELECT 1 FROM xcode_workflow_v2_scheduled_event_runs AS prior
          WHERE prior.task_id = task.task_id AND prior.accepted = 1
            AND prior.occurred_at > ${occurredAt - rateLimitMs}
            AND prior.occurred_at < ${occurredAt + rateLimitMs}
        ) AS ready
        FROM scheduled_tasks AS task
        WHERE task.enabled = 1
          AND json_valid(task.schedule_json)
          AND json_extract(task.schedule_json, '$.type') = 'event'
          AND json_extract(task.schedule_json, '$.eventType') = ${event.type}
          AND julianday(task.created_at) <= julianday(${event.occurredAt})
          AND (
            (${event.workflow ?? null} IS NULL AND task.project_id IN ${sql.in(event.projectIds)})
            OR (${event.workflow ?? null} IS NOT NULL AND (
              json_extract(task.schedule_json, '$.workflow') IS NULL OR
              json_extract(task.schedule_json, '$.workflow') = ${event.workflow ?? null}
            ))
          )
      )
      INSERT INTO xcode_workflow_v2_scheduled_event_runs (
        task_id, event_id, task_created_at, project_id, schedule_json, occurred_at, event_summary, accepted, pending
      )
      SELECT task_id, ${event.id}, created_at, project_id, schedule_json, ${occurredAt},
        CASE WHEN ready = 1 THEN ${event.summary} END, ready, ready FROM candidates WHERE true
      ON CONFLICT(task_id, event_id) DO NOTHING
    `;
  });

  /**
   * Each task's next event, once a minute has passed since its last run. An event whose run a
   * restart interrupted is that last run, so it does not wait.
   */
  const listPending = Effect.fn("ScheduledEventTriggers.listPending")((now: number) =>
    sql<PendingEventRun>`
      WITH due AS (
        SELECT event_run.*, ROW_NUMBER() OVER (
          PARTITION BY event_run.task_id
          ORDER BY event_run.started_at IS NULL, event_run.retry_after, event_run.occurred_at, event_run.event_id
        ) AS position
        FROM xcode_workflow_v2_scheduled_event_runs AS event_run
        WHERE event_run.pending = 1 AND event_run.retry_after <= ${now}
      )
      SELECT due.task_id, due.task_created_at, due.project_id, due.schedule_json, due.event_id,
        due.event_summary
      FROM due LEFT JOIN scheduled_tasks AS task ON task.task_id = due.task_id
      WHERE due.position = 1 AND (
        task.last_run_at IS NULL OR task.last_run_at = due.started_at
        OR unixepoch(task.last_run_at, 'subsec') * 1000 NOT BETWEEN ${now - rateLimitMs + 1} AND ${now + rateLimitMs}
      )
      ORDER BY due.retry_after, due.occurred_at, due.task_id LIMIT 100
    `.pipe(NodeSqliteClient.readOnly),
  );

  const defer = Effect.fn("ScheduledEventTriggers.defer")((entry: PendingEventRun, now: number) =>
    sql`UPDATE xcode_workflow_v2_scheduled_event_runs SET retry_after = ${now + rateLimitMs}
      WHERE task_id = ${entry.task_id} AND event_id = ${entry.event_id}`.pipe(Effect.asVoid),
  );

  const markStarted = Effect.fn("ScheduledEventTriggers.markStarted")(
    (row: PendingEventRun, startedAt: string) =>
      sql`UPDATE xcode_workflow_v2_scheduled_event_runs SET started_at = ${startedAt}
      WHERE task_id = ${row.task_id} AND event_id = ${row.event_id} AND pending = 1`.pipe(
        Effect.asVoid,
      ),
  );

  const ownsInterruptedRun = Effect.fn("ScheduledEventTriggers.ownsInterruptedRun")(
    (taskId: string, startedAt: string | null) =>
      sql`SELECT 1 FROM xcode_workflow_v2_scheduled_event_runs
      WHERE task_id = ${taskId} AND started_at = ${startedAt} AND pending = 1 LIMIT 1`.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.length > 0),
      ),
  );

  const finish = Effect.fn("ScheduledEventTriggers.finish")((row: PendingEventRun) =>
    sql`UPDATE xcode_workflow_v2_scheduled_event_runs SET pending = 0, event_summary = NULL
      WHERE task_id = ${row.task_id} AND event_id = ${row.event_id}`.pipe(Effect.asVoid),
  );

  return { record, listPending, defer, markStarted, ownsInterruptedRun, finish, repoProjects };
});
