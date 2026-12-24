import type { WorkflowFeatureMigration } from "./WorkflowFeatureSchema.ts";

const objects = [
  {
    type: "table",
    name: "xcode_workflow_v2_scheduled_event_runs",
    sql: `CREATE TABLE xcode_workflow_v2_scheduled_event_runs (
      task_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      task_created_at TEXT NOT NULL,
      project_id TEXT NOT NULL,
      schedule_json TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      event_summary TEXT,
      accepted INTEGER NOT NULL,
      pending INTEGER NOT NULL,
      started_at TEXT,
      retry_after INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, event_id)
    )`,
  },
  {
    type: "index",
    name: "xcode_workflow_v2_scheduled_event_runs_pending_idx",
    sql: `CREATE INDEX xcode_workflow_v2_scheduled_event_runs_pending_idx
      ON xcode_workflow_v2_scheduled_event_runs (retry_after, occurred_at, task_id)
      WHERE pending = 1`,
  },
  {
    type: "index",
    name: "xcode_workflow_v2_scheduled_event_runs_rate_idx",
    sql: `CREATE INDEX xcode_workflow_v2_scheduled_event_runs_rate_idx
      ON xcode_workflow_v2_scheduled_event_runs (task_id, occurred_at)
      WHERE accepted = 1`,
  },
] as const;

export const scheduledEventTriggerMigration: WorkflowFeatureMigration = {
  id: 26,
  name: "ScheduledEventTriggers",
  statements: objects.map(({ sql }) => sql),
  objects,
};
