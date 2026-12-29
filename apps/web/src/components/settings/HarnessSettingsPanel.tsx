import { SettingsGroup } from "./SettingsGroup";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  AuthSettingsWriteScope,
  AuthHarnessesManageScope,
  AuthOrchestrationReadScope,
} from "@xcode/contracts";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, thrownErrorMessage } from "@xcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type AcpRegistryUrlAuthAction,
  HARNESS_DISPLAY_NAMES,
  HarnessDriverKind,
  type ProjectId,
  type HarnessInstanceConfig,
  type HarnessInstanceId,
  type ServerHarness,
  resolveEnvironmentMachineKind,
  resolveHarnessInstanceEnabled,
} from "@xcode/contracts";
import type {
  UnifiedSettings,
  ServerSettings,
  ServerSettingsPatch,
} from "@xcode/contracts/settings";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@xcode/shared/backgroundActivitySettings";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Result from "effect/Result";
import { PlusIcon, InfoIcon } from "lucide-react";
import { useContext, useRef, useState, type ReactNode, type ComponentProps } from "react";
import { getMessages, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  useEnvironmentSettings,
  usePersistEnvironmentHarnessInstanceMutation,
  useUpdateEnvironmentSettings,
  useUpdateEnvironmentModelPreferences,
} from "../../hooks/useSettings";
import { usageLimitChoice } from "@xcode/client-runtime/usage-sources";
import { UsageLimitChoiceRow } from "./UsageLimitChoiceRow";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { cn } from "../../lib/utils";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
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
import { isHarnessUpdateActive } from "@xcode/client-runtime/harness-update";
import { HarnessUpdatesAction, UncheckedHarnessesNote } from "../HarnessUpdatesAction";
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
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddHarnessInstanceDialog } from "./AddHarnessInstanceDialog";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ExpandableText } from "./ExpandableText";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { useSecretSources } from "./SecretSourceInput";
import { TextGeneratorsSettings } from "./TextGeneratorsSettings";
import { UsageHarnessSettings } from "./UsageHarnessSettings";
import { HarnessSetupSection, useHarnessProgramActions } from "./HarnessSetupSection";
import { HarnessAuthenticationSection } from "./HarnessAuthenticationSection";
import { describeCodexSwitch } from "@xcode/client-runtime/codex-cli-switch";
import { CodexCliSwitchRow } from "./CodexCliSwitchRow";
import { CodexSetupSection, CodexManagedRuntimeFields } from "./CodexSetupSection";
import {
  readCodexSetupMode,
  canManageHarnessAccount,
  canWriteHarnessOverride,
  deriveHarnessInstanceRows,
  planHarnessInstanceUpdate,
  harnessEnvironmentUnavailableText,
  harnessInstanceFailureText,
  type HarnessInstanceRow as HarnessInstanceRowModel,
  harnessInstanceRemovalPrompt,
  removedInstanceManagedAgent,
  resolveHarnessInstanceEnablement,
  settleHarnessInstanceSave,
  harnessInstanceName,
  type HarnessInstanceSave,
} from "@xcode/client-runtime/harness-instance-settings";
import { harnessClients } from "./harnessDriverMeta";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { CompactIdleThreadsRow } from "./SettingsPanels";
import { backgroundActivityOverrideSettings } from "@xcode/client-runtime/harness-advanced";
import { durationToSeconds, HARNESS_HEALTH_INTERVAL_STEP_SECONDS } from "./SettingsPanels.logic";
import {
  PolicyTooltip,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import {
  buildHarnessInstanceOverridePatch,
  classifyHarnessEnvironmentAccess,
  type HarnessEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "@xcode/client-runtime/harness-instance-settings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  type ModelPreferenceWrite,
  outstandingModelWrites,
  settleModelWrite,
} from "@xcode/client-runtime/harness-models";
import {
  finishHarnessInstanceSave,
  observeHarnessInstance,
  rebaseHarnessInstance,
  startHarnessInstanceSave,
  trackHarnessInstance,
} from "@xcode/client-runtime/harness-instance-saves";
import { applyServerSettingsPatch } from "@xcode/shared/serverSettings";
import { harnessAccountStatus } from "@xcode/client-runtime/harness-sign-in";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { HarnessInstanceDetail } from "./HarnessInstanceDetail";
import { HarnessInstanceRow } from "./HarnessInstanceRow";

async function confirmHarnessInstanceRemoval(row: HarnessInstanceRowModel): Promise<boolean> {
  const { question, consequence } = harnessInstanceRemovalPrompt(row, await getMessages());
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(`${question}\n${consequence}`, { variant: "destructive" }),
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

function configuredBinaryPath(config: unknown): string {
  if (config === null || typeof config !== "object" || !("binaryPath" in config)) return "";
  return typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
}

// Subscribe only in the label so checkedAt updates and manual refreshes do not rerender the panel.
function HarnessLastChecked({
  environmentId,
  isRefreshing,
}: {
  readonly environmentId: EnvironmentId;
  readonly isRefreshing: boolean;
}) {
  const lastCheckedAt = useAtomValue(harnessLastCheckedAtAtom(environmentId));
  const lastCheckedRelative = useRelativeTimeState(lastCheckedAt);
  const gt = useGT();

  if (!isRefreshing && lastCheckedRelative.status !== "relative") return null;

  return (
    <span aria-live="polite" className="hidden truncate text-xs text-muted-foreground sm:inline">
      {isRefreshing || lastCheckedRelative.status !== "relative" ? (
        <T>Checking…</T>
      ) : lastCheckedRelative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          Checked{" "}
          <span className="tabular-nums">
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

function HarnessSettingsPlaceholder({
  icon,
  title,
  description,
  children,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsSection {...searchableSetting("harnesses")} variant="plain">
      <SettingsGroup divided={false} className="flex min-h-80">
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
}: {
  readonly environment: EnvironmentPresentation;
  readonly access: Exclude<HarnessEnvironmentAccess, { kind: "editable" | "read-only" }>;
}) {
  const m = useMessages();
  const { title, description, error } = harnessEnvironmentUnavailableText(access, environment, m);
  // Wedged devices can remain here indefinitely; a spinner would continuously repaint.
  return (
    <HarnessSettingsPlaceholder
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

export function HarnessSettingsPanel({
  environmentId,
  instanceId,
  projectIds,
}: {
  readonly environmentId: EnvironmentId;
  /** The open harness, or undefined for the first one. */
  readonly instanceId: HarnessInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const gt = useGT();
  const navigate = useNavigate({ from: "/settings/harnesses" });
  const { environments, isReady } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const router = useRouter();
  const openInstance = (next: HarnessInstanceId | null) => {
    // A save can finish after the user left for another page.
    if (router.state.location.pathname !== "/settings/harnesses") return;
    void navigate({
      search: (previous) => ({ ...previous, instanceId: next ?? undefined }),
      replace: true,
      resetScroll: false,
    });
  };
  return (
    <SettingsPageContainer key={environmentId} className="@container/harnesses">
      {environment ? (
        <AccessGatedHarnessSettings
          environment={environment}
          openInstanceId={instanceId}
          onOpenInstance={openInstance}
          projectIds={projectIds}
        />
      ) : (
        <HarnessSettingsPlaceholder
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={isReady ? gt`Device unavailable` : gt`Loading devices`}
          description={
            isReady
              ? gt`Reconnect this device to set up its harness, or select another device.`
              : gt`Reading connected execution environments.`
          }
        />
      )}
    </SettingsPageContainer>
  );
}

function AccessGatedHarnessSettings({
  environment,
  openInstanceId,
  onOpenInstance,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  readonly openInstanceId: HarnessInstanceId | undefined;
  readonly onOpenInstance: (instanceId: HarnessInstanceId | null) => void;
  readonly projectIds: readonly ProjectId[];
}) {
  const sessionState = useEnvironmentSessionState(environment.environmentId);
  const access = classifyHarnessEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  if (access.kind !== "editable" && access.kind !== "read-only") {
    return <EnvironmentUnavailablePlaceholder environment={environment} access={access} />;
  }
  return (
    <EnvironmentHarnessSettings
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      readOnly={access.kind === "read-only"}
      openInstanceId={openInstanceId}
      onOpenInstance={onOpenInstance}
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
  openInstanceId,
  onOpenInstance,
  projectIds = NO_PROJECT_IDS,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** The open harness, or undefined for the first one. */
  readonly openInstanceId?: HarnessInstanceId | undefined;
  readonly onOpenInstance: (instanceId: HarnessInstanceId | null) => void;
  readonly projectIds?: readonly ProjectId[];
  readonly readOnly?: boolean;
}) {
  const resolveNow = useMessages();
  const subsection = useSettingsSubsection();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(environmentId);
  const managedPolicy = useManagedPolicy(environmentId);
  // A policy that allows no harness leaves nothing to add.
  const canAddHarness = !readOnly && managedPolicy?.limits?.harnesses?.allowedDrivers?.length !== 0;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const session = useEnvironmentSessionState(environmentId);
  const canManageHarnesses = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const canRefreshHarnesses = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saveModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const [storedModelWrites, setModelWrites] = useState<ReadonlyArray<ModelPreferenceWrite>>([]);
  const modelWrites = outstandingModelWrites(storedModelWrites, settings);
  if (modelWrites !== storedModelWrites) setModelWrites(modelWrites);
  // Shows a change at once and takes it back if it fails, so quick changes build on each other.
  const modelSettings: Pick<ServerSettings, "favorites" | "harnessModelPreferences"> =
    modelWrites.reduce<ServerSettings>(
      (applied, { patch }) => applyServerSettingsPatch(applied, patch),
      settings,
    );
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
  const [updatingHarnessInstanceIds, setUpdatingHarnessInstanceIds] = useState<
    ReadonlySet<HarnessInstanceId>
  >(() => new Set());
  const createdInstanceId = useRef<HarnessInstanceId | null>(null);
  const readOpenInstance = useStableCallback(() => openInstanceId);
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
            description: gt`Refresh the harness and start the authentication flow again.`,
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
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not refresh harnesses`,
          description:
            error instanceof Error
              ? (errorDisplayMessage(error, resolveNow) ?? error.message)
              : gt`The environment did not answer.`,
        });
      }
    })();
  };

  const runHarnessUpdate = useStableCallback(
    async (candidate: Pick<ServerHarness, "driver" | "instanceId">, targetVersion?: string) => {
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

  const rows = deriveHarnessInstanceRows(settings, serverHarnesses, openInstanceId);
  // A harness that was asked for but is gone is not swapped for another account.
  const openRow = rows.find(
    (row) => openInstanceId === undefined || row.instanceId === openInstanceId,
  );

  const updateInstance = useStableCallback(
    async (
      instanceId: HarnessInstanceId,
      previous: HarnessInstanceConfig,
      next: HarnessInstanceConfig,
    ) => {
      const { patch, harnessInstanceMutation } = planHarnessInstanceUpdate({
        settings,
        harnesses: serverHarnesses,
        instanceId,
        previous,
        next,
        canWriteSettings: readEnvironmentScope(environmentId, AuthSettingsWriteScope),
      });
      const save = settleHarnessInstanceSave(
        await persistHarnessInstance(harnessInstanceMutation, patch),
        harnessInstanceMutation,
        resolveNow,
      );
      if (!save.saved && save.error !== null) {
        toastManager.add({
          type: "error",
          title: gt`Could not save harness settings`,
          description: save.error,
        });
      }
      return save;
    },
  );

  const removeInstance = useStableCallback(async (row: HarnessInstanceRowModel) => {
    if (!(await confirmHarnessInstanceRemoval(row))) return;
    const { instanceId } = row;
    const result = await persistHarnessInstance({ operation: "remove", instanceId });
    if (result._tag === "Failure") {
      const error = harnessInstanceFailureText(result, resolveNow);
      if (error === null) return;
      toastManager.add({
        type: "error",
        title: row.isDefault ? gt`Could not reset harness` : gt`Could not remove harness`,
        description: error,
      });
      return;
    }
    const name = harnessInstanceName(row.explicitInstance ?? { driver: row.driver });
    toastManager.add({
      type: "success",
      title: row.isDefault
        ? gt`${{ harness: name }} reset to its defaults`
        : gt`Removed ${{ harness: name }}`,
    });
    // The confirm and the save may outlast the page they were started from.
    if (!row.isDefault && readOpenInstance() === instanceId) onOpenInstance(null);
    const agentId =
      row.isDefault || row.explicitInstance === undefined
        ? null
        : removedInstanceManagedAgent(row.explicitInstance);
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
        title: gt`Harness removed, but its installed files remain`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`Managed binary cleanup failed.`,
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

  const openAddDialog = () => {
    createdInstanceId.current = null;
    setIsAddInstanceDialogOpen(true);
  };
  const readSettings = useStableCallback(() => settings);
  const updateModelPreferences = useStableCallback(async (patch: ServerSettingsPatch) => {
    setModelWrites((current) => [...current, { patch, saved: null }]);
    const result = await saveModelPreferences(patch);
    const saved = result?._tag === "Success";
    const latest = readSettings();
    setModelWrites((current) => settleModelWrite(current, patch, saved ? latest : null));
    return saved;
  });
  const actions: HarnessInstanceRowActions = {
    acceptUrlAuthentication,
    runHarnessUpdate,
    updateInstance,
    removeInstance,
    writeProjectOverride,
    updateModelPreferences,
  };
  // resolveModelPreferences falls back to a fresh `[]`; keep it stable for the rows.
  const favorites = modelSettings.favorites?.length ? modelSettings.favorites : NO_FAVORITES;

  const enablementOf = (row: HarnessInstanceRowModel) =>
    resolveHarnessInstanceEnablement(
      settings,
      row,
      projectIds.length > 0 ? projectIds : null,
      supportsProjectHarnessOverrides,
    );

  const renderRow = (row: HarnessInstanceRowModel) => {
    const enablement = enablementOf(row);
    return (
      <HarnessInstanceRow
        key={row.instanceId}
        instance={row.explicitInstance ?? { driver: row.driver }}
        harness={serverHarnesses.find((candidate) => candidate.instanceId === row.instanceId)}
        projectOverride={
          enablement.projectScoped
            ? { effectiveEnabled: enablement.enabled, mixed: enablement.mixed }
            : undefined
        }
        isUpdateDispatching={updatingHarnessInstanceIds.has(row.instanceId)}
        selected={row.instanceId === openRow?.instanceId}
        onSelect={() => onOpenInstance(row.instanceId)}
      />
    );
  };

  const renderOpenHarness = (row: HarnessInstanceRowModel) => {
    const enablement = enablementOf(row);
    return (
      <HarnessInstanceEntry
        key={row.instanceId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={row.instanceId}
        driver={row.driver}
        explicitInstance={row.explicitInstance}
        isDefault={row.isDefault}
        readOnly={readOnly}
        canWriteSettings={canWriteSettings}
        liveHarness={serverHarnesses.find((candidate) => candidate.instanceId === row.instanceId)}
        isUpdateDispatching={updatingHarnessInstanceIds.has(row.instanceId)}
        showProjectOverride={enablement.projectScoped}
        projectOverridden={enablement.overridden}
        projectOverrideMixed={enablement.mixed}
        projectOverrideEffectiveEnabled={enablement.enabled}
        projectOverrideDenied={enablement.projectDenial !== undefined}
        projectOverrideDisabled={
          enablement.projectDenial !== undefined ||
          !canWriteHarnessOverride(
            session.hasError ? null : session.data,
            settings,
            projectIds,
            row.instanceId,
          )
        }
        usageLimits={usageLimitChoice(
          {
            harness: serverHarnesses.find((candidate) => candidate.instanceId === row.instanceId),
            harnesses: serverHarnesses,
            mappings: supportsUsageLimitMappings ? settings.usageLimitMappings : null,
          },
          resolveNow,
        )}
        modelPreferences={modelSettings.harnessModelPreferences?.[row.instanceId]}
        favorites={favorites}
        actions={actions}
      />
    );
  };

  const readOnlyNotice = readOnly ? (
    <Alert variant="info" role="note">
      <InfoIcon />
      <AlertTitle>
        <T>Limited permissions</T>
      </AlertTitle>
      <AlertDescription>
        {gt`This session can view ${{ environment: environmentLabel }}'s harnesses but can't change their settings.`}
      </AlertDescription>
    </Alert>
  ) : null;

  return (
    <>
      {readOnlyNotice}
      <SettingsSection
        {...searchableSetting("harnesses")}
        variant="plain"
        description={<UncheckedHarnessesNote />}
        headerAction={
          <div className="flex min-w-0 items-center gap-2">
            <HarnessLastChecked
              environmentId={environmentId}
              isRefreshing={isRefreshingHarnesses}
            />
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={isRefreshingHarnesses || !canRefreshHarnesses}
                  aria-busy={isRefreshingHarnesses}
                  onClick={refreshHarnesses}
                  aria-label={gt`Refresh harness status`}
                >
                  <RefreshIcon refreshing={isRefreshingHarnesses} />
                </Button>
              }
              label={gt`Refresh harness status`}
            />
            <HarnessUpdatesAction />
            {canAddHarness ? (
              <Button size="xs" variant="outline" onClick={openAddDialog}>
                <PlusIcon />
                <T>Add harness</T>
              </Button>
            ) : null}
          </div>
        }
      >
        <SettingsGroup
          divided={false}
          className="overflow-hidden @min-[48rem]/harnesses:grid @min-[48rem]/harnesses:h-[min(48rem,calc(100dvh-16.5rem))] @min-[48rem]/harnesses:min-h-[28rem] @min-[48rem]/harnesses:grid-cols-[15rem_minmax(0,1fr)]"
        >
          {rows.length > 0 ? (
            <div className="min-h-0 border-b border-border/60 @min-[48rem]/harnesses:border-r @min-[48rem]/harnesses:border-b-0">
              <ScrollArea scrollFade chainVerticalScroll hideScrollbars radius="none">
                <nav
                  aria-label={gt`Harnesses`}
                  className="flex w-max gap-0.5 p-1.5 @min-[48rem]/harnesses:w-full @min-[48rem]/harnesses:flex-col"
                >
                  {rows.map(renderRow)}
                </nav>
              </ScrollArea>
            </div>
          ) : null}
          <div data-harness-detail className="min-w-0 @min-[48rem]/harnesses:min-h-0">
            {openRow ? (
              <ScrollArea
                key={openRow.instanceId}
                scrollFade
                chainVerticalScroll
                className="@min-[48rem]/harnesses:h-full"
              >
                <div className="space-y-6 py-4">{renderOpenHarness(openRow)}</div>
              </ScrollArea>
            ) : (
              <p className="px-3 py-6 text-sm text-muted-foreground sm:px-4">
                {rows.length > 0 ? (
                  gt`This harness is no longer available on this device.`
                ) : (
                  <T>No harnesses yet. Add one to start working with an agent.</T>
                )}
              </p>
            )}
          </div>
        </SettingsGroup>
      </SettingsSection>

      <UsageHarnessSettings
        key={environmentId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        sources={settings.usageLimitSources}
        readOnly={readOnly}
      />

      {/* The server drops text generators under a harness allow-list. */}
      {managedPolicy?.limits?.harnesses?.allowedDrivers === undefined ? (
        <TextGeneratorsSettings
          key={`text-generators:${environmentId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          harnesses={serverHarnesses}
          readOnly={readOnly}
        />
      ) : null}

      <SettingsSection {...subsection("harnesses-advanced")}>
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
          onOpenChange={(open) => {
            setIsAddInstanceDialogOpen(open);
            if (!open && createdInstanceId.current) onOpenInstance(createdInstanceId.current);
          }}
          // Opened once the dialog closes, since it may still be signing the new account in.
          onCreated={(instanceId) => {
            createdInstanceId.current = instanceId;
          }}
          signInAfterAdding={false}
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
    candidate: Pick<ServerHarness, "driver" | "instanceId">,
    targetVersion?: string,
  ) => Promise<void>;
  readonly updateInstance: (
    instanceId: HarnessInstanceId,
    previous: HarnessInstanceConfig,
    next: HarnessInstanceConfig,
  ) => Promise<HarnessInstanceSave>;
  readonly removeInstance: (row: HarnessInstanceRowModel) => Promise<void>;
  readonly writeProjectOverride: (instanceId: HarnessInstanceId, next: boolean | undefined) => void;
  readonly updateModelPreferences: (patch: ServerSettingsPatch) => Promise<boolean>;
}

const NO_MODELS: ReadonlyArray<string> = [];

/** Stable props let this boundary return cached cards even when settings rebuild parent row elements. */
function HarnessInstanceEntry({
  environmentId,
  environmentLabel,
  instanceId,
  driver,
  explicitInstance,
  isDefault,
  readOnly,
  canWriteSettings,
  liveHarness,
  isUpdateDispatching,
  showProjectOverride,
  projectOverridden,
  projectOverrideMixed,
  projectOverrideEffectiveEnabled,
  projectOverrideDenied,
  projectOverrideDisabled,
  usageLimits,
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
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly liveHarness: ServerHarness | undefined;
  readonly isUpdateDispatching: boolean;
  readonly showProjectOverride: boolean;
  readonly projectOverridden: boolean;
  readonly projectOverrideMixed: boolean;
  readonly projectOverrideEffectiveEnabled: boolean;
  readonly projectOverrideDenied: boolean;
  readonly projectOverrideDisabled: boolean;
  readonly usageLimits: ReturnType<typeof usageLimitChoice>;
  readonly modelPreferences:
    | UnifiedSettings["harnessModelPreferences"][HarnessInstanceId]
    | undefined;
  readonly favorites: UnifiedSettings["favorites"];
  readonly actions: HarnessInstanceRowActions;
}) {
  const gt = useGT();
  const m = useMessages();
  const managedPolicy = useManagedPolicy(environmentId);
  const allProjects = useProjects();
  const secretSources = useSecretSources(environmentId);
  const acpProjects =
    liveHarness?.driver === "acpRegistry"
      ? allProjects.filter((project) => project.environmentId === environmentId)
      : undefined;
  const [storedSaves, setSaves] = useState(() => trackHarnessInstance(explicitInstance));
  const saves = observeHarnessInstance(storedSaves, explicitInstance);
  if (saves !== storedSaves) setSaves(saves);
  const instance = (saves.reply ? saves.reply.instance : explicitInstance) ?? { driver };
  const driverOption = harnessClients.get(driver);
  const hiddenModels = modelPreferences?.hiddenModels ?? NO_MODELS;
  const modelOrder = modelPreferences?.modelOrder ?? NO_MODELS;
  const favoriteModels = Arr.filterMap(favorites, (favorite) =>
    favorite.harness === instanceId ? Result.succeed(favorite.model) : Result.failVoid,
  );
  const projectOverride = showProjectOverride
    ? {
        overridden: projectOverridden,
        mixed: projectOverrideMixed,
        effectiveEnabled: projectOverrideEffectiveEnabled,
        disabled: projectOverrideDisabled,
        denial: projectOverrideDenied
          ? gt`This environment does not support this setting. Update X Code on it.`
          : undefined,
        onChange: (next: boolean) => actions.writeProjectOverride(instanceId, next),
        onReset: () => actions.writeProjectOverride(instanceId, undefined),
      }
    : undefined;
  const readInstance = useStableCallback(() => instance);
  const lastSave = useRef<Promise<HarnessInstanceConfig | undefined> | null>(null);
  // One save at a time, each on top of the one before: a save replaces the whole instance.
  const onUpdate = async (next: HarnessInstanceConfig) => {
    const previousSave = lastSave.current;
    let saved = false;
    const save = (async () => {
      const latest = (await previousSave) ?? readInstance();
      setSaves(startHarnessInstanceSave);
      const result = await actions.updateInstance(
        instanceId,
        latest,
        rebaseHarnessInstance(instance, next, latest),
      );
      saved = result.saved;
      const reply = result.saved ? result.instance : undefined;
      setSaves((current) => finishHarnessInstanceSave(current, reply ? { instance: reply } : null));
      return reply;
    })();
    lastSave.current = save;
    await save;
    if (lastSave.current === save) lastSave.current = null;
    return saved;
  };
  const onRunUpdate =
    readOnly || liveHarness === undefined
      ? undefined
      : (targetVersion: string | undefined) => {
          if (!isUpdateDispatching && !isHarnessUpdateActive(liveHarness)) {
            void actions.runHarnessUpdate(liveHarness, targetVersion);
          }
        };

  const enabled = resolveHarnessInstanceEnabled(instance);
  const codexSetupMode = driver === "codex" ? readCodexSetupMode(instance.config) : null;
  const codexSwitch =
    codexSetupMode === null
      ? null
      : describeCodexSwitch(
          { instanceId, instance, harness: liveHarness, policy: managedPolicy },
          environmentLabel,
          m,
        );
  const setupProps = {
    environmentId,
    environmentLabel,
    instanceId,
    harness: liveHarness,
    enabled,
    readOnly,
    displayName: driverOption?.label ?? liveHarness?.displayName ?? String(driver),
    ...(driver === "antigravity"
      ? { binaryPath: configuredBinaryPath(instance.config), managedRuntime: true }
      : {}),
  };
  // Managed Codex installs with its sign-in, and the others only where the server offers it.
  const programActions = useHarnessProgramActions({
    ...setupProps,
    readOnly:
      readOnly ||
      codexSetupMode === "managed" ||
      (driver !== "antigravity" && liveHarness?.setup?.canInstall !== true),
  });
  const account: ComponentProps<typeof HarnessInstanceDetail>["account"] = ({
    signInKey,
    keyRow,
  }) =>
    driver === "antigravity" ? (
      <HarnessSetupSection {...setupProps} />
    ) : codexSetupMode === "managed" ? (
      <CodexSetupSection
        environmentId={environmentId}
        instanceId={instanceId}
        harness={liveHarness}
        enabled={enabled}
        readOnly={readOnly}
      />
    ) : readOnly ? (
      keyRow
    ) : liveHarness?.setup?.canInstall ? (
      // The server offers install only for the default command, so no binary path is custom here.
      <HarnessSetupSection {...setupProps} signInKey={signInKey} keyRow={keyRow} />
    ) : keyRow ? (
      keyRow
    ) : liveHarness && canManageHarnessAccount(liveHarness) ? (
      <HarnessAuthenticationSection
        key={`${environmentId}:${instanceId}`}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={instanceId}
        harness={liveHarness}
        readOnly={readOnly}
        signInKey={signInKey}
      />
    ) : signInKey ? (
      <SettingsRow
        title={gt`Account`}
        description={
          driver === "cursor" && liveHarness?.setup?.canAuthenticate === false
            ? gt`Uses the CURSOR_API_KEY set on ${{ environment: environmentLabel }}.`
            : liveHarness && !liveHarness.enabled
              ? harnessAccountStatus(liveHarness, null, { discovering: false }, m)
              : undefined
        }
        control={
          <Button size="sm" variant="outline" onClick={signInKey.onUse}>
            {signInKey.action}
          </Button>
        }
      />
    ) : null;

  return (
    <HarnessInstanceDetail
      environmentId={environmentId}
      instanceId={instanceId}
      instance={instance}
      driverOption={driverOption}
      harness={liveHarness}
      readOnly={readOnly}
      canWriteSettings={canWriteSettings}
      accountSwitch={
        codexSwitch === null ? null : (
          <CodexCliSwitchRow offer={codexSwitch} readOnly={readOnly} onUpdate={onUpdate} />
        )
      }
      usageLimits={
        usageLimits === null ? null : (
          <UsageLimitChoiceRow
            environmentId={environmentId}
            instanceId={instanceId}
            choice={usageLimits}
            readOnly={!canWriteSettings}
          />
        )
      }
      projectOverride={projectOverride}
      secretSources={secretSources}
      account={account}
      managedRuntime={
        codexSetupMode === "managed" ? (
          <CodexManagedRuntimeFields
            environmentId={environmentId}
            instanceId={instanceId}
            harness={liveHarness}
          />
        ) : null
      }
      acpProjects={acpProjects}
      hiddenModels={hiddenModels}
      favoriteModels={favoriteModels}
      modelMentionOverrides={modelPreferences?.mentions}
      modelOrder={modelOrder}
      isUpdateDispatching={isUpdateDispatching}
      onUpdate={onUpdate}
      onRemove={
        isDefault && explicitInstance === undefined
          ? undefined
          : {
              kind: isDefault ? "reset" : "remove",
              run: () =>
                void actions.removeInstance({ instanceId, driver, explicitInstance, isDefault }),
            }
      }
      programActions={programActions}
      onRunUpdate={onRunUpdate}
      onAcceptUrlAuth={
        readOnly ? undefined : (action) => actions.acceptUrlAuthentication(instanceId, action)
      }
      onHiddenModelsChange={(next, affectedModels) => {
        const hidden = new Set(next);
        return actions.updateModelPreferences({
          setModelsHidden: affectedModels.map((model) => ({
            harness: instanceId,
            model,
            hidden: hidden.has(model),
          })),
        });
      }}
      onToggleFavorite={(model) => {
        void actions.updateModelPreferences({
          setModelFavorites: [
            { harness: instanceId, model, favorite: !favoriteModels.includes(model) },
          ],
        });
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
    />
  );
}
