import { type MessageResolver } from "../../i18n/messages";
import {
  isHarnessSwitchFixed,
  managedHarnessEnableDenial,
  harnessInstanceName,
  readHarnessConfigText,
  withHarnessEnabled,
} from "@xcode/client-runtime/harness-instance-settings";
import {
  getHarnessInstanceSummary,
  installedHarnessVersion,
  harnessStatusTone,
} from "@xcode/client-runtime/harness-status";
import {
  hasHarnessCompatibilityWarning,
  harnessVersionState,
} from "@xcode/client-runtime/harness-update";
import type { EnvironmentId } from "@xcode/contracts/baseSchemas";
import type { HarnessInstanceConfig } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { resolveHarnessInstanceEnabled } from "@xcode/contracts/settings";
import { T, useGT } from "gt-react";
import { CheckIcon, DownloadIcon, LayersIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { normalizeHarnessAccentColor } from "../../harnessInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { HarnessInstanceIcon } from "../chat/HarnessInstanceIcon";
import { ManagedControl } from "../ManagedPolicy";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SettingResetButton } from "./settingsLayout";

export interface ProjectOverrideControl {
  readonly overridden: boolean;
  readonly mixed: boolean;
  readonly effectiveEnabled: boolean;
  readonly disabled: boolean;
  /** Why this environment cannot take a choice for the project. */
  readonly denial: string | undefined;
  readonly onChange: (next: boolean) => void;
  readonly onReset: () => void;
}

/** What the harness list and the open harness both say about it. */
export function harnessInstanceView(
  {
    instance,
    harness,
    projectOverride,
    isUpdateDispatching,
  }: {
    readonly instance: HarnessInstanceConfig;
    readonly harness: ServerHarness | undefined;
    readonly projectOverride:
      | Pick<ProjectOverrideControl, "effectiveEnabled" | "mixed">
      | undefined;
    readonly isUpdateDispatching: boolean;
  },
  resolve: MessageResolver,
) {
  const switchedOn = projectOverride?.effectiveEnabled ?? resolveHarnessInstanceEnabled(instance);
  // On in some of a project's checkouts still runs there, so its status shows.
  const enabled = switchedOn || projectOverride?.mixed === true;
  return {
    name: harnessInstanceName(instance),
    switchedOn,
    enabled,
    tone: harnessStatusTone(harness, enabled),
    summary: getHarnessInstanceSummary(harness, enabled, resolve),
    versionLabel: installedHarnessVersion(harness),
    version: harnessVersionState(harness, { enabled, dispatching: isUpdateDispatching }, resolve),
    hasCompatibilityWarning: enabled && hasHarnessCompatibilityWarning(harness),
  };
}

export function HarnessTitleIcon({ instance }: { readonly instance: HarnessInstanceConfig }) {
  const accentColor = normalizeHarnessAccentColor(instance.accentColor);
  const local = readHarnessConfigText(instance.config, "source") === "local";
  return (
    <HarnessInstanceIcon
      driverKind={instance.driver}
      displayName={harnessInstanceName(instance)}
      accentColor={accentColor}
      acpRegistryAgentId={
        local ? undefined : (readHarnessConfigText(instance.config, "agentId") ?? undefined)
      }
      acpRegistryIconUrl={
        local ? undefined : (readHarnessConfigText(instance.config, "registryIconUrl") ?? undefined)
      }
      showBadge={Boolean(accentColor)}
      className="h-5 min-w-5"
      size="compact"
      iconClassName="size-4 text-foreground/80"
    />
  );
}

export function HarnessUpdateButton({
  label,
  tooltip,
  isUpdating,
  onRun,
}: {
  readonly label: string;
  readonly tooltip?: string | undefined;
  readonly isUpdating: boolean;
  readonly onRun: () => void;
}) {
  const gt = useGT();
  const button = (
    <Button
      type="button"
      size="xs"
      variant="outline"
      aria-busy={isUpdating}
      disabled={isUpdating}
      onClick={onRun}
    >
      {isUpdating ? <Spinner /> : <DownloadIcon />}
      {isUpdating ? gt`Updating` : label}
    </Button>
  );
  return tooltip === undefined || isUpdating ? (
    button
  ) : (
    <SharedTooltipTrigger render={button} label={tooltip} />
  );
}

function ProjectOverrideInheritance({
  projectEnabled,
  deviceEnabled,
}: {
  /** Null when the project's checkouts disagree. */
  readonly projectEnabled: boolean | null;
  readonly deviceEnabled: boolean;
}) {
  const gt = useGT();
  const layers = [
    {
      key: "project",
      label: gt({ context: "settings layer" })`Project`,
      enabled: projectEnabled,
      effective: true,
    },
    {
      key: "device",
      label: gt({ context: "settings layer" })`Device`,
      enabled: deviceEnabled,
      effective: false,
    },
  ];
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`Overridden for this project. Show where this value comes from`}
              />
            }
          />
        }
        label={
          <>
            <T>Overridden for this project</T>
          </>
        }
      >
        <LayersIcon className="size-3 text-primary" />
      </SharedTooltipTrigger>
      <PopoverPopup align="end" width="md" padding="none">
        <ol role="list" className="px-3 py-2.5 text-sm">
          {layers.map((layer) => (
            <li
              key={layer.key}
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                layer.effective && "bg-foreground/[0.06]",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.label}
              </span>
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  layer.effective ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.enabled === null
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : layer.enabled
                    ? gt({ context: "setting state" })`On`
                    : gt({ context: "setting state" })`Off`}
                {layer.effective ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                ) : (
                  <span aria-hidden className="size-3.5 shrink-0" />
                )}
              </span>
            </li>
          ))}
        </ol>
      </PopoverPopup>
    </Popover>
  );
}

/** Turns the harness on or off, for the selected project when there is one. */
export function HarnessEnableControl({
  environmentId,
  instance,
  projectOverride,
  readOnly,
  onUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly instance: HarnessInstanceConfig;
  readonly projectOverride: ProjectOverrideControl | undefined;
  readonly readOnly: boolean;
  readonly onUpdate: (next: HarnessInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const denial = managedHarnessEnableDenial(useManagedPolicy(environmentId), instance.driver);
  const name = harnessInstanceName(instance);
  const deviceEnabled = resolveHarnessInstanceEnabled(instance);
  const switchedOn = projectOverride?.effectiveEnabled ?? deviceEnabled;
  const mixed = projectOverride?.mixed === true;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {projectOverride?.overridden ? (
        <span className="flex items-center">
          <ProjectOverrideInheritance
            projectEnabled={mixed ? null : switchedOn}
            deviceEnabled={deviceEnabled}
          />
          <SettingResetButton
            ariaLabel={gt`Reset ${{ harness: name }} enablement to default`}
            tooltip={gt`Reset to the device setting`}
            disabled={projectOverride.disabled}
            onClick={projectOverride.onReset}
          />
        </span>
      ) : null}
      {/* The policy refuses switching it on; switching it off stays the user's call. */}
      <ManagedControl
        reason={projectOverride?.denial ?? (switchedOn || mixed ? undefined : denial)}
      >
        <Switch
          checked={switchedOn}
          mixed={mixed}
          disabled={
            isHarnessSwitchFixed(instance.driver) ||
            (projectOverride ? projectOverride.disabled : readOnly)
          }
          onCheckedChange={(checked) => {
            const next = checked && denial === undefined;
            if (projectOverride) projectOverride.onChange(next);
            else void onUpdate(withHarnessEnabled(instance, next));
          }}
          aria-label={gt`Enable ${{ harness: name }}`}
        />
      </ManagedControl>
    </span>
  );
}
