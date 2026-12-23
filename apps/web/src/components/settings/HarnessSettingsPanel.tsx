import { SettingsGroup } from "./SettingsGroup";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  AuthSettingsWriteScope,
  AuthHarnessesManageScope,
  AuthOrchestrationReadScope,
} from "@xcode/contracts";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { connectionErrorText, connectionStatusTitle } from "@xcode/client-runtime/connection";
import {
  errorDisplayMessage,
  safeErrorLogAttributes,
  thrownErrorMessage,
} from "@xcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type AcpRegistryUrlAuthAction,
  HARNESS_DISPLAY_NAMES,
  HarnessDriverKind,
  type ProjectId,
  type HarnessInstanceConfig,
  type HarnessInstanceId,
  type ServerHarness,
  resolveEnvironmentMachineKind,
  resolveProjectHarnessInstanceEnabled,
  resolveHarnessInstanceEnabled,
} from "@xcode/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@xcode/contracts/settings";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@xcode/shared/backgroundActivitySettings";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { useContext, useRef, useState, type ReactNode } from "react";
import { getMessages, msg, plural, T, useGT, useMessages, Var } from "gt-react";
import { type MessageResolver } from "../../i18n/messages";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  useEnvironmentSettings,
  usePersistEnvironmentHarnessInstanceMutation,
  useUpdateEnvironmentSettings,
  useUpdateEnvironmentModelPreferences,
  useToggleEnvironmentModelFavorite,
} from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { cn } from "../../lib/utils";
import { resolveAppModelSelectionState } from "../../modelSelection";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
import {
  EMPTY_SERVER_HARNESSES,
  latestHarnessCheckedAt,
  harnessLastCheckedAtAtom,
  harnessManualRefreshStampAtom,
  harnessesIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import {
  ConnectionStatusDot,
  connectionPhaseDotClassName,
  connectionPhasePingClassName,
} from "../ConnectionStatusDot";
import {
  isHarnessSettingsUpdateCandidate,
  isHarnessUpdateActive,
  type HarnessSettingsUpdateCandidate,
} from "../HarnessUpdateLaunchNotification.logic";
import { HarnessUpdatesAction } from "../HarnessUpdatesAction";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddHarnessInstanceDialog } from "./AddHarnessInstanceDialog";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ExpandableText } from "./ExpandableText";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { HarnessInstanceCard } from "./HarnessInstanceCard";
import { useSecretSources } from "./SecretSourceInput";
import { TextGeneratorsSettings } from "./TextGeneratorsSettings";
import { UsageHarnessSettings } from "./UsageHarnessSettings";
import { HarnessSetupSection, readAntigravityAuthMethod } from "./HarnessSetupSection";
import { HarnessAuthenticationSection } from "./HarnessAuthenticationSection";
import { CodexSetupSection, CodexManagedRuntimeFields } from "./CodexSetupSection";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import { getHarnessReinstallCommand } from "./harnessStatus";
import { harnessClients } from "./harnessDriverMeta";
import { useSearchableSetting } from "./settingsSearch";
import { CompactIdleThreadsRow } from "./SettingsPanels";
import {
  backgroundActivityOverrideSettings,
  buildHarnessInstanceUpdatePatch,
  durationToSeconds,
  HARNESS_HEALTH_INTERVAL_STEP_SECONDS,
} from "./SettingsPanels.logic";
import {
  PolicyTooltip,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import {
  buildHarnessEnvironmentOptions,
  buildHarnessInstanceOverridePatch,
  classifyHarnessEnvironmentAccess,
  compareHarnessEnvironmentBaseOrder,
  isHarnessSettingsEnvironmentAvailable,
  harnessInstanceFieldsDropped,
  type HarnessEnvironmentAccess,
  type HarnessOperateAccess,
  resolveRemoteOperateAccess,
  resolveSelectedHarnessEnvironmentId,
} from "./HarnessSettingsPanel.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function harnessInstanceName(instance: HarnessInstanceConfig): string {
  return (
    instance.displayName?.trim() ||
    harnessClients.get(instance.driver)?.label ||
    String(instance.driver)
  );
}

async function confirmHarnessInstanceRemoval(question: string, consequence = ""): Promise<boolean> {
  const message = `${question}\n${(await getMessages())(msg("Its saved settings, including any custom binary path, will be removed."))}${consequence}`;
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(message, { variant: "destructive" }),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

function modelListChanges(current: ReadonlyArray<string>, next: ReadonlyArray<string>) {
  const currentSet = new Set(current);
  const nextSet = new Set(next.map((model) => model.trim()).filter(Boolean));
  return [...new Set([...currentSet, ...nextSet])]
    .filter((model) => currentSet.has(model) !== nextSet.has(model))
    .map((model) => ({ model, selected: nextSet.has(model) }));
}

function harnessConfigString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

const HARNESS_SETTINGS = harnessClients.definitions.map((definition) => ({
  harness: definition.driverKind,
  hasDefaultInstance: definition.hasDefaultInstance !== false,
}));

function configuredBinaryPath(config: unknown): string {
  if (config === null || typeof config !== "object" || !("binaryPath" in config)) return "";
  return typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
}

// Subscribe only in the label so checkedAt updates and manual refreshes do not rerender the panel.
function HarnessLastChecked({ environmentId }: { environmentId: EnvironmentId }) {
  const lastCheckedAt = useAtomValue(harnessLastCheckedAtAtom(environmentId));
  const lastCheckedRelative = useRelativeTimeState(lastCheckedAt);
  const gt = useGT();

  if (lastCheckedRelative.status === "missing") {
    return null;
  }

  if (lastCheckedRelative.status === "invalid") {
    return (
      <span>
        <T>Checked unavailable</T>
      </span>
    );
  }

  return (
    <span>
      {lastCheckedRelative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          Checked{" "}
          <span className="font-mono tabular-nums">
            <Var>{lastCheckedRelative.value}</Var>
          </span>{" "}
          ago
        </T>
      ) : (
        gt`Checked ${{ time: lastCheckedRelative.value }}`
      )}
    </span>
  );
}

