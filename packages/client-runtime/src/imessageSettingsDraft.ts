import {
  DEFAULT_EXTERNAL_NOTIFICATION_EVENTS,
  type ExternalNotificationEventType,
  type ImessageChat,
  type ServerSettings,
} from "@xcode/contracts";

export type ImessageSettings = NonNullable<
  NonNullable<ServerSettings["notificationChannels"]>["imessage"]
>;
export type ImessageRecipient = ImessageSettings["recipients"][number];
export type ImessageAgentAccess = ImessageSettings["agentAccess"];

export const MAX_IMESSAGE_RECIPIENTS = 100;

export const EMPTY_IMESSAGE_SETTINGS: ImessageSettings = {
  url: "",
  account: "",
  enabled: false,
  agentAccess: "off",
  recipients: [],
};

export function imessageSettingsPatch(draft: ImessageSettings) {
  const { url, account, enabled, agentAccess, recipients, revision, apiKey, signingSecret } = draft;
  return {
    patch: {
      notificationChannels: {
        imessage: {
          url: url.trim(),
          account: account.trim(),
          enabled,
          agentAccess,
          recipients: recipients.map((recipient) =>
            recipient.allowedReplySenders === undefined
              ? recipient
              : {
                  ...recipient,
                  allowedReplySenders: [
                    ...new Set(
                      recipient.allowedReplySenders
                        .map((address) => address.trim())
                        .filter(Boolean),
                    ),
                  ],
                },
          ),
          ...(revision === undefined ? {} : { revision }),
          ...(apiKey?.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(signingSecret?.trim() ? { signingSecret: signingSecret.trim() } : {}),
        },
      },
    },
  };
}

export function imessageChatDetails(chat: ImessageChat): string {
  return chat.participants
    .map(({ address, displayName }) => (displayName ? `${displayName} (${address})` : address))
    .join(" · ");
}

export function imessageChatLabel(chat: ImessageChat): string {
  return chat.displayName || imessageChatDetails(chat) || chat.id;
}

export function imessageRecipientForChat(chat: ImessageChat): ImessageRecipient {
  return {
    chatId: chat.id,
    label: imessageChatLabel(chat).slice(0, 512),
    enabled: false,
    events: DEFAULT_EXTERNAL_NOTIFICATION_EVENTS,
  };
}

export function toggleImessageRecipientEvent(
  recipient: ImessageRecipient,
  event: ExternalNotificationEventType,
): ImessageRecipient {
  return {
    ...recipient,
    events: recipient.events.includes(event)
      ? recipient.events.filter((current) => current !== event)
      : [...recipient.events, event],
  };
}
