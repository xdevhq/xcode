import * as Schema from "effect/Schema";
import {
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ExternalNotificationEventType } from "./externalNotifications.ts";

export const NOTIFICATION_CHANNEL_HOOK_PREFIX = "ch-";
export const IMESSAGE_WEBHOOK_HOOK_ID = `${NOTIFICATION_CHANNEL_HOOK_PREFIX}imessage`;

const SenderAddresses = Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512))).check(
  Schema.isMaxLength(100),
);

export const ImessageNotificationRecipient = Schema.Struct({
  chatId: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  enabled: Schema.Boolean,
  events: Schema.Array(ExternalNotificationEventType),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  repoMergeAlerts: Schema.optionalKey(Schema.Boolean),
  allowedReplySenders: Schema.optionalKey(SenderAddresses),
  /** Reply senders who may also answer permission requests. The sending account always may. */
  approvalSenders: Schema.optionalKey(SenderAddresses),
});
export type ImessageNotificationRecipient = typeof ImessageNotificationRecipient.Type;

const ImessageRelayUrl = TrimmedString.check(
  Schema.makeFilter(
    (value) => {
      if (value === "") return true;
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    },
    { message: "Enter an HTTP or HTTPS relay URL without credentials, query or fragment." },
  ),
);

const channelFields = {
  url: ImessageRelayUrl,
  apiKey: Schema.optionalKey(Schema.String),
  account: TrimmedString.check(Schema.isMaxLength(512)),
  signingSecret: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean,
  agentAccess: Schema.Literals(["off", "saved", "any"]),
  recipients: Schema.Array(ImessageNotificationRecipient).check(
    Schema.isMaxLength(100),
    Schema.makeFilter(
      (recipients) => new Set(recipients.map(({ chatId }) => chatId)).size === recipients.length,
      { message: "Each chat can only be saved once." },
    ),
  ),
  revision: Schema.optionalKey(Schema.String),
};

export const ImessageNotificationChannel = Schema.Struct({
  ...channelFields,
  webhookToken: Schema.optionalKey(Schema.String),
  apiKeyConfigured: Schema.optionalKey(Schema.Boolean),
  signingSecretConfigured: Schema.optionalKey(Schema.Boolean),
});
export type ImessageNotificationChannel = typeof ImessageNotificationChannel.Type;

export const NotificationChannels = Schema.Struct({
  imessage: Schema.optionalKey(ImessageNotificationChannel),
});
export type NotificationChannels = typeof NotificationChannels.Type;

export const NotificationChannelsPatch = Schema.Struct({
  imessage: Schema.optionalKey(Schema.Struct(channelFields)),
});

export class ChannelServiceError extends Schema.TaggedError<ChannelServiceError>()(
  "ChannelServiceError",
  { message: Schema.String },
) {}

const ImessageChatParticipant = Schema.Struct({
  address: Schema.String,
  displayName: Schema.optionalKey(Schema.String),
});

export const ImessageChat = Schema.Struct({
  id: Schema.String,
  displayName: Schema.optionalKey(Schema.String),
  isGroup: Schema.Boolean,
  participants: Schema.Array(ImessageChatParticipant),
});
export type ImessageChat = typeof ImessageChat.Type;

export const ThreadChannelReplyReference = Schema.Struct({
  kind: Schema.Literal("thread"),
  threadId: ThreadId,
  requestId: Schema.optionalKey(Schema.NullOr(RuntimeRequestId)),
  /** The message showed the request itself, so a reply may approve it. */
  showsRequest: Schema.optionalKey(Schema.Literal(true)),
});
