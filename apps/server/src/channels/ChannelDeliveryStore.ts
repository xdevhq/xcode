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
  readonly preserveDestination?: boolean;
}

type FinishedAttemptStatus = "uncertain" | "sent" | "not_sent" | "unknown" | "failed";

export interface ChannelDelivery extends Omit<ClaimDelivery, "text" | "preserveDestination"> {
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

export interface ReplyableDelivery {
  readonly id: string;
  readonly chat: string;
  readonly messageId: string;
  readonly replyReference: string;
  readonly sentAt: number;
  readonly expiresAt: number;
}

interface ReplyReceiptKey {
  readonly channel: string;
  readonly incomingMessageId: string;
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
    readonly findKeyed: (
      chat: string,
      dedupeKey: string,
    ) => Effect.Effect<ChannelDelivery | null, PersistenceSqlError>;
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
    readonly findReplyable: (
      input: DeliveryDestination & { readonly messageId: string; readonly now: number },
    ) => Effect.Effect<ReplyableDelivery | null, PersistenceSqlError>;
    readonly listReplyable: (input: {
      readonly channel: string;
      readonly now: number;
    }) => Effect.Effect<ReadonlyArray<ReplyableDelivery>, PersistenceSqlError>;
    readonly hasPendingSend: (
      input: DeliveryDestination & { readonly now: number },
    ) => Effect.Effect<boolean, PersistenceSqlError>;
    readonly readReplyOutcome: (
      input: ReplyReceiptKey,
    ) => Effect.Effect<string | null, PersistenceSqlError>;
    readonly recordReplyOutcome: (
      input: ReplyReceiptKey & { readonly deliveryId: string; readonly outcome: string },
    ) => Effect.Effect<string, PersistenceSqlError>;
  }
>()("xcode/channels/ChannelDeliveryStore") {}

const isPersistenceSqlError = Schema.is(PersistenceSqlError);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fields = sql`id, channel, chat, temporary_id AS "temporaryId", message_id AS "messageId",
    previous_message_id AS "previousMessageId", text, reply_reference AS "replyReference",
    dedupe_key AS "dedupeKey", status, attempt, sent_at AS "sentAt", expires_at AS "expiresAt"`;

  const findKeyed = Effect.fn("ChannelDeliveryStore.findKeyed")((chat: string, dedupeKey: string) =>
    sql<ChannelDelivery>`
      SELECT ${fields} FROM xcode_workflow_v2_channel_deliveries
      WHERE chat = ${chat} AND dedupe_key = ${dedupeKey}
      ORDER BY sent_at, id LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(toPersistenceSqlError("findKeyedChannelDelivery")),
    ),
  );

  const claim = Effect.fn("ChannelDeliveryStore.claim")(
    function* (input: ClaimDelivery) {
      if (input.preserveDestination && input.dedupeKey !== null) {
        const delivery = yield* findKeyed(input.chat, input.dedupeKey);
        if (delivery !== null) return { created: false, delivery };
      }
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

  const replyFields = sql`id, chat, message_id AS "messageId", reply_reference AS "replyReference",
    sent_at AS "sentAt", expires_at AS "expiresAt"`;
  const replyable = sql`status = 'sent' AND reply_reference IS NOT NULL AND message_id IS NOT NULL`;

  const findReplyable = Effect.fn("ChannelDeliveryStore.findReplyable")(
    (input: DeliveryDestination & { readonly messageId: string; readonly now: number }) =>
      sql<ReplyableDelivery>`
        SELECT ${replyFields} FROM xcode_workflow_v2_channel_deliveries
        WHERE channel = ${input.channel} AND chat = ${input.chat} AND message_id = ${input.messageId}
          AND ${replyable} AND expires_at > ${input.now}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0] ?? null),
        Effect.mapError(toPersistenceSqlError("findReplyableChannelDelivery")),
      ),
  );

  const listReplyable = Effect.fn("ChannelDeliveryStore.listReplyable")(
    (input: { readonly channel: string; readonly now: number }) =>
      sql<ReplyableDelivery>`
        SELECT ${replyFields} FROM xcode_workflow_v2_channel_deliveries
        WHERE channel = ${input.channel} AND ${replyable} AND expires_at > ${input.now}
        ORDER BY sent_at, id
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(toPersistenceSqlError("listReplyableChannelDeliveries")),
      ),
  );

  const hasPendingSend = Effect.fn("ChannelDeliveryStore.hasPendingSend")(
    (input: DeliveryDestination & { readonly now: number }) =>
      sql<{ id: string }>`
        SELECT id FROM xcode_workflow_v2_channel_deliveries
        WHERE channel = ${input.channel} AND chat = ${input.chat} AND status = 'sending'
          AND reply_reference IS NOT NULL AND expires_at > ${input.now}
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(toPersistenceSqlError("findPendingChannelSend")),
      ),
  );

  const readReplyOutcome = Effect.fn("ChannelDeliveryStore.readReplyOutcome")(
    (input: ReplyReceiptKey) =>
      sql<{ outcome: string }>`
        SELECT outcome FROM xcode_workflow_v2_channel_replies
        WHERE channel = ${input.channel} AND incoming_message_id = ${input.incomingMessageId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0]?.outcome ?? null),
        Effect.mapError(toPersistenceSqlError("readChannelReplyOutcome")),
      ),
  );

  const recordReplyOutcome = Effect.fn("ChannelDeliveryStore.recordReplyOutcome")(function* (
    input: ReplyReceiptKey & { readonly deliveryId: string; readonly outcome: string },
  ) {
    const [row] = yield* sql<{ outcome: string }>`
      INSERT INTO xcode_workflow_v2_channel_replies AS receipt
        (channel, incoming_message_id, delivery_id, outcome)
      VALUES (${input.channel}, ${input.incomingMessageId}, ${input.deliveryId}, ${input.outcome})
      ON CONFLICT (channel, incoming_message_id) DO UPDATE SET outcome = receipt.outcome
      RETURNING outcome
    `.pipe(Effect.mapError(toPersistenceSqlError("recordChannelReplyOutcome")));
    if (!row) return yield* new PersistenceSqlError({ operation: "recordChannelReplyOutcome" });
    return row.outcome;
  });

  return ChannelDeliveryStore.of({
    claim,
    findKeyed,
    markInterrupted,
    listUncertain,
    finish,
    claimRetry,
    listClaimedMessageIds,
    findReplyable,
    listReplyable,
    hasPendingSend,
    readReplyOutcome,
    recordReplyOutcome,
  });
});

export const layer = Layer.effect(ChannelDeliveryStore, make);
