import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN deliver_to_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_delivery_status TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_delivery_error TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_delivery_run_at TEXT`;
  yield* sql`
    CREATE TABLE scheduled_task_pending_results (
      message_id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      task_created_at TEXT NOT NULL,
      started_at TEXT NOT NULL,
      command_id TEXT NOT NULL,
      thread_id TEXT,
      chat_id TEXT NOT NULL,
      title TEXT NOT NULL,
      result_text TEXT,
      retry_after INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX scheduled_task_pending_results_ready_idx
    ON scheduled_task_pending_results (retry_after) WHERE result_text IS NOT NULL
  `;
});