function harnessEnvironmentDetail(
  environment: EnvironmentPresentation,
  resolve: MessageResolver,
): string {
  if (environment.entry.target._tag === "PrimaryConnectionTarget")
    return resolve(msg("Primary device"));
  if (environment.relayManaged) return resolve(msg("Relay"));
  if (environment.entry.target._tag === "SshConnectionTarget") return "SSH";
  if (isDesktopLocalConnectionTarget(environment.entry.target)) return resolve(msg("Local device"));
  return environment.displayUrl ?? resolve(msg("Remote device"));
}

const harnessCardHeightClassName =
  "@min-[48rem]/providers:h-[min(44rem,calc(100dvh-11rem))] @min-[48rem]/providers:min-h-[32rem]";

function HarnessSettingsPlaceholder({
  deviceTabs,
  icon,
  title,
  description,
  children,
}: {
  readonly deviceTabs?: ReactNode;
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsSection {...searchableSetting("harnesses")} variant="plain">
      {deviceTabs ? (
        <div className="flex min-h-11 min-w-0 items-center px-3 sm:px-4">{deviceTabs}</div>
      ) : null}
      <SettingsGroup
        divided={false}
        className={cn(
          harnessCardHeightClassName,
          "scrollbar-gutter-both flex overflow-x-hidden overflow-y-auto",
        )}
      >
        <Empty>
          <EmptyMedia variant="icon">{icon}</EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{title}</EmptyTitle>
            <EmptyDescription>{description}</EmptyDescription>
          </EmptyHeader>
          {children ? <EmptyContent className="max-w-xl">{children}</EmptyContent> : null}
        </Empty>
      </SettingsGroup>
    </SettingsSection>
  );
}

function EnvironmentUnavailablePlaceholder({
  environment,
  access,
  deviceTabs,
}: {
  readonly environment: EnvironmentPresentation;
  readonly access: Exclude<HarnessEnvironmentAccess, { kind: "editable" | "read-only" }>;
  readonly deviceTabs?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const isLoading = access.kind === "loading";
  const title = isLoading
    ? gt`Loading provider settings`
    : access.kind === "error"
      ? gt`Could not connect to this device`
      : gt`Harness settings are unavailable`;
  const description = isLoading
    ? access.reason === "permissions"
      ? gt`Checking what this session is allowed to change.`
      : gt`Waiting for ${{ environment: environment.label }}'s configuration.`
    : connectionStatusTitle(environment.connection, m);
  const error = isLoading ? null : connectionErrorText(environment.connection, m);
  // Wedged devices can remain here indefinitely; a spinner would continuously repaint.
  return (
    <HarnessSettingsPlaceholder
      deviceTabs={deviceTabs}
      icon={
        <EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(environment.serverConfig)} />
      }
      title={title}
      description={description}
    >
      {error ? (
        <ExpandableText
          key={environment.environmentId}
          text={error}
          className="w-full text-left font-mono text-xs leading-relaxed text-muted-foreground"
        />
      ) : null}
    </HarnessSettingsPlaceholder>
  );
}

interface HarnessSettingsTarget {
  readonly environmentId?: EnvironmentId;
  readonly instanceId?: HarnessInstanceId;
  readonly scoped?: boolean;
  readonly environmentIds?: readonly EnvironmentId[];
  readonly projectIds?: readonly ProjectId[];
}

export function HarnessSettingsPanel(target: HarnessSettingsTarget) {
  return (
    <SettingsPageContainer className="@container/providers gap-8">
      <HarnessSettingsPanelContent
        key={`${target.environmentId ?? ""}:${target.instanceId ?? ""}`}
        {...target}
      />
    </SettingsPageContainer>
  );
}

