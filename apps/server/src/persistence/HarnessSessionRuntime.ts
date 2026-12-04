import * as Arr from "effect/Array";
import * as NodeSqliteClient from "@xcode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  AgentSessionImportSource,
  IsoDateTime,
  HarnessInstanceId,
  RuntimeMode,
  ThreadId,
} from "@xcode/contracts";

import {
  PersistenceDecodeError,
  type PersistenceErrorCorrelation,
  PersistenceSqlError,
  type HarnessSessionRuntimeRepositoryError,
} from "./Errors.ts";

const HarnessSessionRuntimeStatus = Schema.Literals(["starting", "running", "stopped", "error"]);

export const HarnessSessionRuntime = Schema.Struct({
  threadId: ThreadId,
  harnessName: Schema.String,
  harnessInstanceId: Schema.NullOr(HarnessInstanceId),
  adapterKey: Schema.String,
  runtimeMode: RuntimeMode,
  status: HarnessSessionRuntimeStatus,
  lastSeenAt: IsoDateTime,
  resumeCursor: Schema.NullOr(Schema.Unknown),
  runtimePayload: Schema.NullOr(Schema.Unknown),
});
export type HarnessSessionRuntime = typeof HarnessSessionRuntime.Type;

export const GetHarnessSessionRuntimeInput = Schema.Struct({ threadId: ThreadId });
export type GetHarnessSessionRuntimeInput = typeof GetHarnessSessionRuntimeInput.Type;

export const DeleteHarnessSessionRuntimeInput = Schema.Struct({ threadId: ThreadId });
export type DeleteHarnessSessionRuntimeInput = typeof DeleteHarnessSessionRuntimeInput.Type;

export const RecordImportedTranscriptInput = Schema.Struct({
  threadId: ThreadId,
  source: AgentSessionImportSource,
});
export type RecordImportedTranscriptInput = typeof RecordImportedTranscriptInput.Type;

export interface HarnessSessionRuntimeUpsertOptions {
  readonly onConflict?: "update" | "ignore";
}

export class HarnessSessionRuntimeRepository extends Context.Service<
  HarnessSessionRuntimeRepository,
  {
    readonly upsert: (
      runtime: HarnessSessionRuntime,
      options?: HarnessSessionRuntimeUpsertOptions,
    ) => Effect.Effect<void, HarnessSessionRuntimeRepositoryError>;

    readonly recordImportedTranscript: (
      input: RecordImportedTranscriptInput,
    ) => Effect.Effect<void, HarnessSessionRuntimeRepositoryError>;

    readonly getByThreadId: (
      input: GetHarnessSessionRuntimeInput,
    ) => Effect.Effect<Option.Option<HarnessSessionRuntime>, HarnessSessionRuntimeRepositoryError>;

    readonly list: (options?: {
      readonly excludeStopped?: boolean;
    }) => Effect.Effect<ReadonlyArray<HarnessSessionRuntime>, HarnessSessionRuntimeRepositoryError>;

    readonly deleteByThreadId: (
      input: DeleteHarnessSessionRuntimeInput,
    ) => Effect.Effect<void, HarnessSessionRuntimeRepositoryError>;
  }
>()("xcode/persistence/HarnessSessionRuntime/HarnessSessionRuntimeRepository") {}

const HarnessSessionRuntimeDbRowSchema = HarnessSessionRuntime.mapFields(
  Struct.assign({
    resumeCursor: Schema.NullOr(Schema.fromJsonString(Schema.Unknown)),
    runtimePayload: Schema.NullOr(Schema.fromJsonString(Schema.Unknown)),
  }),
);

const HarnessSessionRuntimeRawDbRowSchema = Schema.Struct({
  threadId: Schema.String,
  harnessName: Schema.Unknown,
  harnessInstanceId: Schema.Unknown,
  adapterKey: Schema.Unknown,
  runtimeMode: Schema.Unknown,
  status: Schema.Unknown,
  lastSeenAt: Schema.Unknown,
  resumeCursor: Schema.Unknown,
  runtimePayload: Schema.Unknown,
});

const decodeRuntimeRow = Schema.decodeUnknownEffect(HarnessSessionRuntimeDbRowSchema);

const GetRuntimeRequestSchema = Schema.Struct({
  threadId: ThreadId,
});

const DeleteRuntimeRequestSchema = GetRuntimeRequestSchema;

const RecordImportedTranscriptRequestSchema = RecordImportedTranscriptInput.mapFields(
  Struct.assign({ source: Schema.fromJsonString(AgentSessionImportSource) }),
);

