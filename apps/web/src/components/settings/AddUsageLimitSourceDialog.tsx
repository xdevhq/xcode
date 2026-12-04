import type {
  EnvironmentId,
  SecretReference,
  UnifiedSettings,
  UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@xcode/contracts";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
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
import { Textarea } from "../ui/textarea";
import {
  parseCommandArgs,
  sameArgs,
  sourceIdFromCommand,
  sourceIdFromUrl,
} from "./AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { Label } from "../ui/label";

/**
 * Send the management key once to server secret storage; settings retain only a redaction marker.
 * Editing keeps a saved key only while the address stays the same: the server drops a saved key
 * sent to a new URL or program, so a changed address needs the key entered again.
 */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  kind: addKind = "cliproxy",
  existing,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: UsageLimitSourceConfig["kind"];
  readonly existing?: { readonly id: UsageLimitSourceId; readonly config: UsageLimitSourceConfig };
  readonly sources: UnifiedSettings["usageLimitSources"];
}) {
  const gt = useGT();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const kind = existing?.config.kind ?? addKind;
  const savedKey = existing?.config.managementKey;
  const hasSavedKey = savedKey !== undefined && savedKey !== "";
  const [label, setLabel] = useState(existing?.config.label ?? "");
  const [url, setUrl] = useState(existing?.config.url ?? "");
  const [command, setCommand] = useState(existing?.config.command ?? "");
  const [args, setArgs] = useState((existing?.config.args ?? []).join("\n"));
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>("");
  const [keyValid, setKeyValid] = useState(true);
  const typedKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  const trimmedUrl = url.trim();
  const trimmedCommand = command.trim();
  const sameAddress =
    existing !== undefined &&
    (existing.config.kind === "command"
      ? trimmedCommand === (existing.config.command ?? "") &&
        sameArgs(parseCommandArgs(args), existing.config.args ?? [])
      : trimmedUrl === (existing.config.url ?? ""));
  const keepsSavedKey = hasSavedKey && sameAddress;
  const managementKey = typedKey === "" && keepsSavedKey ? savedKey : typedKey;
  const http = kind === "http";
  const commandSource = kind === "command";
  const endpoint = URL.parse(trimmedUrl);
  const canSave =
    keyValid &&
    (commandSource
      ? trimmedCommand.length > 0
      : http
        ? endpoint !== null &&
          /^https?:$/.test(endpoint.protocol) &&
          !endpoint.username &&
          !endpoint.password
        : trimmedUrl.length > 0 && managementKey !== "");

  const reset = () => {
    setLabel(existing?.config.label ?? "");
    setUrl(existing?.config.url ?? "");
    setCommand(existing?.config.command ?? "");
    setArgs((existing?.config.args ?? []).join("\n"));
    setKeyDraft("");
    setKeyValid(true);
  };

  const save = () => {
    if (!canSave) return;
    const id =
      existing?.id ??
      (commandSource
        ? sourceIdFromCommand(trimmedCommand, sources)
        : sourceIdFromUrl(trimmedUrl, sources, http ? "http" : "cliproxy"));
    const parsedArgs = parseCommandArgs(args);
    updateSettings({
      usageLimitSources: {
        [id]: {
          kind,
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(commandSource
            ? { command: trimmedCommand, ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}) }
            : { url: trimmedUrl }),
          managementKey,
          enabled: existing?.config.enabled ?? true,
        },
      },
    });
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {existing ? (
              <T>Edit usage source</T>
            ) : commandSource ? (
              <T>Add a command source</T>
            ) : http ? (
              <T>Add an HTTP quota source</T>
            ) : (
              <T>Add a CLIProxyAPI hub</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {commandSource ? (
              <T>
                Run a program on <Var>{environmentLabel}</Var> that prints usage as JSON. It runs
                without a shell and has 10 seconds to finish.
              </T>
            ) : http ? (
              <T>
                Read quotas from an endpoint on <Var>{environmentLabel}</Var>.
              </T>
            ) : (
              <T>
                Show the quota of every Codex, Claude, and Grok account the hub pools, next to the
                harnesses on <Var>{environmentLabel}</Var>. The key stays on that server.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {commandSource ? (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="usage-source-command">
                    <T>Program</T>
                  </Label>
                  <Input
                    id="usage-source-command"
                    placeholder="/usr/local/bin/openrouter-usage"
                    value={command}
                    onChange={(event) => setCommand(event.target.value)}
                    autoFocus
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="usage-source-args">
                    <T>Arguments, one per line (optional)</T>
                  </Label>
                  <Textarea
                    id="usage-source-args"
                    value={args}
                    onChange={(event) => setArgs(event.target.value)}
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
                  placeholder="https://hub.example.ts.net:8318"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  autoFocus
                />
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-key">
                {commandSource ? (
                  <T>Token (optional)</T>
                ) : http ? (
                  <T>Bearer token (optional)</T>
                ) : (
                  <T>Management key</T>
                )}
              </Label>
              <SecretSourceInput
                id="usage-source-key"
                aria-label={
                  commandSource
                    ? gt("Token (optional)")
                    : http
                      ? gt("Bearer token (optional)")
                      : gt("Management key")
                }
                configured={keepsSavedKey && typeof savedKey === "string"}
                value={keyDraft}
                sources={secretSources}
                environmentId={environmentId}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
              />
              {commandSource ? (
                <p className="text-xs text-muted-foreground">
                  <T>The program reads it from XCODE_USAGE_SOURCE_TOKEN.</T>
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">
                <T>Label (optional)</T>
              </Label>
              <Input
                id="usage-source-label"
                placeholder={
                  commandSource
                    ? gt("Defaults to the program name")
                    : gt("Defaults to the hub's host name")
                }
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {existing ? <T>Save</T> : http || commandSource ? <T>Add source</T> : <T>Add hub</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
