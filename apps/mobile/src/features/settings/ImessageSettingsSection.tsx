import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_IMESSAGE_SETTINGS,
  MAX_IMESSAGE_RECIPIENTS,
  imessageAlertProjectOptions,
  imessageChatDetails,
  imessageChatLabel,
  imessageRecipientForChat,
  imessageSettingsPatch,
  imessageReplySenders,
  toggleImessageApprovalSender,
  toggleImessageRecipientEvent,
  toggleImessageRecipientProject,
  type ImessageRecipient,
  type ImessageSettings,
} from "@xcode/client-runtime/imessage-settings-draft";
import { runAtomCommand } from "@xcode/client-runtime/state/runtime";
import {
  DEFAULT_EXTERNAL_NOTIFICATION_EVENTS,
  type EnvironmentId,
  type ImessageChat,
} from "@xcode/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { confirm } from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Notice } from "../../components/ui/Notice";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { imessageEnvironment as commands } from "../../state/imessage";
import { serverEnvironment } from "../../state/server";
import { createExclusiveOperation } from "./exclusiveOperation";

export function ImessageSettingsSection({
  environmentId,
  online,
}: {
  readonly environmentId: EnvironmentId;
  readonly online: boolean;
}) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [draft, setDraft] = useState<ImessageSettings | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [operation] = useState(() => createExclusiveOperation(setPending));
  const [query, setQuery] = useState("");
  const [chats, setChats] = useState<readonly ImessageChat[] | null>(null);
  const [webhook, setWebhook] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const saved = settings?.notificationChannels?.imessage;
  const value = draft ?? saved ?? EMPTY_IMESSAGE_SETTINGS;
  const input = imessageSettingsPatch(value);
  const canSave = useAtomValue(commands.updateSettings.permissionAtom(environmentId, input));
  const canSearch = useAtomValue(
    commands.searchImessageChats.permissionAtom(environmentId, { query }),
  );
  const canTest = useAtomValue(commands.testImessageChannel.permissionAtom(environmentId, {}));
  const canReadWebhook = useAtomValue(
    commands.imessageWebhookUrl.permissionAtom(environmentId, { rotate: false }),
  );
  const locked = settings === null || !canSave || !online || pending !== null;
  const connected = Boolean(saved?.url && saved.account && saved.apiKeyConfigured);
  const accessLabels = {
    off: gt`Off`,
    saved: gt`Saved recipients`,
    any: gt`Any existing chat`,
  };
  const failed = gt`The action could not be confirmed. Check the iMessage settings and try again.`;

  function edit(change: Partial<ImessageSettings>) {
    setDraft({ ...value, ...change });
    setStatus(null);
  }

  async function save() {
    const attempt = await operation.run("save", () =>
      runAtomCommand(
        appAtomRegistry,
        commands.updateSettings,
        { environmentId, input },
        { reportFailure: false },
      ),
    );
    if (!attempt.started) return;
    if (attempt.value._tag === "Success") {
      setDraft(null);
      setWebhook(null);
      setChats(null);
      setStatus(gt`Saved.`);
    } else {
      setStatus(failed);
    }
  }

  async function search() {
    const attempt = await operation.run("search", () =>
      runAtomCommand(
        appAtomRegistry,
        commands.searchImessageChats,
        { environmentId, input: { query: query.trim() } },
        { reportFailure: false },
      ),
    );
    if (!attempt.started) return;
    setStatus(null);
    if (attempt.value._tag === "Success") setChats(attempt.value.value.chats);
    else {
      setChats(null);
      setStatus(failed);
    }
  }

  async function test() {
    const attempt = await operation.run("test", () =>
      runAtomCommand(
        appAtomRegistry,
        commands.testImessageChannel,
        { environmentId, input: {} },
        { reportFailure: false },
      ),
    );
    if (!attempt.started) return;
    setStatus(
      attempt.value._tag !== "Success"
        ? failed
        : attempt.value.value.webhookVerified
          ? gt`Connection and webhook verified.`
          : gt`Connection verified. The webhook has not sent a signed event yet.`,
    );
  }

  async function readWebhook(rotate: boolean) {
    const attempt = await operation.run("webhook", () =>
      runAtomCommand(
        appAtomRegistry,
        commands.imessageWebhookUrl,
        { environmentId, input: { rotate } },
        { reportFailure: false },
      ),
    );
    if (!attempt.started) return;
    if (attempt.value._tag === "Success") {
      setWebhook(attempt.value.value.url);
      setStatus(null);
    } else {
      setStatus(failed);
    }
  }

  return (
    <>
      <ListSection title="iMessage" separated>
        <ListToggleRow
          label={gt`Enable iMessage`}
          disabled={locked}
          value={value.enabled}
          onValueChange={(enabled) => edit({ enabled })}
        />
        <SettingsField
          label={gt`imsg-relay URL`}
          disabled={locked}
          value={value.url}
          onChange={(url) => edit({ url })}
        />
        <SettingsField
          label={gt`Apple account`}
          disabled={locked}
          value={value.account}
          onChange={(account) => edit({ account })}
        />
        <SettingsField
          label={gt`API key`}
          secret
          disabled={locked}
          value={draft?.apiKey ?? ""}
          onChange={(apiKey) => edit({ apiKey })}
          {...(saved?.apiKeyConfigured ? { placeholder: gt`Saved. Leave blank to keep it.` } : {})}
        />
        <SettingsField
          label={gt`Webhook signing secret`}
          secret
          disabled={locked}
          value={draft?.signingSecret ?? ""}
          onChange={(signingSecret) => edit({ signingSecret })}
          {...(saved?.signingSecretConfigured
            ? { placeholder: gt`Saved. Leave blank to keep it.` }
            : {})}
        />
      </ListSection>
      <ListSection title={gt`Agent access`} separated>
        {(["off", "saved", "any"] as const).map((mode) => (
          <ListChoiceRow
            key={mode}
            label={accessLabels[mode]}
            selected={value.agentAccess === mode}
            disabled={locked}
            onPress={() => edit({ agentAccess: mode })}
          />
        ))}
      </ListSection>
      {value.recipients.map((recipient) => (
        <RecipientSection
          key={recipient.chatId}
          recipient={recipient}
          projects={projects}
          disabled={locked}
          onChange={(next) =>
            edit({
              recipients: value.recipients.map((current) =>
                current.chatId === next.chatId ? next : current,
              ),
            })
          }
          onRemove={() =>
            edit({
              recipients: value.recipients.filter(({ chatId }) => chatId !== recipient.chatId),
            })
          }
        />
      ))}
      <ListSection title={gt`Find chats`} separated>
        <SettingsField
          label={gt`Chat name or participant`}
          disabled={locked || !canSearch || !connected}
          value={query}
          onChange={(next) => {
            setQuery(next);
            setChats(null);
          }}
        />
        <ListActionRow
          label={gt`Find chats`}
          loading={pending === "search"}
          disabled={locked || !canSearch || !connected || !query.trim()}
          onPress={() => void search()}
        />
        {chats?.length === 0 ? (
          <Text className="px-4 py-2 text-foreground-muted">{gt`No matching chats.`}</Text>
        ) : null}
        {chats?.map((chat) => (
          <ListActionRow
            key={chat.id}
            label={imessageChatLabel(chat)}
            description={
              chat.displayName
                ? [imessageChatDetails(chat), chat.id].filter(Boolean).join("\n")
                : chat.id
            }
            disabled={
              locked ||
              value.recipients.length >= MAX_IMESSAGE_RECIPIENTS ||
              value.recipients.some(({ chatId }) => chatId === chat.id)
            }
            onPress={() =>
              edit({ recipients: [...value.recipients, imessageRecipientForChat(chat)] })
            }
          />
        ))}
      </ListSection>
      <ListSection separated>
        <ListActionRow
          label={gt`Save`}
          loading={pending === "save"}
          disabled={
            locked ||
            draft === null ||
            (value.enabled && (!value.url.trim() || !value.account.trim()))
          }
          onPress={() => void save()}
        />
        {draft !== null ? (
          <ListActionRow
            label={gt`Discard changes`}
            disabled={pending !== null}
            onPress={() => {
              setDraft(null);
              setStatus(null);
            }}
          />
        ) : null}
        <ListActionRow
          label={gt`Test connection`}
          loading={pending === "test"}
          disabled={!online || pending !== null || draft !== null || !connected || !canTest}
          onPress={() => void test()}
        />
        <ListActionRow
          label={webhook ? gt`Hide webhook URL` : gt`Show webhook URL`}
          loading={pending === "webhook"}
          disabled={
            !online || pending !== null || draft !== null || saved === undefined || !canReadWebhook
          }
          onPress={() => (webhook ? setWebhook(null) : void readWebhook(false))}
        />
        {webhook && canReadWebhook && online ? (
          <>
            <Text selectable className="px-4 py-2 text-foreground">
              {webhook}
            </Text>
            <ListActionRow
              label={gt`Copy`}
              onPress={async () => {
                const copied = await tryCopyTextWithHaptic(webhook, { target: "webhook URL" });
                setStatus(copied ? gt`Copied` : gt`Could not copy the webhook URL.`);
              }}
            />
            <ListActionRow
              label={gt`Rotate webhook URL`}
              disabled={pending !== null || draft !== null}
              onPress={() =>
                void confirm({
                  title: gt`Rotate webhook URL?`,
                  message: gt`The current URL will stop accepting events. Update it in imsg-relay after rotating.`,
                  confirmText: gt`Rotate`,
                  destructive: true,
                  onConfirm: () => void readWebhook(true),
                })
              }
            />
          </>
        ) : null}
      </ListSection>
      {status ? <Notice icon="info.circle" message={status} /> : null}
    </>
  );
}

