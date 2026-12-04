// Historical sessions cannot be mapped unambiguously to configured instances; leave the column nullable.
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(harness_session_runtime)
  `;
  if (!columns.some((column) => column.name === "harness_instance_id")) {
    yield* sql`
      ALTER TABLE harness_session_runtime
      ADD COLUMN harness_instance_id TEXT
    `;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_harness_session_runtime_instance
    ON harness_session_runtime(harness_instance_id)
  `;
});
