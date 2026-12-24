import type { WorkflowFeatureMigration } from "./WorkflowFeatureSchema.ts";

const objects = [
  {
    type: "index",
    name: "xcode_workflow_v2_projection_threads_ci_runs_idx",
    // Readers spell this WHERE through CI_RUN_WATCH_CONDITION, or SQLite cannot use the index.
    sql: `CREATE INDEX xcode_workflow_v2_projection_threads_ci_runs_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
  AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.ciRuns[0]') END) IS NOT NULL`,
  },
] as const;

export const ciRunWatchMigration: WorkflowFeatureMigration = {
  id: 22,
  name: "CiRunWatchIndex",
  statements: objects.map((object) => object.sql),
  objects,
};