function HarnessSettingsPanelContent(target: HarnessSettingsTarget) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { environments, isReady } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const searchTargetId = useSettingsSearchTargetId();
  const options = buildHarnessEnvironmentOptions(
    environments,
    primaryEnvironmentId,
    target.environmentIds,
  );
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(
    target.environmentId ?? primaryEnvironmentId,
  );
  const targetEnvironmentMissing =
    target.environmentId !== undefined &&
    selectedEnvironmentId === target.environmentId &&
    !options.some((environment) => environment.environmentId === target.environmentId);
  const effectiveEnvironmentId =
    target.scoped || targetEnvironmentMissing
      ? target.environmentId
      : resolveSelectedHarnessEnvironmentId(options, selectedEnvironmentId, primaryEnvironmentId);
  const selectedEnvironment =
    options.find((environment) => environment.environmentId === effectiveEnvironmentId) ?? null;
  const selectedEnvironmentCanRenderSettings =
    selectedEnvironment !== null &&
    isHarnessSettingsEnvironmentAvailable({
      connectionPhase: selectedEnvironment.connection.phase,
      hasServerConfig: selectedEnvironment.serverConfig !== null,
    });
  const searchableEnvironmentId = options
    .filter((environment) =>
      isHarnessSettingsEnvironmentAvailable({
        connectionPhase: environment.connection.phase,
        hasServerConfig: environment.serverConfig !== null,
      }),
    )
    .toSorted((left, right) =>
      compareHarnessEnvironmentBaseOrder(left, right, primaryEnvironmentId),
    )[0]?.environmentId;
  let searchRedirectEnvironmentId: EnvironmentId | undefined;
  {
    if (
      !target.scoped &&
      (searchTargetId === searchableSetting("harness-health-check-interval").id ||
        searchTargetId === searchableSetting("harness-auto-update").id ||
        searchTargetId === searchableSetting("usage-sources").id) &&
      !selectedEnvironmentCanRenderSettings &&
      searchableEnvironmentId !== undefined
    ) {
      searchRedirectEnvironmentId = searchableEnvironmentId;
    }
  }
  if (
    searchRedirectEnvironmentId !== undefined &&
    searchRedirectEnvironmentId !== selectedEnvironmentId
  ) {
    setSelectedEnvironmentId(searchRedirectEnvironmentId);
  }
  const onlyPrimaryDevice =
    options.length === 1 && options[0]?.entry.target._tag === "PrimaryConnectionTarget";
  const deviceTabs =
    !target.scoped && !onlyPrimaryDevice && options.length > 0 ? (
      <ScrollArea radius="none" hideScrollbars scrollFade className="h-11 min-w-0 flex-1">
        <ToggleGroup
          aria-label={gt`Devices`}
          variant="segmented"
          className="my-2"
          value={effectiveEnvironmentId ? [effectiveEnvironmentId] : []}
          onValueChange={(next) => {
            const environment = options.find((option) => option.environmentId === next[0]);
            if (environment) setSelectedEnvironmentId(environment.environmentId);
          }}
        >
          {options.map((environment) => {
            const machine = resolveEnvironmentMachineKind(environment.serverConfig);
            const detail = harnessEnvironmentDetail(environment, m);
            const statusText = connectionStatusTitle(environment.connection, m);
            return (
              <SharedTooltipTrigger
                key={environment.environmentId}
                render={
                  <Toggle value={environment.environmentId}>
                    <EnvironmentMachineIcon
                      kind={machine}
                      className="size-3.5 shrink-0"
                      aria-hidden
                    />
                    <span dir="auto" className="max-w-40 truncate">
                      {environment.label}
                    </span>
                    {environment.connection.phase !== "connected" ? (
                      <ConnectionStatusDot
                        dotClassName={connectionPhaseDotClassName(environment.connection.phase)}
                        pingClassName={connectionPhasePingClassName(environment.connection.phase)}
                      />
                    ) : null}
                    <span className="sr-only">
                      {detail}, {statusText}
                    </span>
                  </Toggle>
                }
                label={
                  <>
                    {detail} · {statusText}
                  </>
                }
              />
            );
          })}
        </ToggleGroup>
      </ScrollArea>
    ) : null;

  return (
    <>
      {targetEnvironmentMissing ? (
        <HarnessSettingsPlaceholder
          deviceTabs={deviceTabs}
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={gt`Device unavailable`}
          description={gt`Reconnect this device to set up its harness, or select another device.`}
        />
      ) : null}
      {options.length === 0 && !targetEnvironmentMissing ? (
        <HarnessSettingsPlaceholder
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={isReady ? gt`No connected devices` : gt`Loading devices`}
          description={
            isReady
              ? gt`Connect an execution environment before configuring harnesses.`
              : gt`Reading connected execution environments.`
          }
        />
      ) : null}

      {selectedEnvironment ? (
        <RemoteSessionGatedHarnessSettings
          key={selectedEnvironment.environmentId}
          environment={selectedEnvironment}
          deviceTabs={deviceTabs}
          targetInstanceId={
            target.environmentId === undefined ||
            selectedEnvironment.environmentId === target.environmentId
              ? target.instanceId
              : undefined
          }
          projectIds={target.projectIds ?? []}
        />
      ) : null}
    </>
  );
}

function RemoteSessionGatedHarnessSettings({
  environment,
  deviceTabs,
  targetInstanceId,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: HarnessInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const sessionState = useEnvironmentSessionState(environment.environmentId);
  const operateAccess = resolveRemoteOperateAccess({
    session: sessionState.data,
    isPending: sessionState.isPending,
    hasError: sessionState.hasError,
  });
  return (
    <AccessGatedHarnessSettings
      environment={environment}
      operateAccess={operateAccess}
      deviceTabs={deviceTabs}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
    />
  );
}

function AccessGatedHarnessSettings({
  environment,
  operateAccess,
  deviceTabs,
  targetInstanceId,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  readonly operateAccess: HarnessOperateAccess;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: HarnessInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const access = classifyHarnessEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess,
  });
  if (access.kind !== "editable" && access.kind !== "read-only") {
    return (
      <EnvironmentUnavailablePlaceholder
        environment={environment}
        access={access}
        deviceTabs={deviceTabs}
      />
    );
  }
  return (
    <EnvironmentHarnessSettings
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      readOnly={access.kind === "read-only"}
      deviceTabs={deviceTabs}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
    />
  );
}

const NO_PROJECT_IDS: readonly ProjectId[] = [];
const NO_FAVORITES: UnifiedSettings["favorites"] = [];

