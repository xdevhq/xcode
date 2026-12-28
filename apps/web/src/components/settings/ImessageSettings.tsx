import { RegistryContext, useAtomValue } from "@effect/atom-react";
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
  type ImessageSettings as Settings,
} from "@xcode/client-runtime/imessage-settings-draft";
import { runAtomCommand } from "@xcode/client-runtime/state/runtime";
import {
  DEFAULT_EXTERNAL_NOTIFICATION_EVENTS,
  type EnvironmentId,
  type ImessageChat,
} from "@xcode/contracts";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { imessageEnvironment as commands } from "../../state/imessage";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function ImessageSettings() {
  const { environment } = useSettingsScope();
  const gt = useGT();
  return (
    <SettingsSection id="imessage-notifications" title="iMessage">
      {environment?.connection.phase === "connected" && environment.serverConfig !== null ? (
        <ImessageSettingsEditor
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : (
        <SettingsRow title={gt`Connect an environment to configure iMessage.`} />
      )}
    </SettingsSection>
  );
}

function ImessageSettingsEditor({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [pending, setPending] = useState(false);
  const [query, setQuery] = useState("");
  const [chats, setChats] = useState<readonly ImessageChat[] | null>(null);
  const [webhook, setWebhook] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: () => setStatus(gt`Could not copy the webhook URL.`),
  });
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
  const locked = settings === null || !canSave || pending;
  const connected = Boolean(saved?.url && saved.account && saved.apiKeyConfigured);
  const accessLabels = {
    off: gt`Off`,
    saved: gt`Saved recipients`,
    any: gt`Any existing chat`,
  };
  const failed = gt`The action could not be confirmed. Check the iMessage settings and try again.`;

  function edit(change: Partial<Settings>) {
    setDraft({ ...value, ...change });
    setStatus(null);
  }

  function changeRecipient(next: ImessageRecipient) {
    edit({
      recipients: value.recipients.map((recipient) =>
        recipient.chatId === next.chatId ? next : recipient,
      ),
    });
  }

  async function save() {
    setPending(true);
    const result = await runAtomCommand(
      registry,
      commands.updateSettings,
      { environmentId, input },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Success") {
      setDraft(null);
      setWebhook(null);
      setChats(null);
      setStatus(gt`Saved.`);
    } else {
      setStatus(failed);
    }
  }

  async function search() {
    setPending(true);
    setChats(null);
    setStatus(null);
    const result = await runAtomCommand(
      registry,
      commands.searchImessageChats,
      { environmentId, input: { query: query.trim() } },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Success") setChats(result.value.chats);
    else setStatus(failed);
  }

  async function test() {
    setPending(true);
    setStatus(null);
    const result = await runAtomCommand(
      registry,
      commands.testImessageChannel,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    setPending(false);
    setStatus(
      result._tag !== "Success"
        ? failed
        : result.value.webhookVerified
          ? gt`Connection and webhook verified.`
          : gt`Connection verified. The webhook has not sent a signed event yet.`,
    );
  }

  async function readWebhook(rotate: boolean) {
    if (
      rotate &&
      !(await requestConfirmDialog(
        gt`The current URL will stop accepting events. Update it in imsg-relay after rotating.`,
        { variant: "destructive" },
      ))
    )
      return;
    setPending(true);
    setStatus(null);
    const result = await runAtomCommand(
      registry,
      commands.imessageWebhookUrl,
      { environmentId, input: { rotate } },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Success") setWebhook(result.value.url);
    else setStatus(failed);
  }

  const channelLabel = gt`Enable iMessage`;
  const accessLabel = gt`Agent access`;
  const recipientLabel = gt`Saved recipients`;
  const searchLabel = gt`Chat name or participant`;
  const webhookLabel = gt`Webhook URL`;

  return (
    <>
      <SettingsRow
        title={channelLabel}
        control={
          <Switch
            aria-label={channelLabel}
            checked={value.enabled}
            disabled={locked}
            onCheckedChange={(enabled) => edit({ enabled })}
          />
        }
      />
      <div className="grid gap-3 p-3 sm:grid-cols-2">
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
      </div>
      <SettingsRow
        title={accessLabel}
        control={
          <Select
            value={value.agentAccess}
            disabled={locked}
            onValueChange={(agentAccess) => {
              if (agentAccess !== null) edit({ agentAccess });
            }}
          >
            <SelectTrigger aria-label={accessLabel}>
              <SelectValue>{accessLabels[value.agentAccess]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="off">{accessLabels.off}</SelectItem>
              <SelectItem value="saved">{accessLabels.saved}</SelectItem>
              <SelectItem value="any">{accessLabels.any}</SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <div className="grid gap-3 border-t p-3">
        <h3 className="text-sm font-medium">{recipientLabel}</h3>
        {value.recipients.map((recipient) => (
          <RecipientRow
            key={recipient.chatId}
            recipient={recipient}
            projects={projects}
            disabled={locked}
            onChange={changeRecipient}
            onRemove={() =>
              edit({
                recipients: value.recipients.filter(({ chatId }) => chatId !== recipient.chatId),
              })
            }
          />
        ))}
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!locked && canSearch && connected && query.trim()) void search();
          }}
        >
          <Input
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            maxLength={256}
            disabled={locked || !canSearch || !connected}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setChats(null);
            }}
          />
          <Button
            size="sm"
            variant="outline"
            type="submit"
            disabled={locked || !canSearch || !connected || !query.trim()}
          >{gt`Find chats`}</Button>
        </form>
        {chats?.length === 0 ? (
          <div className="text-sm text-muted-foreground">{gt`No matching chats.`}</div>
        ) : null}
        {chats?.map((chat) => {
          const alreadySaved = value.recipients.some(({ chatId }) => chatId === chat.id);
          return (
            <div
              key={chat.id}
              className="flex items-center justify-between gap-3 rounded-lg border p-2"
            >
              <div className="min-w-0">
                <div dir="auto" className="break-words text-sm font-medium">
                  {imessageChatLabel(chat)}
                </div>
                {chat.displayName ? (
                  <div dir="auto" className="break-words text-xs text-muted-foreground">
                    {imessageChatDetails(chat)}
                  </div>
                ) : null}
                <div className="break-all font-mono text-xs text-muted-foreground">{chat.id}</div>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  locked || alreadySaved || value.recipients.length >= MAX_IMESSAGE_RECIPIENTS
                }
                onClick={() =>
                  edit({ recipients: [...value.recipients, imessageRecipientForChat(chat)] })
                }
              >
                {alreadySaved ? gt`Added` : gt`Add`}
              </Button>
            </div>
          );
        })}
      </div>
      <div className="grid gap-2 border-t p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={
              locked ||
              draft === null ||
              (value.enabled && (!value.url.trim() || !value.account.trim()))
            }
            onClick={() => void save()}
          >{gt`Save`}</Button>
          {draft !== null ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setDraft(null);
                setStatus(null);
              }}
            >{gt`Discard changes`}</Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={pending || draft !== null || !connected || !canTest}
            onClick={() => void test()}
          >{gt`Test connection`}</Button>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || draft !== null || saved === undefined || !canReadWebhook}
            onClick={() => (webhook ? setWebhook(null) : void readWebhook(false))}
          >
            {webhook ? gt`Hide webhook URL` : gt`Show webhook URL`}
          </Button>
        </div>
        {webhook && canReadWebhook ? (
          <div className="flex flex-wrap gap-2">
            <Input aria-label={webhookLabel} value={webhook} readOnly />
            <Button size="sm" variant="outline" onClick={() => copyToClipboard(webhook, undefined)}>
              {isCopied ? gt`Copied` : gt`Copy`}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={pending || draft !== null}
              onClick={() => void readWebhook(true)}
            >{gt`Rotate webhook URL`}</Button>
          </div>
        ) : null}
        {status ? (
          <div role="status" className="text-sm text-muted-foreground">
            {status}
          </div>
        ) : null}
      </div>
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
    <label className="grid gap-1 text-sm">
      {label}
      <Input
        type={secret ? "password" : "text"}
        autoComplete={secret ? "new-password" : "off"}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </label>
  );
}

