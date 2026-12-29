import {
  parseCommandArgs,
  usageSourceAddressProblem,
  usageSourceAddressTaken,
  usageSourceId,
  type UsageSourceKind,
  usageSourceKeyNote,
  usageSourceKeyProblem,
  usageSourceName,
  usageSourceSecret,
  usageSourceUrlProblem,
  usageSourceWithAddress,
} from "@xcode/client-runtime/usage-sources";
import {
  type EnvironmentId,
  isSecretReference,
  type SecretReference,
  type UnifiedSettings,
  type UsageLimitSourceConfig,
  type UsageLimitSourceId,
} from "@xcode/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { FieldProblem, useSaveEnvironmentSettings } from "./SettingsItemRow";

/** What the dialog is open for: a new source of a kind, or a saved one. */
export interface UsageSourceTarget {
  readonly kind: UsageSourceKind;
  readonly saved: {
    readonly id: UsageLimitSourceId;
    readonly source: UsageLimitSourceConfig;
  } | null;
}

/**
 * Adds or edits a usage source. The key goes once to the environment's secret storage; settings
 * keep only a redaction marker.
 */
export function UsageLimitSourceDialog({
  target: { kind, saved },
  environmentId,
  environmentLabel,
  sources,
  onClose,
}: {
  readonly target: UsageSourceTarget;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const saveSettings = useSaveEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const [label, setLabel] = useState(saved?.source.label ?? "");
  const [urlDraft, setUrlDraft] = useState(saved?.source.url ?? "");
  const [commandDraft, setCommandDraft] = useState(saved?.source.command ?? "");
  const [argsDraft, setArgsDraft] = useState((saved?.source.args ?? []).join("\n"));
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(
    isSecretReference(saved?.source.managementKey) ? saved.source.managementKey : "",
  );
  const [keyValid, setKeyValid] = useState(true);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);

  const http = kind === "http";
  const runsProgram = kind === "command";
  const url = urlDraft.trim();
  const args = parseCommandArgs(argsDraft);
  const address = runsProgram
    ? { kind, command: commandDraft.trim(), ...(args.length > 0 ? { args } : {}) }
    : { kind, url };
  // The live entry: another client can change or remove it while this is open.
  const current =
    saved !== null && Object.hasOwn(sources, saved.id) ? sources[saved.id] : undefined;
  const removed = saved !== null && !saving && current === undefined;
  const key = usageSourceSecret(
    current,
    address,
    typeof keyDraft === "string" ? keyDraft.trim() : keyDraft,
  );
  const duplicate = usageSourceWithAddress(sources, address, saved?.id);
  const addressProblem =
    usageSourceAddressProblem(address, m) ??
    (duplicate ? usageSourceAddressTaken(duplicate, m) : null);
  const keyProblem = !keyValid
    ? gt`Enter a valid secret reference.`
    : usageSourceKeyProblem(kind, key, m);

  const save = async () => {
    setAttempted(true);
    if (saving || removed || addressProblem !== null || keyProblem !== null) return;
    const source: UsageLimitSourceConfig = {
      ...address,
      ...(label.trim() ? { label: label.trim() } : {}),
      managementKey: key.value,
      enabled: current?.enabled ?? true,
    };
    setSaving(true);
    const done = await saveSettings({
      usageLimitSources: { [saved?.id ?? usageSourceId(address, sources)]: source },
    });
    setSaving(false);
    if (!done) return;
    onClose();
    const name = usageSourceName(source);
    toastManager.add({
      type: "success",
      title: saved === null ? gt`Added ${{ name }}` : gt`Saved ${{ name }}`,
      ...(saved === null ? { description: gt`Its limits show in Usage → Limits.` } : {}),
    });
  };

  const keyLabel = runsProgram
    ? gt`Token (optional)`
    : http
      ? gt`Bearer token (optional)`
      : gt`Management key`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {saved !== null
              ? gt`Edit ${{ name: usageSourceName(saved.source) }}`
              : runsProgram
                ? gt`Add a command source`
                : http
                  ? gt`Add an HTTP quota source`
                  : gt`Add a CLIProxyAPI hub`}
          </DialogTitle>
          <DialogDescription>
            {runsProgram ? (
              <T>
                Shows the limits a program prints as JSON. <Var>{environmentLabel}</Var> runs it
                without a shell, for up to 10 seconds, and stores the token.
              </T>
            ) : http ? (
              <T>
                Shows the limits an endpoint reports. <Var>{environmentLabel}</Var> reads it and
                stores the token.
              </T>
            ) : (
              <T>
                Shows the limits of every Codex, Claude, and Grok account the hub pools.{" "}
                <Var>{environmentLabel}</Var> reads it and stores the key.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            noValidate
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <fieldset disabled={saving} className="contents">
              {runsProgram ? (
                <>
                  <div className="grid gap-1.5">
                    <Label htmlFor="usage-source-command">
                      <T>Program</T>
                    </Label>
                    <Input
                      id="usage-source-command"
                      dir="ltr"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="/usr/local/bin/openrouter-usage"
                      value={commandDraft}
                      aria-invalid={attempted && addressProblem !== null}
                      onChange={(event) => setCommandDraft(event.target.value)}
                      autoFocus
                    />
                    <FieldProblem>{attempted ? addressProblem : null}</FieldProblem>
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="usage-source-args">
                      <T>Arguments, one per line (optional)</T>
                    </Label>
                    <Textarea
                      id="usage-source-args"
                      dir="ltr"
                      spellCheck={false}
                      value={argsDraft}
                      onChange={(event) => setArgsDraft(event.target.value)}
                    />
                  </div>
                </>
              ) : (
                <div className="grid gap-1.5">
                  <Label htmlFor="usage-source-url">
                    {http ? <T>Endpoint URL</T> : <T>Hub URL</T>}
                  </Label>
                  <Input
                    id="usage-source-url"
                    dir="ltr"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      http ? "https://example.com/quota.json" : "https://hub.example.ts.net:8318"
                    }
                    value={urlDraft}
                    aria-invalid={attempted && addressProblem !== null}
                    onChange={(event) => setUrlDraft(event.target.value)}
                    autoFocus
                  />
                  <FieldProblem>{attempted ? addressProblem : null}</FieldProblem>
                </div>
              )}
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-key">{keyLabel}</Label>
                <SecretSourceInput
                  id="usage-source-key"
                  aria-label={keyLabel}
                  aria-invalid={attempted && keyProblem !== null}
                  value={keyDraft}
                  configured={key.stored}
                  sources={secretSources}
                  environmentId={environmentId}
                  onChange={(event) => setKeyDraft(event.target.value)}
                  onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                  onValidityChange={setKeyValid}
                />
                {attempted && keyProblem !== null ? (
                  <FieldProblem>{keyProblem}</FieldProblem>
                ) : key.leftBehind && keyDraft === "" ? (
                  <p className="text-xs text-muted-foreground">{usageSourceKeyNote(kind, m)}</p>
                ) : runsProgram ? (
                  <p className="text-xs text-muted-foreground">
                    <T>The program reads it from XCODE_USAGE_SOURCE_TOKEN.</T>
                  </p>
                ) : null}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-label">
                  <T>Name (optional)</T>
                </Label>
                <Input
                  id="usage-source-label"
                  placeholder={
                    runsProgram
                      ? commandDraft.trim()
                        ? usageSourceName(address)
                        : gt`If empty, uses the program name`
                      : usageSourceUrlProblem(url) === null
                        ? usageSourceName(address)
                        : gt`If empty, uses the host name`
                  }
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>
              <FieldProblem>
                {removed ? gt`This usage source no longer exists.` : null}
              </FieldProblem>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="ghost" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} aria-busy={saving} disabled={saving || removed}>
            {saving ? <Spinner /> : null}
            {saved === null
              ? saving
                ? gt`Adding`
                : gt`Add source`
              : saving
                ? gt`Saving`
                : gt`Save`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