export function EnvironmentHarnessSettings({
  environmentId,
  environmentLabel,
  readOnly = false,
  deviceTabs,
  targetInstanceId,
  projectIds = NO_PROJECT_IDS,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: HarnessInstanceId | undefined;
  readonly projectIds?: readonly ProjectId[];
  readonly readOnly?: boolean;
}) {
  const resolveNow = useMessages();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(environmentId);
  const managedPolicy = useManagedPolicy(environmentId);
  // A policy that allows no provider leaves nothing to add.
  const canAddHarness = !readOnly && managedPolicy?.limits?.harnesses?.allowedDrivers?.length !== 0;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageHarnesses = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const canRefreshHarnesses = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const updateModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const toggleModelFavorite = useToggleEnvironmentModelFavorite(environmentId);
  const persistHarnessInstance = usePersistEnvironmentHarnessInstanceMutation(environmentId);
  const serverHarnesses = useAtomValue(harnessesIgnoringCheckedAtAtom(environmentId));
  // Hide overrides on older servers that silently ignore harnessInstances patches.
  const supportsProjectHarnessOverrides = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectHarnessInstanceOverrides === true,
  );
  const supportsUsageLimitMappings = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.usageLimitMappings === true,
  );
  const refreshServerHarnesses = useAtomCommand(serverEnvironment.refreshHarnesses, {
    reportFailure: false,
  });
  const updateHarness = useAtomCommand(serverEnvironment.updateHarness, {
    reportFailure: false,
  });
  const uninstallAcpRegistryManagedBinary = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    { reportFailure: false },
  );
  const acceptAcpRegistryUrlAuth = useAtomCommand(serverEnvironment.acceptAcpRegistryUrlAuth, {
    reportFailure: false,
  });
  const [isRefreshingHarnesses, setIsRefreshingHarnesses] = useState(false);
  const [isAddInstanceDialogOpen, setIsAddInstanceDialogOpen] = useState(false);
  const [selectedInstanceId, setSelectedInstanceId] = useState<HarnessInstanceId | null>(
    targetInstanceId ?? null,
  );
  const [updatingHarnessInstanceIds, setUpdatingHarnessInstanceIds] = useState<
    ReadonlySet<HarnessInstanceId>
  >(() => new Set());
  const refreshingRef = useRef(false);
  const updatingInstanceIdsRef = useRef<Set<HarnessInstanceId>>(new Set());

  const acceptUrlAuthentication = useStableCallback(
    (instanceId: HarnessInstanceId, action: AcpRegistryUrlAuthAction) => {
      void acceptAcpRegistryUrlAuth({
        environmentId,
        input: { instanceId, elicitationId: action.elicitationId },
      }).then((result) => {
        if (result._tag === "Success" && !result.value.accepted) {
          toastManager.add({
            type: "warning",
            title: gt`Authentication request expired`,
            description: gt`Refresh the provider and start the authentication flow again.`,
          });
          return;
        }
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not continue authentication`,
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, resolveNow) ?? error.message)
                : gt`The authentication request expired.`,
          });
        }
      });
    },
  );

  const visibleHarnessSettings = HARNESS_SETTINGS.filter(
    (harnessSettings) =>
      harnessSettings.harness !== "cursor" ||
      serverHarnesses.some(
        (harness) =>
          harness.instanceId === defaultInstanceIdForDriver(HarnessDriverKind.make("cursor")),
      ),
  );
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const harnessHealthPreset = getBackgroundActivityPresetSettings(
    resolvedBackgroundActivity.profile,
  ).harnessHealthRefreshInterval;
  const harnessHealthRefreshIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.harnessHealthRefreshInterval,
  );
  const defaultHarnessHealthRefreshIntervalSeconds = durationToSeconds(harnessHealthPreset);

  const refreshHarnesses = () => {
    if (refreshingRef.current || !readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return;
    refreshingRef.current = true;
    setIsRefreshingHarnesses(true);
    const refreshedEnvironmentId = environmentId;
    void (async () => {
      const result = await refreshServerHarnesses({
        environmentId: refreshedEnvironmentId,
        input: { refreshModels: true, reloadSecrets: true },
      });
      refreshingRef.current = false;
      setIsRefreshingHarnesses(false);
      if (result._tag === "Success") {
        const serverCheckedAt = latestHarnessCheckedAt(
          registry.get(serverEnvironment.harnessesValueAtom(refreshedEnvironmentId)) ??
            EMPTY_SERVER_HARNESSES,
        );
        registry.set(harnessManualRefreshStampAtom(refreshedEnvironmentId), {
          refreshedAt: new Date().toISOString(),
          serverCheckedAt,
        });
      } else if (!isAtomCommandInterrupted(result)) {
        console.warn("Failed to refresh providers", {
          operation: "refresh-harnesses",
          environmentId: refreshedEnvironmentId,
          ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
        });
      }
    })();
  };

  const runHarnessUpdate = useStableCallback(
    async (
      candidate: Pick<HarnessSettingsUpdateCandidate, "driver" | "instanceId">,
      targetVersion?: string,
    ) => {
      if (!readEnvironmentScope(environmentId, AuthHarnessesManageScope)) return;
      // Guard re-entry with a ref; deferred state updates cannot gate dispatch.
      if (updatingInstanceIdsRef.current.has(candidate.instanceId)) {
        return;
      }
      updatingInstanceIdsRef.current.add(candidate.instanceId);
      setUpdatingHarnessInstanceIds((previous) => new Set(previous).add(candidate.instanceId));

      const result = await updateHarness({
        environmentId,
        input: {
          harness: candidate.driver,
          instanceId: candidate.instanceId,
          ...(targetVersion ? { targetVersion } : {}),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not update ${{ harness: HARNESS_DISPLAY_NAMES[candidate.driver] ?? candidate.driver }}`,
            description:
              error instanceof Error
                ? (errorDisplayMessage(error, resolveNow) ?? error.message)
                : gt`The harness update command could not be started.`,
          }),
        );
      }
      updatingInstanceIdsRef.current.delete(candidate.instanceId);
      setUpdatingHarnessInstanceIds((previous) => {
        if (!previous.has(candidate.instanceId)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(candidate.instanceId);
        return next;
      });
    },
  );

  interface InstanceRow {
    readonly instanceId: HarnessInstanceId;
    /** Undefined for a default slot the user never configured. */
    readonly explicitInstance: HarnessInstanceConfig | undefined;
    readonly driver: HarnessDriverKind;
    readonly isDefault: boolean;
    readonly isDirty?: boolean;
  }

  const instancesByDriver = new Map<
    HarnessDriverKind,
    Array<[HarnessInstanceId, HarnessInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(settings.harnessInstances ?? {})) {
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as HarnessInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const rows: InstanceRow[] = [];
  const visibleDriverKinds = new Set<HarnessDriverKind>(
    visibleHarnessSettings.map((harnessSettings) => harnessSettings.harness),
  );

  for (const harnessSettings of visibleHarnessSettings) {
    const driver = harnessSettings.harness;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = settings.harnessInstances?.[defaultInstanceId];
    // An instance of another driver can own this id; it is listed under its own driver.
    const slotTakenByOtherDriver =
      explicitInstance !== undefined && explicitInstance.driver !== driver;
    const isDirty = explicitInstance !== undefined;
    const hasDefaultSlot = harnessSettings.hasDefaultInstance || explicitInstance !== undefined;
    if (
      hasDefaultSlot &&
      !slotTakenByOtherDriver &&
      (driver === "codex" ||
        driver === "claudeAgent" ||
        isDirty ||
        resolveHarnessInstanceEnabled(explicitInstance ?? { driver }) ||
        defaultInstanceId === targetInstanceId)
    ) {
      rows.push({
        instanceId: defaultInstanceId,
        explicitInstance,
        driver,
        isDefault: true,
        isDirty,
      });
    }
    for (const [id, instance] of instancesByDriver.get(harnessSettings.harness) ?? []) {
      if (id === defaultInstanceId) continue;
      rows.push({
        instanceId: id,
        explicitInstance: instance,
        driver: instance.driver,
        isDefault: false,
      });
    }
  }
  for (const [driver, list] of instancesByDriver) {
    if (visibleDriverKinds.has(driver)) continue;
    for (const [id, instance] of list) {
      rows.push({
        instanceId: id,
        explicitInstance: instance,
        driver: instance.driver,
        isDefault: false,
      });
    }
  }

  const targetInstanceMissing =
    targetInstanceId !== undefined &&
    selectedInstanceId === targetInstanceId &&
    !rows.some((row) => row.instanceId === targetInstanceId);
  const selectedRow =
    rows.find((row) => row.instanceId === selectedInstanceId) ??
    (targetInstanceMissing ? null : (rows[0] ?? null));

  const persistInstance = async (
    instanceId: HarnessInstanceId,
    next: HarnessInstanceConfig,
    textGenerationModelSelection?: Parameters<
      typeof buildHarnessInstanceUpdatePatch
    >[0]["textGenerationModelSelection"],
  ) => {
    const { harnessInstances: _harnessInstances, ...patch } = buildHarnessInstanceUpdatePatch({
      settings,
      instanceId,
      instance: next,
      textGenerationModelSelection,
    });
    const result = await persistHarnessInstance(
      { operation: "upsert", instanceId, instance: next },
      patch,
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update harness instance`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`The settings update failed.`,
      });
      return false;
    }
    if (
      result._tag === "Success" &&
      harnessInstanceFieldsDropped(next, result.value.harnessInstances?.[instanceId])
    ) {
      toastManager.add({
        type: "error",
        title: gt`Could not update harness instance`,
        description: gt`This environment does not support this setting. Update X Code on it.`,
      });
      return false;
    }
    return result._tag !== "Failure";
  };

  const updateInstance = useStableCallback(
    (
      instanceId: HarnessInstanceId,
      previous: HarnessInstanceConfig,
      next: HarnessInstanceConfig,
    ) => {
      const isDisabling = next.enabled === false && resolveHarnessInstanceEnabled(previous);
      const shouldClearTextGen =
        isDisabling &&
        resolveAppModelSelectionState(settings, serverHarnesses).instanceId === instanceId &&
        readEnvironmentScope(environmentId, AuthSettingsWriteScope);
      return persistInstance(
        instanceId,
        next,
        shouldClearTextGen ? DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection : undefined,
      );
    },
  );

  const enableInstance = useStableCallback(
    (instanceId: HarnessInstanceId, next: HarnessInstanceConfig) =>
      persistInstance(instanceId, next),
  );

  const deleteInstance = useStableCallback(
    async (instanceId: HarnessInstanceId, instance: HarnessInstanceConfig) => {
      const confirmed = await confirmHarnessInstanceRemoval(
        gt`Remove the ${{ harness: harnessInstanceName(instance) }} harness instance?`,
      );
      if (!confirmed) return;
      const updateResult = await persistHarnessInstance({
        operation: "remove",
        instanceId,
      });
      if (updateResult._tag === "Failure") {
        const error = squashAtomCommandFailure(updateResult);
        toastManager.add({
          type: "error",
          title: gt`Could not delete harness instance`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, resolveNow) ?? error.message)
              : gt`The settings update failed.`,
        });
        return;
      }

      if (instance.driver !== HarnessDriverKind.make("acpRegistry")) return;
      if (harnessConfigString(instance.config, "source") === "local") return;
      const agentId = harnessConfigString(instance.config, "agentId");
      if (agentId === null) return;

      // Concurrent removals race client snapshots; let the server decide whether the agent remains in use.
      const uninstallResult = await uninstallAcpRegistryManagedBinary({
        environmentId,
        input: { agentId },
      });
      if (uninstallResult._tag === "Failure" && !isAtomCommandInterrupted(uninstallResult)) {
        const error = squashAtomCommandFailure(uninstallResult);
        toastManager.add({
          type: "warning",
          title: gt`Harness deleted, but managed files remain`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, resolveNow) ?? error.message)
              : gt`Managed binary cleanup failed.`,
        });
      }
    },
  );

  const resetDefaultInstance = useStableCallback(async (driverKind: HarnessDriverKind) => {
    const instanceId = defaultInstanceIdForDriver(driverKind);
    const instance = settings.harnessInstances?.[instanceId] ?? { driver: driverKind };
    const turnsOff =
      resolveHarnessInstanceEnabled(instance) &&
      !resolveHarnessInstanceEnabled({ driver: driverKind });
    const confirmed = await confirmHarnessInstanceRemoval(
      gt`Reset the ${{ harness: harnessInstanceName(instance) }} provider to its defaults?`,
      turnsOff ? ` ${gt`It will also be turned off.`}` : "",
    );
    if (!confirmed) return;
    const result = await persistHarnessInstance({ operation: "remove", instanceId });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not reset harness instance`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`The settings update failed.`,
      });
    }
  });

  const writeProjectOverride = useStableCallback(
    (instanceId: HarnessInstanceId, next: boolean | undefined) => {
      updateSettings({
        projectSettingsOverrides: buildHarnessInstanceOverridePatch(
          settings,
          projectIds,
          instanceId,
          next,
        ),
      });
    },
  );

  const stableUpdateModelPreferences = useStableCallback(updateModelPreferences);
  const stableToggleModelFavorite = useStableCallback(toggleModelFavorite);
  const actions: HarnessInstanceRowActions = {
    acceptUrlAuthentication,
    runHarnessUpdate,
    updateInstance,
    enableInstance,
    deleteInstance,
    resetDefaultInstance,
    writeProjectOverride,
    updateModelPreferences: stableUpdateModelPreferences,
    toggleModelFavorite: stableToggleModelFavorite,
    selectInstance: setSelectedInstanceId,
  };
  // resolveModelPreferences falls back to a fresh `[]`; keep it stable for the rows.
  const favorites = settings.favorites.length > 0 ? settings.favorites : NO_FAVORITES;

  const representativeProjectId = projectIds[0];
  const renderHarnessInstance = (row: InstanceRow, mode: "list" | "editor") => {
    const showProjectOverride =
      representativeProjectId !== undefined && supportsProjectHarnessOverrides;
    return (
      <HarnessInstanceRow
        key={row.instanceId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={row.instanceId}
        driver={row.driver}
        explicitInstance={row.explicitInstance}
        isDefault={row.isDefault}
        isDirty={row.isDirty === true}
        mode={mode}
        selected={mode === "list" && selectedRow?.instanceId === row.instanceId}
        readOnly={readOnly}
        canWriteSettings={canWriteSettings}
        liveHarness={serverHarnesses.find((candidate) => candidate.instanceId === row.instanceId)}
        isUpdateDispatching={updatingHarnessInstanceIds.has(row.instanceId)}
        showProjectOverride={showProjectOverride}
        projectOverrideValue={
          showProjectOverride
            ? settings.projectSettingsOverrides[representativeProjectId]?.harnessInstances?.[
                row.instanceId
              ]?.enabled
            : undefined
        }
        projectOverrideEffectiveEnabled={
          showProjectOverride
            ? resolveProjectHarnessInstanceEnabled(
                settings,
                representativeProjectId,
                row.instanceId,
              )
            : false
        }
        modelPreferences={settings.harnessModelPreferences?.[row.instanceId]}
        favorites={favorites}
        actions={actions}
      />
    );
  };

  return (
    <>
      <SettingsSection
        {...searchableSetting("harnesses")}
        variant="plain"
        titleAction={
          canAddHarness ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  onClick={() => setIsAddInstanceDialogOpen(true)}
                  aria-label={gt`Add harness`}
                >
                  <PlusIcon />
                </Button>
              }
              label={
                <>
                  <T>Add harness</T>
                </>
              }
            />
          ) : null
        }
        headerAction={
          // The ghost button's padding would inset its label, so pull the text to the card edge.
          <div className="-me-2 flex min-w-0 items-center gap-2">
            <HarnessUpdatesAction />
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={isRefreshingHarnesses || !canRefreshHarnesses}
                  aria-busy={isRefreshingHarnesses}
                  onClick={() => void refreshHarnesses()}
                >
                  <RefreshIcon refreshing={isRefreshingHarnesses} />
                  <span className="sr-only">
                    <T>Refresh harness status</T>
                  </span>
                  <span className="hidden min-w-0 truncate sm:inline">
                    {isRefreshingHarnesses ? (
                      gt`Refreshing harnesses`
                    ) : (
                      <HarnessLastChecked environmentId={environmentId} />
                    )}
                  </span>
                </Button>
              }
              label={
                <>
                  <T>Refresh harness status</T>
                </>
              }
            />
          </div>
        }
      >
        {deviceTabs ? (
          <div className="flex min-h-11 min-w-0 items-center gap-2 px-3 sm:px-4">{deviceTabs}</div>
        ) : null}
        {readOnly ? (
          <SettingsGroup divided={false} className="overflow-hidden">
            <SettingsRow
              title={gt`Limited permissions`}
              description={gt`This session can view ${{ environment: environmentLabel }}'s harnesses but can't change their settings.`}
            />
          </SettingsGroup>
        ) : null}
        <SettingsGroup
          divided={false}
          className={cn(
            harnessCardHeightClassName,
            "overflow-hidden @min-[48rem]/providers:grid @min-[48rem]/providers:grid-cols-[17rem_minmax(0,1fr)]",
          )}
        >
          <div className="border-b border-border/60 bg-muted/10 @min-[48rem]/providers:flex @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-col @min-[48rem]/providers:border-r @min-[48rem]/providers:border-b-0">
            <ScrollArea
              scrollFade
              chainVerticalScroll
              className="@min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-1"
            >
              <div className="divide-y divide-border/50">
                {rows.map((row) => renderHarnessInstance(row, "list"))}
                {canAddHarness ? (
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4"
                    onClick={() => setIsAddInstanceDialogOpen(true)}
                  >
                    <PlusIcon className="size-4 shrink-0" />
                    <T>Add harness</T>
                  </button>
                ) : null}
              </div>
            </ScrollArea>
          </div>

          <div data-harness-detail className="min-w-0 @min-[48rem]/providers:min-h-0">
            {selectedRow ? (
              <ScrollArea scrollFade chainVerticalScroll className="@min-[48rem]/providers:h-full">
                {/* Flat sections run dividers edge to edge and inset text like the list beside them. */}
                <div className="space-y-6 py-4">{renderHarnessInstance(selectedRow, "editor")}</div>
              </ScrollArea>
            ) : (
              <div className="p-6 text-sm text-muted-foreground">
                {targetInstanceMissing
                  ? gt`This harness instance is no longer available on this device.`
                  : gt`No providers configured.`}
              </div>
            )}
          </div>
        </SettingsGroup>
      </SettingsSection>

      <UsageHarnessSettings
        key={environmentId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        sources={settings.usageLimitSources}
        limitMappings={supportsUsageLimitMappings ? settings.usageLimitMappings : null}
        harnesses={serverHarnesses}
        readOnly={readOnly}
      />

      {/* The server drops text generators under a provider allow-list. */}
      {managedPolicy?.limits?.harnesses?.allowedDrivers === undefined ? (
        <TextGeneratorsSettings
          key={`text-generators:${environmentId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          harnesses={serverHarnesses}
          readOnly={readOnly}
        />
      ) : null}

      <SettingsSection title={gt`Advanced`}>
        <SettingsRow
          {...searchableSetting("harness-auto-update")}
          settingKeys={["autoUpdateHarnesses"]}
          description={gt`Install newer harness CLIs when no agent is working. Needs harness update checks; pinned or manually installed CLIs are left alone.`}
          control={
            <Switch
              checked={settings.autoUpdateHarnesses}
              disabled={readOnly || !canManageHarnesses}
              onCheckedChange={(checked) =>
                updateSettings({ autoUpdateHarnesses: Boolean(checked) })
              }
              aria-label={gt`Automatically update harness CLIs`}
            />
          }
        />
        <SettingsRow
          id={searchableSetting("harness-health-check-interval").id}
          title={
            <span className="inline-flex items-center gap-1.5">
              {searchableSetting("harness-health-check-interval").title}
              <PolicyTooltip>
                {gt`This interval is configured here, then the shared Background activity policy decides whether harness probes may run when the timer fires. Custom intervals appear as Advanced in Maintenance settings.`}
              </PolicyTooltip>
            </span>
          }
          description={gt`Refresh harness status, versions, and models in the background. Set to 0 to disable.`}
          resetAction={
            harnessHealthRefreshIntervalSeconds !== defaultHarnessHealthRefreshIntervalSeconds ? (
              <span
                inert={!canWriteSettings}
                className={!canWriteSettings ? "opacity-50" : undefined}
              >
                <SettingResetButton
                  ariaLabel={gt`Reset harness health check interval to default`}
                  onClick={() =>
                    updateSettings(
                      backgroundActivityOverrideSettings(
                        settings.backgroundActivity,
                        resolvedBackgroundActivity,
                        { harnessHealthRefreshInterval: undefined },
                      ),
                    )
                  }
                />
              </span>
            ) : null
          }
          control={
            <div
              inert={!canWriteSettings}
              aria-disabled={!canWriteSettings || undefined}
              className={cn(
                "flex shrink-0 items-center gap-2",
                !canWriteSettings && "opacity-50 select-none",
              )}
            >
              <IntervalSecondsField
                labels={{
                  decrease: gt`Decrease harness health check interval`,
                  input: gt`Harness health check interval in seconds`,
                  increase: gt`Increase harness health check interval`,
                }}
                value={harnessHealthRefreshIntervalSeconds}
                min={0}
                step={HARNESS_HEALTH_INTERVAL_STEP_SECONDS}
                onCommit={(seconds, options) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(
                      settings.backgroundActivity,
                      resolvedBackgroundActivity,
                      { harnessHealthRefreshInterval: Duration.seconds(seconds) },
                    ),
                    options,
                  )
                }
              />
              <span className="text-xs text-muted-foreground">
                {gt`${plural(
                  { count: harnessHealthRefreshIntervalSeconds },
                  { one: "second", other: "seconds" },
                )}`}
              </span>
            </div>
          }
        />
        <CompactIdleThreadsRow />
      </SettingsSection>

      {isAddInstanceDialogOpen && !readOnly ? (
        <AddHarnessInstanceDialog
          open
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          onOpenChange={setIsAddInstanceDialogOpen}
          onCreated={setSelectedInstanceId}
        />
      ) : null}
    </>
  );
}

interface HarnessInstanceRowActions {
  readonly acceptUrlAuthentication: (
    instanceId: HarnessInstanceId,
    action: AcpRegistryUrlAuthAction,
  ) => void;
  readonly runHarnessUpdate: (
    candidate: Pick<HarnessSettingsUpdateCandidate, "driver" | "instanceId">,
    targetVersion?: string,
  ) => Promise<void>;
  readonly updateInstance: (
    instanceId: HarnessInstanceId,
    previous: HarnessInstanceConfig,
    next: HarnessInstanceConfig,
  ) => Promise<boolean>;
  readonly enableInstance: (
    instanceId: HarnessInstanceId,
    next: HarnessInstanceConfig,
  ) => Promise<boolean>;
  readonly deleteInstance: (
    instanceId: HarnessInstanceId,
    instance: HarnessInstanceConfig,
  ) => Promise<void>;
  readonly resetDefaultInstance: (driverKind: HarnessDriverKind) => Promise<void>;
  readonly writeProjectOverride: (instanceId: HarnessInstanceId, next: boolean | undefined) => void;
  readonly updateModelPreferences: ReturnType<typeof useUpdateEnvironmentModelPreferences>;
  readonly toggleModelFavorite: ReturnType<typeof useToggleEnvironmentModelFavorite>;
  readonly selectInstance: (instanceId: HarnessInstanceId) => void;
}

const NO_MODELS: ReadonlyArray<string> = [];

/** Stable props let this boundary return cached cards even when settings rebuild parent row elements. */
function HarnessInstanceRow({
  environmentId,
  environmentLabel,
  instanceId,
  driver,
  explicitInstance,
  isDefault,
  isDirty,
  mode,
  selected,
  readOnly,
  canWriteSettings,
  liveHarness,
  isUpdateDispatching,
  showProjectOverride,
  projectOverrideValue,
  projectOverrideEffectiveEnabled,
  modelPreferences,
  favorites,
  actions,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
  readonly explicitInstance: HarnessInstanceConfig | undefined;
  readonly isDefault: boolean;
  readonly isDirty: boolean;
  readonly mode: "list" | "editor";
  readonly selected: boolean;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly liveHarness: ServerHarness | undefined;
  readonly isUpdateDispatching: boolean;
  readonly showProjectOverride: boolean;
  readonly projectOverrideValue: boolean | undefined;
  readonly projectOverrideEffectiveEnabled: boolean;
  readonly modelPreferences:
    | UnifiedSettings["harnessModelPreferences"][HarnessInstanceId]
    | undefined;
  readonly favorites: UnifiedSettings["favorites"];
  readonly actions: HarnessInstanceRowActions;
}) {
  const gt = useGT();
  const allProjects = useProjects();
  const secretSources = useSecretSources(environmentId);
  const acpProjects =
    mode === "editor" && liveHarness?.driver === "acpRegistry"
      ? allProjects.filter((project) => project.environmentId === environmentId)
      : undefined;
  const instance = explicitInstance ?? { driver };
  const driverOption = harnessClients.get(driver);
  const updateCandidate =
    liveHarness !== undefined &&
    (isHarnessSettingsUpdateCandidate(liveHarness) ||
      getHarnessReinstallCommand(liveHarness) !== null)
      ? liveHarness
      : undefined;
  const isInstanceUpdateRunning =
    isUpdateDispatching || (liveHarness !== undefined && isHarnessUpdateActive(liveHarness));
  const hiddenModels = modelPreferences?.hiddenModels ?? NO_MODELS;
  const modelOrder = modelPreferences?.modelOrder ?? NO_MODELS;
  const favoriteModels = Arr.filterMap(favorites, (favorite) =>
    favorite.harness === instanceId ? Result.succeed(favorite.model) : Result.failVoid,
  );
  const resetLabel = driverOption?.label ?? String(driver);
  const projectOverride = showProjectOverride
    ? {
        value: projectOverrideValue,
        effectiveEnabled: projectOverrideEffectiveEnabled,
        onChange: (next: boolean) => actions.writeProjectOverride(instanceId, next),
        onReset: () => actions.writeProjectOverride(instanceId, undefined),
      }
    : undefined;
  const codexSetupMode = driver === "codex" ? readCodexSetupMode(instance.config) : null;
  const recommendedVersion = liveHarness?.compatibilityAdvisory?.recommendedVersion;
  const canInstallRecommended =
    !readOnly &&
    liveHarness !== undefined &&
    Boolean(liveHarness.compatibilityAdvisory?.message) &&
    Boolean(recommendedVersion) &&
    liveHarness.versionAdvisory?.canInstallVersion === true;

  return (
    <HarnessInstanceCard
      environmentId={environmentId}
      secretSources={secretSources}
      acpProjects={acpProjects}
      projectOverride={projectOverride}
      onAcceptUrlAuth={
        readOnly ? undefined : (action) => actions.acceptUrlAuthentication(instanceId, action)
      }
      instanceId={instanceId}
      instance={instance}
      driverOption={driverOption}
      liveHarness={liveHarness}
      mode={mode}
      selected={selected}
      onSelect={mode === "list" ? () => actions.selectInstance(instanceId) : undefined}
      readOnly={readOnly}
      runtime={
        mode === "editor" && codexSetupMode === "managed" ? (
          <CodexManagedRuntimeFields
            environmentId={environmentId}
            instanceId={instanceId}
            harness={liveHarness}
          />
        ) : undefined
      }
      canWriteSettings={canWriteSettings}
      setup={
        mode === "editor" && driver === "antigravity" ? (
          <HarnessSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            harness={liveHarness}
            binaryPath={configuredBinaryPath(instance.config)}
            authMethod={readAntigravityAuthMethod(instance.config)}
            enabled={resolveHarnessInstanceEnabled(instance)}
            readOnly={readOnly}
            onEnable={() => actions.enableInstance(instanceId, { ...instance, enabled: true })}
            displayName={driverOption?.label ?? "Antigravity"}
            managedRuntime
          />
        ) : mode === "editor" && codexSetupMode === "managed" ? (
          <CodexSetupSection
            environmentId={environmentId}
            instanceId={instanceId}
            harness={liveHarness}
            mode={codexSetupMode}
            enabled={resolveHarnessInstanceEnabled(instance)}
            readOnly={readOnly}
            onModeChange={(setupMode) =>
              actions.enableInstance(instanceId, {
                ...instance,
                enabled: true,
                config: {
                  ...(instance.config !== null && typeof instance.config === "object"
                    ? instance.config
                    : {}),
                  enabled: true,
                  setupMode,
                },
              })
            }
          />
        ) : mode === "editor" && !readOnly && liveHarness?.setup?.canInstall ? (
          // The server offers install only for the default command, so no binary path is custom here.
          <HarnessSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            harness={liveHarness}
            enabled={resolveHarnessInstanceEnabled(instance)}
            readOnly={readOnly}
            onEnable={() => actions.enableInstance(instanceId, { ...instance, enabled: true })}
            displayName={driverOption?.label ?? liveHarness.displayName ?? String(driver)}
          />
        ) : mode === "editor" &&
          !readOnly &&
          liveHarness &&
          (liveHarness.setup?.canAuthenticate ||
            (liveHarness.driver === "acpRegistry" && liveHarness.installed)) ? (
          <HarnessAuthenticationSection
            key={`${environmentId}:${instanceId}`}
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            harness={liveHarness}
            readOnly={readOnly}
          />
        ) : mode === "editor" &&
          !readOnly &&
          driver === "cursor" &&
          liveHarness?.setup?.canAuthenticate === false ? (
          <SettingsRow
            title={gt`Grok Build account`}
            description={gt`Using CURSOR_API_KEY. Remove it from this provider's environment to use browser sign-in.`}
          />
        ) : null
      }
      onUpdate={(next) => actions.updateInstance(instanceId, instance, next)}
      onDelete={
        mode === "editor" && !isDefault
          ? () => actions.deleteInstance(instanceId, instance)
          : undefined
      }
      headerAction={
        mode === "editor" && isDefault && isDirty ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ harness: resetLabel }} harness settings to default`}
            onClick={() => actions.resetDefaultInstance(driver)}
          />
        ) : null
      }
      hiddenModels={hiddenModels}
      favoriteModels={favoriteModels}
      modelMentionOverrides={modelPreferences?.mentions}
      modelOrder={modelOrder}
      onHiddenModelsChange={(next, affectedModels) => {
        const hidden = new Set(next);
        void actions.updateModelPreferences({
          setModelsHidden: affectedModels.map((model) => ({
            harness: instanceId,
            model,
            hidden: hidden.has(model),
          })),
        });
      }}
      onToggleFavorite={(model) => {
        void actions.toggleModelFavorite(instanceId, model);
      }}
      onSetModelMention={(model, enabled) => {
        void actions.updateModelPreferences({
          setModelMentions: [{ harness: instanceId, model, enabled }],
        });
      }}
      onFavoriteModelsChange={(next) => {
        void actions.updateModelPreferences({
          setModelFavorites: modelListChanges(favoriteModels, next).map(({ model, selected }) => ({
            harness: instanceId,
            model,
            favorite: selected,
          })),
        });
      }}
      onModelOrderChange={(nextOrder) => {
        void actions.updateModelPreferences({
          setHarnessModelOrder: { harness: instanceId, modelOrder: nextOrder },
        });
      }}
      onInstallRecommended={
        canInstallRecommended
          ? () => {
              void actions.runHarnessUpdate(liveHarness, recommendedVersion ?? undefined);
            }
          : undefined
      }
      onRunUpdate={
        !readOnly && updateCandidate
          ? () => {
              if (!isInstanceUpdateRunning) void actions.runHarnessUpdate(updateCandidate);
            }
          : undefined
      }
      isUpdating={isInstanceUpdateRunning}
    />
  );
}
