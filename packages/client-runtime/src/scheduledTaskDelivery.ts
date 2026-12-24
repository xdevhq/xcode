import type { ScheduledTaskUpsertInput, ServerSettings } from "@xcode/contracts";

export function scheduledTaskDeliveryPatch(
  selectedChatId: string | null | undefined,
  savedChatId: string | undefined,
): Pick<ScheduledTaskUpsertInput, "deliverTo"> {
  if (selectedChatId === undefined || selectedChatId === (savedChatId ?? null)) return {};
  return {
    deliverTo: selectedChatId ? { channel: "imessage", chatId: selectedChatId } : null,
  };
}

const NO_RECIPIENTS: readonly { readonly chatId: string; readonly label: string }[] = [];

export function scheduledTaskImessageRecipients(settings: ServerSettings | null | undefined) {
  const recipients = settings?.notificationChannels?.imessage?.recipients;
  if (!recipients?.length) return NO_RECIPIENTS;
  const counts = new Map<string, number>();
  for (const recipient of recipients) {
    counts.set(recipient.label, (counts.get(recipient.label) ?? 0) + 1);
  }
  return recipients.map(({ chatId, label }) => ({
    chatId,
    label: counts.get(label) === 1 ? label : `${label} · ${chatId}`,
  }));
}