function toPersistenceSqlOrDecodeError(
  sqlOperation: string,
  decodeOperation: string,
  correlation?: PersistenceErrorCorrelation,
) {
  return (cause: unknown): HarnessSessionRuntimeRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause, correlation)
      : new PersistenceSqlError({
          operation: sqlOperation,
          ...(correlation === undefined ? {} : { correlation }),
          cause,
        });
}

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Runtime payloads may be stale; only recordImportedTranscript can change source records.
  const upsertRuntimeRow = SqlSchema.void({
    Request: HarnessSessionRuntimeDbRowSchema,
    execute: (runtime) =>
      sql`
        INSERT INTO harness_session_runtime (
          thread_id,
          provider_name,
          harness_instance_id,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json
        )
        VALUES (
          ${runtime.threadId},
          ${runtime.harnessName},
          ${runtime.harnessInstanceId},
          ${runtime.adapterKey},
          ${runtime.runtimeMode},
          ${runtime.status},
          ${runtime.lastSeenAt},
          ${runtime.resumeCursor},
          CASE
            WHEN json_type(${runtime.runtimePayload}) = 'object'
            THEN json_remove(${runtime.runtimePayload}, '$.importedTranscripts')
            ELSE ${runtime.runtimePayload}
          END
        )
        ON CONFLICT (thread_id)
        DO UPDATE SET
          provider_name = excluded.provider_name,
          harness_instance_id = excluded.harness_instance_id,
          adapter_key = excluded.adapter_key,
          runtime_mode = excluded.runtime_mode,
          status = excluded.status,
          last_seen_at = excluded.last_seen_at,
          resume_cursor_json = excluded.resume_cursor_json,
          runtime_payload_json = CASE
            WHEN json_type(
              CASE
                WHEN json_valid(harness_session_runtime.runtime_payload_json)
                THEN harness_session_runtime.runtime_payload_json
                ELSE '{}'
              END,
              '$.importedTranscripts'
            ) IS NOT NULL
            THEN json_set(
              CASE
                WHEN json_type(excluded.runtime_payload_json) = 'object'
                THEN excluded.runtime_payload_json
                ELSE '{}'
              END,
              '$.importedTranscripts',
              json_extract(harness_session_runtime.runtime_payload_json, '$.importedTranscripts')
            )
            ELSE excluded.runtime_payload_json
          END
      `,
  });

  const insertRuntimeRow = SqlSchema.void({
    Request: HarnessSessionRuntimeDbRowSchema,
    execute: (runtime) =>
      sql`
        INSERT INTO harness_session_runtime (
          thread_id,
          provider_name,
          harness_instance_id,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json
        )
        VALUES (
          ${runtime.threadId},
          ${runtime.harnessName},
          ${runtime.harnessInstanceId},
          ${runtime.adapterKey},
          ${runtime.runtimeMode},
          ${runtime.status},
          ${runtime.lastSeenAt},
          ${runtime.resumeCursor},
          CASE
            WHEN json_type(${runtime.runtimePayload}) = 'object'
            THEN json_remove(${runtime.runtimePayload}, '$.importedTranscripts')
            ELSE ${runtime.runtimePayload}
          END
        )
        ON CONFLICT (thread_id) DO NOTHING
      `,
  });

  const recordImportedTranscriptRow = SqlSchema.void({
    Request: RecordImportedTranscriptRequestSchema,
    execute: ({ threadId, source }) =>
      sql`
        WITH current_runtime AS (
          SELECT CASE
            WHEN json_valid(runtime_payload_json) THEN CASE
              WHEN json_type(runtime_payload_json) = 'object' THEN runtime_payload_json
              ELSE '{}'
            END
            ELSE '{}'
          END AS payload
          FROM harness_session_runtime
          WHERE thread_id = ${threadId}
        )
        UPDATE harness_session_runtime
        SET runtime_payload_json = (
          SELECT json_set(
            payload,
            '$.importedTranscripts',
            json((
              SELECT json_group_array(json(value))
              FROM (
                SELECT value
                FROM json_each(CASE
                  WHEN json_type(payload, '$.importedTranscripts') = 'array'
                  THEN json_extract(payload, '$.importedTranscripts')
                  ELSE '[]'
                END)
                WHERE CASE
                  WHEN type = 'object' THEN
                    json_extract(value, '$.harnessInstanceId')
                      IS NOT json_extract(${source}, '$.harnessInstanceId')
                    OR json_extract(value, '$.filePath') IS NOT json_extract(${source}, '$.filePath')
                  ELSE 0
                END
                UNION ALL
                SELECT ${source} AS value
              )
            ))
          )
          FROM current_runtime
        )
        WHERE thread_id = ${threadId}
      `,
  });

  const getRuntimeRowByThreadId = SqlSchema.findOneOption({
    Request: GetRuntimeRequestSchema,
    Result: HarnessSessionRuntimeRawDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          provider_name AS "harnessName",
          harness_instance_id AS "harnessInstanceId",
          adapter_key AS "adapterKey",
          runtime_mode AS "runtimeMode",
          status,
          last_seen_at AS "lastSeenAt",
          resume_cursor_json AS "resumeCursor",
          runtime_payload_json AS "runtimePayload"
        FROM harness_session_runtime
        WHERE thread_id = ${threadId}
      `,
  });

  const listRuntimeRows = SqlSchema.findAll({
    Request: Schema.Struct({ excludeStopped: Schema.Boolean }),
    Result: HarnessSessionRuntimeRawDbRowSchema,
    execute: ({ excludeStopped }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          provider_name AS "harnessName",
          harness_instance_id AS "harnessInstanceId",
          adapter_key AS "adapterKey",
          runtime_mode AS "runtimeMode",
          status,
          last_seen_at AS "lastSeenAt",
          resume_cursor_json AS "resumeCursor",
          runtime_payload_json AS "runtimePayload"
        FROM harness_session_runtime
        ${excludeStopped ? sql`WHERE status != 'stopped'` : sql``}
        ORDER BY last_seen_at ASC, thread_id ASC
      `,
  });

  const deleteRuntimeByThreadId = SqlSchema.void({
    Request: DeleteRuntimeRequestSchema,
    execute: ({ threadId }) =>
      sql`
        DELETE FROM harness_session_runtime
        WHERE thread_id = ${threadId}
      `,
  });

  const upsert: HarnessSessionRuntimeRepository["Service"]["upsert"] = (runtime, options) =>
    (options?.onConflict === "ignore" ? insertRuntimeRow(runtime) : upsertRuntimeRow(runtime)).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "HarnessSessionRuntimeRepository.upsert:query",
          "HarnessSessionRuntimeRepository.upsert:encodeRequest",
          { threadId: runtime.threadId },
        ),
      ),
    );

  const recordImportedTranscript: HarnessSessionRuntimeRepository["Service"]["recordImportedTranscript"] =
    (input) =>
      recordImportedTranscriptRow(input).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "HarnessSessionRuntimeRepository.recordImportedTranscript:query",
            "HarnessSessionRuntimeRepository.recordImportedTranscript:encodeRequest",
            { threadId: input.threadId },
          ),
        ),
      );

  const getByThreadId: HarnessSessionRuntimeRepository["Service"]["getByThreadId"] = (input) =>
    getRuntimeRowByThreadId(input).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "HarnessSessionRuntimeRepository.getByThreadId:query",
          "HarnessSessionRuntimeRepository.getByThreadId:decodeRow",
          { threadId: input.threadId },
        ),
      ),
      Effect.flatMap((runtimeRowOption) =>
        Option.match(runtimeRowOption, {
          onNone: () => Effect.succeedNone,
          onSome: (row) =>
            decodeRuntimeRow(row).pipe(
              Effect.mapError((cause) =>
                PersistenceDecodeError.fromSchemaError(
                  "HarnessSessionRuntimeRepository.getByThreadId:decodeRow",
                  cause,
                  { threadId: input.threadId },
                ),
              ),
              Effect.asSome,
            ),
        }),
      ),
    );

  const list: HarnessSessionRuntimeRepository["Service"]["list"] = (options) =>
    listRuntimeRows({ excludeStopped: options?.excludeStopped === true }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "HarnessSessionRuntimeRepository.list:query",
          "HarnessSessionRuntimeRepository.list:decodeRows",
        ),
      ),
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) =>
          decodeRuntimeRow(row).pipe(
            Effect.asSome,
            Effect.catch((cause) =>
              Effect.logWarning("provider.session.runtime.row-skipped", {
                threadId: row.threadId,
                error: PersistenceDecodeError.fromSchemaError(
                  "HarnessSessionRuntimeRepository.list:decodeRows",
                  cause,
                  { threadId: row.threadId },
                ).message,
              }).pipe(Effect.as(Option.none<HarnessSessionRuntime>())),
            ),
          ),
        ),
      ),
      Effect.map((decoded) =>
        Arr.filterMap(decoded, (row) =>
          Option.isSome(row) ? Result.succeed(row.value) : Result.failVoid,
        ),
      ),
    );

  const deleteByThreadId: HarnessSessionRuntimeRepository["Service"]["deleteByThreadId"] = (
    input,
  ) =>
    deleteRuntimeByThreadId(input).pipe(
      Effect.mapError(
        (cause) =>
          new PersistenceSqlError({
            operation: "HarnessSessionRuntimeRepository.deleteByThreadId:query",
            correlation: { threadId: input.threadId },
            cause,
          }),
      ),
    );

  return {
    upsert,
    recordImportedTranscript,
    getByThreadId,
    list,
    deleteByThreadId,
  } satisfies HarnessSessionRuntimeRepository["Service"];
});

export const layer = Layer.effect(HarnessSessionRuntimeRepository, make);
