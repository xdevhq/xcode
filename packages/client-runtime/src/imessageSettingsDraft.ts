import {
  DEFAULT_EXTERNAL_NOTIFICATION_EVENTS,
  type ExternalNotificationEventType,
  type ImessageChat,
  type ProjectId,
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

/** The reply senders typed so far, as they will be saved. */
export const imessageReplySenders = (recipient: ImessageRecipient): readonly string[] => [
  ...new Set(
    (recipient.allowedReplySenders ?? []).map((address) => address.trim()).filter(Boolean),
  ),
];

export function toggleImessageApprovalSender(
  recipient: ImessageRecipient,
  address: string,
): ImessageRecipient {
  const current = recipient.approvalSenders ?? [];
  return {
    ...recipient,
    approvalSenders: current.includes(address)
      ? current.filter((sender) => sender !== address)
      : [...current, address],
  };
}

function savedRecipient(recipient: ImessageRecipient): ImessageRecipient {
  if (recipient.allowedReplySenders === undefined) return recipient;
  const allowedReplySenders = imessageReplySenders(recipient);
  return {
    ...recipient,
    allowedReplySenders,
    // Someone no longer allowed to reply must not keep approval for when they are added back.
    ...(recipient.approvalSenders === undefined
      ? {}
      : {
          approvalSenders: allowedReplySenders.filter((address) =>
            recipient.approvalSenders?.includes(address),
          ),
        }),
  };
}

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
          recipients: recipients.map(savedRecipient),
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

interface AlertProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly archivedAt?: string | null | undefined;
}

export function imessageAlertProjectOptions(
  projects: ReadonlyArray<AlertProject>,
  selected: ReadonlyArray<ProjectId>,
) {
  const visible = projects.filter(
    ({ id, archivedAt }) => archivedAt == null || selected.includes(id),
  );
  const visibleIds = new Set(visible.map(({ id }) => id));
  return [
    ...visible,
    ...selected.filter((id) => !visibleIds.has(id)).map((id) => ({ id, title: id })),
  ];
}

export function toggleImessageRecipientProject(
  recipient: ImessageRecipient,
  projectId: ProjectId,
): ImessageRecipient {
  const selected = recipient.projectIds ?? [];
  return {
    ...recipient,
    projectIds: selected.includes(projectId)
      ? selected.filter((id) => id !== projectId)
      : [...selected, projectId],
  };
}