function SettingsField({
  label,
  disabled,
  value,
  onChange,
  secret = false,
  placeholder,
}: {
  readonly label: string;
  readonly disabled: boolean;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly secret?: boolean;
  readonly placeholder?: string;
}) {
  return (
    <View className="px-4 pt-2.5">
      <Text textRole="footnote" className="text-foreground-muted">
        {label}
      </Text>
      <AppTextInput
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry={secret}
        editable={!disabled}
        placeholder={placeholder}
        value={value}
        onChangeText={onChange}
        className="min-h-11 border-0 bg-transparent px-0 pb-2.5 pt-0 text-base text-foreground"
      />
    </View>
  );
}

function RecipientSection({
  recipient,
  projects,
  disabled,
  onChange,
  onRemove,
}: {
  readonly recipient: ImessageRecipient;
  readonly projects: ReturnType<typeof useProjects>;
  readonly disabled: boolean;
  readonly onChange: (recipient: ImessageRecipient) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const [projectsExpanded, setProjectsExpanded] = useState(false);
  const selected = recipient.projectIds ?? [];
  const projectOptions = projectsExpanded ? imessageAlertProjectOptions(projects, selected) : [];
  const labels = {
    completion: gt`Completed`,
    failure: gt`Failed`,
    cancelled: gt`Cancelled`,
    update: gt`Updated`,
    unknown: gt`Unknown outcome`,
    "needs-input": gt`Needs input`,
    "needs-approval": gt`Needs approval`,
    "work-attention": gt`Project work needs attention`,
  };
  return (
    <ListSection
      title={recipient.label}
      footer={gt`The sending Apple account can reply and approve by default. Anyone you add can instruct the agent with the thread’s permissions. Let someone approve only if you trust them to allow any action.`}
      separated
    >
      <SettingsField
        label={gt`Additional reply senders (comma-separated addresses)`}
        disabled={disabled}
        value={recipient.allowedReplySenders?.join(",") ?? ""}
        onChange={(addresses) =>
          onChange({ ...recipient, allowedReplySenders: addresses.split(",") })
        }
      />
      {imessageReplySenders(recipient).map((address) => (
        <ListToggleRow
          key={address}
          label={gt`${{ address }} can approve permission requests`}
          value={recipient.approvalSenders?.includes(address) ?? false}
          disabled={disabled}
          onValueChange={() => onChange(toggleImessageApprovalSender(recipient, address))}
        />
      ))}
      <ListToggleRow
        label={gt`Automatic alerts for ${{ name: recipient.label }}`}
        value={recipient.enabled}
        disabled={disabled}
        onValueChange={(enabled) => onChange({ ...recipient, enabled })}
      />
      {DEFAULT_EXTERNAL_NOTIFICATION_EVENTS.map((event) => (
        <ListToggleRow
          key={event}
          label={labels[event]}
          value={recipient.events.includes(event)}
          disabled={disabled}
          onValueChange={() => onChange(toggleImessageRecipientEvent(recipient, event))}
        />
      ))}
      <ListToggleRow
        label={gt`Merged pull request`}
        value={recipient.repoMergeAlerts ?? false}
        disabled={disabled}
        onValueChange={(repoMergeAlerts) => onChange({ ...recipient, repoMergeAlerts })}
      />
      <ListActionRow
        label={gt`Alert projects`}
        description={
          selected.length === 0 ? gt`All projects` : gt`${{ count: selected.length }} selected`
        }
        onPress={() => setProjectsExpanded((expanded) => !expanded)}
      />
      {projectsExpanded ? (
        projectOptions.length === 0 ? (
          <Text className="px-4 py-2 text-foreground-muted">{gt`No projects available.`}</Text>
        ) : (
          <>
            <ListToggleRow
              label={gt`All projects`}
              value={selected.length === 0}
              disabled={disabled || selected.length === 0}
              onValueChange={() => onChange({ ...recipient, projectIds: [] })}
            />
            {projectOptions.map(({ id, title }) => (
              <ListToggleRow
                key={id}
                label={title}
                value={selected.includes(id)}
                disabled={disabled}
                onValueChange={() => onChange(toggleImessageRecipientProject(recipient, id))}
              />
            ))}
          </>
        )
      ) : null}
      <ListActionRow label={gt`Remove`} tone="danger" disabled={disabled} onPress={onRemove} />
    </ListSection>
  );
}
