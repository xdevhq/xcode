import { getHarnessClient } from "@xcode/client-runtime/harness-clients";
import {
  type EnvironmentId,
  type ServerHarness,
  type UnifiedSettings,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@xcode/contracts";
import { reportsOwnUsageLimits } from "@xcode/shared/usageLimits";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { textDirection } from "../../textDirection";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { commandName, usageSourceTarget } from "./AddUsageLimitSourceDialog.logic";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const CLI_PROXY_NAME = "CLI Proxy";

export function UsageHarnessSettings({
  environmentId,
  environmentLabel,
  sources,
  limitMappings,
  harnesses,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  /** Null when the server predates usage limit mappings. */
  readonly limitMappings: UnifiedSettings["usageLimitMappings"] | null;
  readonly harnesses: readonly ServerHarness[];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [adding, setAdding] = useState<UsageLimitSourceConfig["kind"] | null>(null);
  const [editing, setEditing] = useState<UsageLimitSourceId | null>(null);
  const editingConfig = editing === null ? undefined : sources[editing];
  const entries = Object.entries(sources);

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-sources")}
        headerAction={
          !readOnly ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="xs" variant="outline" onClick={() => setAdding("cliproxy")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add hub</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => setAdding("http")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add HTTP source</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => setAdding("command")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add command source</T>
              </Button>
            </div>
          ) : null
        }
      >
        {limitMappings !== null ? (
          <UsageLimitMappingRows
            harnesses={harnesses}
            mappings={limitMappings}
            readOnly={readOnly}
            onChange={(instanceId, value) =>
              updateSettings({ usageLimitMappings: { [instanceId]: value } })
            }
          />
        ) : null}
        {entries.length === 0 ? (
          <SettingsRow title={gt`No usage sources configured.`} />
        ) : (
          entries.map(([id, source]) => {
            const kindLabel =
              source.kind === "http"
                ? gt`HTTP quota source`
                : source.kind === "command"
                  ? gt`Command source`
                  : CLI_PROXY_NAME;
            const target = usageSourceTarget(source);
            const label =
              source.label?.trim() ||
              (source.kind === "command" ? commandName(source.command ?? "") : target);
            return (
              <SettingsRow
                key={id}
                title={
                  <span dir={label === source.url ? undefined : textDirection(label)}>{label}</span>
                }
                description={
                  <span className="break-all">
                    {source.enabled ? kindLabel : gt`${{ name: kindLabel }} · Disabled`}
                    {label !== target ? ` · ${target}` : ""}
                  </span>
                }
                control={
                  !readOnly ? (
                    <div className="flex gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setEditing(UsageLimitSourceId.make(id))}
                      >
                        <T>Edit</T>
                      </Button>
                      <RemoveUsageProviderButton
                        label={label}
                        onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                      />
                    </div>
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      {editing !== null && editingConfig && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          existing={{ id: editing, config: editingConfig }}
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
      {adding && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          onOpenChange={(open) => {
            if (!open) setAdding(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function RemoveUsageProviderButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The saved connection and its credentials are removed from this environment.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

const UNMAPPED = "unmapped";

function driverLabel(driver: string): string {
  return getHarnessClient(driver)?.label ?? driver;
}

/** Universal harnesses run on another provider's login; this picks whose limits they show. */
function UsageLimitMappingRows({
  harnesses,
  mappings,
  readOnly,
  onChange,
}: {
  readonly harnesses: readonly ServerHarness[];
  readonly mappings: UnifiedSettings["usageLimitMappings"];
  readonly readOnly: boolean;
  readonly onChange: (instanceId: string, value: string | null) => void;
}) {
  const gt = useGT();
  const universalHarnesses = harnesses.filter(
    (harness) => harness.enabled && !reportsOwnUsageLimits(harness),
  );
  const targets = [
    ...new Set(harnesses.filter(reportsOwnUsageLimits).map((harness) => harness.driver)),
  ];
  const label = (value: string) =>
    value === UNMAPPED ? gt`Don't show limits` : driverLabel(value);
  return universalHarnesses.map((harness) => {
    const value = mappings[harness.instanceId] ?? UNMAPPED;
    const options = [
      UNMAPPED,
      ...targets,
      // A saved provider that is now disabled stays selectable rather than vanishing.
      ...(value === UNMAPPED || targets.some((target) => target === value) ? [] : [value]),
    ];
    const name = harness.displayName?.trim() || driverLabel(harness.driver);
    return (
      <SettingsRow
        key={harness.instanceId}
        title={gt`${{ name }} usage limits`}
        description={gt`Whose plan limits this harness shows in thread details.`}
        control={
          <Select
            value={value}
            disabled={readOnly}
            onValueChange={(next) => {
              if (typeof next !== "string" || next === value) return;
              onChange(harness.instanceId, next === UNMAPPED ? null : next);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`${{ name }} usage limits`}>
              <SelectValue>{(selected: string) => label(selected)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {options.map((option) => (
                <SelectItem key={option} value={option}>
                  {label(option)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    );
  });
}
