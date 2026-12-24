import type { WorkflowFeatureMigration } from "./WorkflowFeatureSchema.ts";

const objects = [
  {
    type: "table",
    name: "xcode_workflow_v2_repo_merge_cursors",
    sql: `CREATE TABLE xcode_workflow_v2_repo_merge_cursors (
      repo_key TEXT PRIMARY KEY NOT NULL,
      activated_at INTEGER NOT NULL,
      polled_at INTEGER NOT NULL
    )`,
  },
  {
    type: "table",
    name: "xcode_workflow_v2_repo_merge_events",
    sql: `CREATE TABLE xcode_workflow_v2_repo_merge_events (
      event_id TEXT PRIMARY KEY NOT NULL
    )`,
  },
  {
    type: "table",
    name: "xcode_workflow_v2_repo_merge_alerts",
    sql: `CREATE TABLE xcode_workflow_v2_repo_merge_alerts (
      event_id TEXT NOT NULL REFERENCES xcode_workflow_v2_repo_merge_events(event_id),
      channel TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      projects_json TEXT NOT NULL,
      text TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      PRIMARY KEY(event_id, channel, chat_id)
    )`,
  },
  {
    type: "index",
    name: "xcode_workflow_v2_repo_merge_alerts_due_idx",
    sql: `CREATE INDEX xcode_workflow_v2_repo_merge_alerts_due_idx
      ON xcode_workflow_v2_repo_merge_alerts(due_at)`,
  },
] as const;

export const repoMergePollMigration: WorkflowFeatureMigration = {
  id: 25,
  name: "RepoMergePoll",
  statements: objects.map(({ sql }) => sql),
  objects,
};