function RecipientRow({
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
  const selected = recipient.projectIds ?? [];
  const projectOptions = imessageAlertProjectOptions(projects, selected);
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
    <div className="grid gap-2 rounded-lg border p-2">
      <div className="flex items-center gap-2">
        <div dir="auto" className="min-w-0 flex-1 break-words text-sm font-medium">
          {recipient.label}
        </div>
        <Switch
          aria-label={gt`Automatic alerts for ${{ name: recipient.label }}`}
          checked={recipient.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => onChange({ ...recipient, enabled })}
        />
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={onRemove}
        >{gt`Remove`}</Button>
      </div>
      <SettingsField
        label={gt`Additional reply senders (comma-separated addresses)`}
        disabled={disabled}
        value={recipient.allowedReplySenders?.join(",") ?? ""}
        onChange={(addresses) =>
          onChange({ ...recipient, allowedReplySenders: addresses.split(",") })
        }
      />
      {imessageReplySenders(recipient).map((address) => (
        <label key={address} className="flex items-center gap-1.5 text-sm">
          <Checkbox
            checked={recipient.approvalSenders?.includes(address) ?? false}
            disabled={disabled}
            onCheckedChange={() => onChange(toggleImessageApprovalSender(recipient, address))}
          />
          {gt`${{ address }} can approve permission requests`}
        </label>
      ))}
      <p className="text-xs text-muted-foreground">
        {gt`The sending Apple account can reply and approve by default. Anyone you add can instruct the agent with the thread’s permissions. Let someone approve only if you trust them to allow any action.`}
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {DEFAULT_EXTERNAL_NOTIFICATION_EVENTS.map((event) => (
          <label key={event} className="flex items-center gap-1.5 text-sm">
            <Checkbox
              checked={recipient.events.includes(event)}
              disabled={disabled}
              onCheckedChange={() => onChange(toggleImessageRecipientEvent(recipient, event))}
            />
            {labels[event]}
          </label>
        ))}
        <label className="flex items-center gap-1.5 text-sm">
          <Checkbox
            checked={recipient.repoMergeAlerts ?? false}
            disabled={disabled}
            onCheckedChange={(repoMergeAlerts) => onChange({ ...recipient, repoMergeAlerts })}
          />
          {gt`Merged pull request`}
        </label>
      </div>
      <details className="border-t pt-2 text-sm">
        <summary className="cursor-pointer text-muted-foreground">
          {gt`Alert projects`} ·{" "}
          {selected.length === 0 ? gt`All projects` : gt`${{ count: selected.length }} selected`}
        </summary>
        <div className="mt-2 grid gap-2">
          {projectOptions.length === 0 ? (
            <p className="text-muted-foreground">{gt`No projects available.`}</p>
          ) : (
            <>
              <label className="flex items-center gap-1.5">
                <Checkbox
                  checked={selected.length === 0}
                  disabled={disabled || selected.length === 0}
                  onCheckedChange={() => onChange({ ...recipient, projectIds: [] })}
                />
                {gt`All projects`}
              </label>
              <div className="grid max-h-52 gap-1.5 overflow-auto">
                {projectOptions.map(({ id, title }) => (
                  <label key={id} className="flex items-center gap-1.5">
                    <Checkbox
                      checked={selected.includes(id)}
                      disabled={disabled}
                      onCheckedChange={() =>
                        onChange(toggleImessageRecipientProject(recipient, id))
                      }
                    />
                    <span dir="auto" className="break-all">
                      {title}
                    </span>
                  </label>
                ))}
              </div>
            </>
          )}
        </div>
      </details>
    </div>
  );
}
