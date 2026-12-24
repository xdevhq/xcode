import * as NodeSqliteClient from "@xcode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceSqlError, toPersistenceSqlError } from "../persistence/Errors.ts";

interface DeliveryDestination {
  readonly channel: string;
  readonly chat: string;
}

interface ClaimDelivery extends DeliveryDestination {
  readonly id: string;
  readonly temporaryId: string;
  readonly text: string;
  readonly replyReference: string | null;
  readonly dedupeKey: string | null;
  readonly sentAt: number;
  readonly expiresAt: number;
}

type FinishedAttemptStatus = "uncertain" | "sent" | "not_sent" | "unknown" | "failed";

export interface ChannelDelivery extends Omit<ClaimDelivery, "text"> {
  readonly text: string | null;
  readonly status: "sending" | FinishedAttemptStatus;
  readonly messageId: string | null;
  readonly previousMessageId: string | null;
  readonly attempt: number;
}

interface DeliveryAttempt {
  readonly id: string;
  readonly temporaryId: string;
}

export class ChannelDeliveryStore extends Context.Service<
  ChannelDeliveryStore,
  {
    readonly claim: (
      input: ClaimDelivery,
    ) => Effect.Effect<
      { readonly created: boolean; readonly delivery: ChannelDelivery },
      PersistenceSqlError
    >;
    readonly markInterrupted: () => Effect.Effect<void, PersistenceSqlError>;
    readonly listUncertain: () => Effect.Effect<
      ReadonlyArray<ChannelDelivery>,
      PersistenceSqlError
    >;
    readonly finish: (
      input: DeliveryAttempt & {
        readonly status: FinishedAttemptStatus;
        readonly messageId?: string;
      },
    ) => Effect.Effect<boolean, PersistenceSqlError>;
    readonly claimRetry: (
      input: DeliveryAttempt & { readonly newTemporaryId: string; readonly sentAt: number },
    ) => Effect.Effect<ChannelDelivery | null, PersistenceSqlError>;
    readonly listClaimedMessageIds: (
      input: DeliveryDestination,
    ) => Effect.Effect<ReadonlyArray<string>, PersistenceSqlError>;
  }
>()("xcode/channels/ChannelDeliveryStore") {}

