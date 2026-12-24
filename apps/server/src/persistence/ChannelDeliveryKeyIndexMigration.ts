import type { WorkflowFeatureMigration } from "./WorkflowFeatureSchema.ts";

const index = {
  type: "index",
  name: "xcode_workflow_v2_channel_deliveries_key_lookup_idx",
  sql: `CREATE INDEX xcode_workflow_v2_channel_deliveries_key_lookup_idx
    ON xcode_workflow_v2_channel_deliveries(chat, dedupe_key, sent_at, id)
    WHERE dedupe_key IS NOT NULL`,
} as const;

export const channelDeliveryKeyIndexMigration: WorkflowFeatureMigration = {
  id: 24,
  name: "ChannelDeliveryKeyIndex",
  statements: [index.sql],
  objects: [index],
};
