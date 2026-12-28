import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Commands look for a thread's subagents among all harness threads of a session it shares. With
// the IDs in both indexes, that lookup reads no table row; the names stay for INDEXED BY.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_harness_threads_session_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_harness_threads_session_idx
    ON orchestration_v2_projection_harness_threads(harness_session_id, harness_thread_id)
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_subagents_harness_thread_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_harness_thread_idx
    ON orchestration_v2_projection_subagents(harness_thread_id, thread_id)
  `;
});