const isPersistenceSqlError = Schema.is(PersistenceSqlError);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fields = sql`id, channel, chat, temporary_id AS "temporaryId", message_id AS "messageId",
    previous_message_id AS "previousMessageId", text, reply_reference AS "replyReference",
    dedupe_key AS "dedupeKey", status, attempt, sent_at AS "sentAt", expires_at AS "expiresAt"`;

  const claim = Effect.fn("ChannelDeliveryStore.claim")(
    function* (input: ClaimDelivery) {
      const [created] = yield* sql<ChannelDelivery>`
      INSERT INTO xcode_workflow_v2_channel_deliveries
        (id, channel, chat, temporary_id, text, reply_reference, dedupe_key, status, attempt, sent_at, expires_at)
      VALUES
        (${input.id}, ${input.channel}, ${input.chat}, ${input.temporaryId}, ${input.text},
         ${input.replyReference}, ${input.dedupeKey}, 'sending', 1, ${input.sentAt}, ${input.expiresAt})
      ON CONFLICT (channel, chat, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      RETURNING ${fields}
    `;
      if (created) return { created: true, delivery: created };

      const [existing] = yield* sql<ChannelDelivery>`
      SELECT ${fields} FROM xcode_workflow_v2_channel_deliveries
      WHERE channel = ${input.channel} AND chat = ${input.chat} AND dedupe_key = ${input.dedupeKey}
    `;
      if (!existing) {
        return yield* new PersistenceSqlError({ operation: "claimChannelDelivery" });
      }
      return { created: false, delivery: existing };
    },
    (effect) =>
      sql
        .withTransaction(effect)
        .pipe(
          Effect.mapError((cause) =>
            isPersistenceSqlError(cause)
              ? cause
              : toPersistenceSqlError("claimChannelDelivery")(cause),
          ),
        ),
  );

  const markInterrupted = Effect.fn("ChannelDeliveryStore.markInterrupted")(() =>
    sql`
      UPDATE xcode_workflow_v2_channel_deliveries SET status = 'uncertain' WHERE status = 'sending'
    `.pipe(
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("markChannelDeliveriesInterrupted")),
    ),
  );

  const listUncertain = Effect.fn("ChannelDeliveryStore.listUncertain")(() =>
    sql<ChannelDelivery>`
      SELECT ${fields} FROM xcode_workflow_v2_channel_deliveries
      WHERE status IN ('sending', 'uncertain', 'not_sent') AND status <> 'sending'
      ORDER BY sent_at, id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("listUncertainChannelDeliveries")),
    ),
  );

  const finish = Effect.fn("ChannelDeliveryStore.finish")(
    (
      input: DeliveryAttempt & {
        readonly status: FinishedAttemptStatus;
        readonly messageId?: string;
      },
    ) =>
      sql<{ id: string }>`
      UPDATE xcode_workflow_v2_channel_deliveries AS delivery
      SET status = ${input.status}, message_id = COALESCE(${input.messageId ?? null}, message_id),
        text = CASE WHEN ${input.status} IN ('sent', 'unknown', 'failed') THEN NULL ELSE text END
      WHERE id = ${input.id} AND temporary_id = ${input.temporaryId}
        AND (status IN ('sending', 'uncertain') OR (status = 'not_sent' AND ${input.status} = 'failed'))
        AND (
          ${input.messageId ?? null} IS NULL OR NOT EXISTS (
            SELECT 1 FROM xcode_workflow_v2_channel_deliveries AS claimed
            WHERE claimed.channel = delivery.channel AND claimed.chat = delivery.chat
              AND (
                (${input.messageId ?? null} = claimed.message_id AND claimed.id <> delivery.id)
                OR ${input.messageId ?? null} = claimed.previous_message_id
              )
          )
        )
      RETURNING id
    `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(toPersistenceSqlError("finishChannelDeliveryAttempt")),
      ),
  );

  const claimRetry = Effect.fn("ChannelDeliveryStore.claimRetry")(
    (
      input: DeliveryAttempt & {
        readonly newTemporaryId: string;
        readonly sentAt: number;
      },
    ) =>
      sql<ChannelDelivery>`
      UPDATE xcode_workflow_v2_channel_deliveries
      SET status = 'sending', attempt = 2, temporary_id = ${input.newTemporaryId},
        sent_at = ${input.sentAt}, previous_message_id = message_id, message_id = NULL
      WHERE id = ${input.id} AND temporary_id = ${input.temporaryId}
        AND status = 'not_sent' AND dedupe_key IS NOT NULL AND attempt = 1
        AND expires_at > ${input.sentAt}
      RETURNING ${fields}
    `.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.mapError(toPersistenceSqlError("claimChannelDeliveryRetry")),
      ),
  );

  const listClaimedMessageIds = Effect.fn("ChannelDeliveryStore.listClaimedMessageIds")(
    (input: DeliveryDestination) =>
      sql<{ messageId: string }>`
        SELECT message_id AS "messageId" FROM xcode_workflow_v2_channel_deliveries
        WHERE channel = ${input.channel} AND chat = ${input.chat} AND message_id IS NOT NULL
        UNION
        SELECT previous_message_id AS "messageId" FROM xcode_workflow_v2_channel_deliveries
        WHERE channel = ${input.channel} AND chat = ${input.chat} AND previous_message_id IS NOT NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.map((row) => row.messageId)),
        Effect.mapError(toPersistenceSqlError("listClaimedChannelMessageIds")),
      ),
  );

  return ChannelDeliveryStore.of({
    claim,
    markInterrupted,
    listUncertain,
    finish,
    claimRetry,
    listClaimedMessageIds,
  });
});

export const layer = Layer.effect(ChannelDeliveryStore, make);
