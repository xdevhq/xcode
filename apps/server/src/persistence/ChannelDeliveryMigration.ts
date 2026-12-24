import type { WorkflowFeatureMigration } from "./WorkflowFeatureSchema.ts";

const objects = [
  {
    type: "table",
    name: "xcode_workflow_v2_channel_deliveries",
    sql: `CREATE TABLE xcode_workflow_v2_channel_deliveries (
      id TEXT PRIMARY KEY NOT NULL,
      channel TEXT NOT NULL,
      chat TEXT NOT NULL,
      temporary_id TEXT NOT NULL,
      message_id TEXT,
      previous_message_id TEXT,
      text TEXT,
      reply_reference TEXT,
      dedupe_key TEXT,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      sent_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
  },
  {
    type: "index",
    name: "xcode_workflow_v2_channel_deliveries_dedupe_idx",
    sql: `CREATE UNIQUE INDEX xcode_workflow_v2_channel_deliveries_dedupe_idx
      ON xcode_workflow_v2_channel_deliveries(channel, chat, dedupe_key)
      WHERE dedupe_key IS NOT NULL`,
  },
  {
    type: "index",
    name: "xcode_workflow_v2_channel_deliveries_recovery_idx",
    sql: `CREATE INDEX xcode_workflow_v2_channel_deliveries_recovery_idx
      ON xcode_workflow_v2_channel_deliveries(sent_at)
      WHERE status IN ('sending', 'uncertain', 'not_sent')`,
  },
  {
    type: "index",
    name: "xcode_workflow_v2_channel_deliveries_message_idx",
    sql: `CREATE INDEX xcode_workflow_v2_channel_deliveries_message_idx
      ON xcode_workflow_v2_channel_deliveries(channel, chat, message_id)`,
  },
  {
    type: "index",
    name: "xcode_workflow_v2_channel_deliveries_replyable_idx",
    sql: `CREATE INDEX xcode_workflow_v2_channel_deliveries_replyable_idx
      ON xcode_workflow_v2_channel_deliveries(channel, expires_at)
      WHERE status = 'sent' AND reply_reference IS NOT NULL AND message_id IS NOT NULL`,
  },
  {
    type: "table",
    name: "xcode_workflow_v2_channel_replies",
    sql: `CREATE TABLE xcode_workflow_v2_channel_replies (
      channel TEXT NOT NULL,
      incoming_message_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL REFERENCES xcode_workflow_v2_channel_deliveries(id),
      outcome TEXT NOT NULL,
      PRIMARY KEY(channel, incoming_message_id)
    )`,
  },
] as const;

export const channelDeliveryMigration: WorkflowFeatureMigration = {
  id: 23,
  name: "ChannelDeliveries",
  statements: objects.map(({ sql }) => sql),
  objects,
};
