import {
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
  resolveHarnessInstanceInitials,
  shouldShowInstanceBadge,
} from "@xcode/client-runtime/state/harness-instance-display";
import { msg, type M, mSource } from "gt-react-native";

import type {
  ModelCapabilities,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ServerConfig as XcodeServerConfig,
} from "@xcode/contracts";
import {
  isManagedDriverAllowed,
  isHarnessDriverKind,
  modelProviderLabel,
  resolveReportedHarnessEnabled,
} from "@xcode/contracts";
import { normalizeSelectionOptions } from "@xcode/shared/model";
import { resolveModelShortName } from "@xcode/client-runtime/harness-clients";
import { resolveHarnessesForCwd } from "@xcode/client-runtime/harnessSkills";
import { resolveUnstartedThreadModelSelection } from "@xcode/client-runtime/state/unstarted-thread-model";
import { withStoredModelOptions } from "@xcode/client-runtime/model-option-memory";

/** The contracts `disallowedHarnessMessage` English, as translatable sentences. */
function disallowedHarnessText(m: M, organization: string | undefined, label: string): string {
  return organization === undefined
    ? m(msg`Your organization policy does not allow the ${{ label }} harness.`)
    : m(msg`${{ organization }}'s policy does not allow the ${{ label }} harness.`);
}
export type ModelOption = {
  readonly key: string;
  /** The catalog slug. `selection.model` can be a saved alias of it; hide and favorite by slug. */
  readonly slug: string;
  readonly label: string;
  readonly shortName?: string;
  readonly subtitle: string;
  readonly harnessKey: string;
  readonly harnessLabel: string;
  readonly harnessDriver: string;
  readonly supportsAudioInput?: boolean;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly harnessIconUrl?: string | undefined;
  readonly harnessBadge?: {
    readonly displayName: string;
    readonly accentColor?: string;
    readonly showBadge: boolean;
    readonly initials: string;
  };
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
  readonly notice?: string;
  readonly isUnavailable?: boolean;
  readonly isRetired?: boolean;
  readonly isHidden?: boolean;
  readonly capabilities: ModelCapabilities | null;
  readonly selection: ModelSelection;
  readonly harnessUpdateRequired?: HarnessUpdateRequired;
  readonly harnessProviders?: XcodeServerConfig["harnesses"][number]["providers"];
};

type HarnessUpdateRequired = Pick<
  XcodeServerConfig["harnesses"][number],
  "driver" | "updateRequiredModels" | "versionAdvisory"
>;

export type HarnessGroup = {
  readonly harnessKey: string;
  readonly harnessLabel: string;
  readonly models: ReadonlyArray<ModelOption>;
  readonly updateRequired?: HarnessUpdateRequired;
  readonly providers?: ModelOption["harnessProviders"];
};

function harnessDisplayLabel(harness: {
  readonly displayName?: string | undefined;
  readonly driver: string;
  readonly instanceId: string;
}): string {
  if (harness.displayName) return harness.displayName;
  if (harness.driver === "codex") return "Codex";
  if (harness.driver === "claudeAgent") return "Claude";
  if (harness.driver === "pi") return "Pi";
  return harness.instanceId;
}

function isHarnessEnabledForProject(
  config: XcodeServerConfig | null | undefined,
  harness: XcodeServerConfig["harnesses"][number] | undefined,
  projectId: ProjectId | null,
): boolean {
  if (!harness) {
    return false;
  }
  return config?.settings
    ? resolveReportedHarnessEnabled(config.settings, projectId, harness)
    : harness.enabled;
}

function isProjectDisabledOverride(
  config: XcodeServerConfig | null | undefined,
  instanceId: ModelSelection["instanceId"],
  projectId: ProjectId | null,
): boolean {
  if (!projectId || !config?.settings) {
    return false;
  }
  return (
    config.settings.projectSettingsOverrides[projectId]?.harnessInstances?.[instanceId]?.enabled ===
    false
  );
}

function isDisabledForProject(
  config: XcodeServerConfig | null | undefined,
  harness: XcodeServerConfig["harnesses"][number] | undefined,
  instanceId: ModelSelection["instanceId"],
  projectId: ProjectId | null,
): boolean {
  if (isProjectDisabledOverride(config, instanceId, projectId)) {
    return true;
  }
  return harness !== undefined && !isHarnessEnabledForProject(config, harness, projectId);
}

function selectionDriver(
  config: XcodeServerConfig | null | undefined,
  instanceId: ModelSelection["instanceId"],
): string | undefined {
  return (
    config?.harnesses.find((candidate) => candidate.instanceId === instanceId)?.driver ??
    config?.settings?.harnessInstances[instanceId]?.driver
  );
}

/** Whether the environment's managed policy leaves this driver out; the server refuses its turns. */
function isDriverDisallowed(
  config: XcodeServerConfig | null | undefined,
  driver: string | undefined,
) {
  // Most environments have no policy, and the driver kind check runs a schema per harness.
  const policy = config?.managedPolicy;
  return (
    policy !== undefined &&
    driver !== undefined &&
    isHarnessDriverKind(driver) &&
    !isManagedDriverAllowed(policy, driver)
  );
}

const configsForCwd = new WeakMap<XcodeServerConfig, Map<string | null, XcodeServerConfig>>();

/**
 * The config as a project at `cwd` sees it, with that project's own harness models. The same
 * config and cwd give the same object, so options built from it stay cached.
 */
export function serverConfigForCwd<C extends XcodeServerConfig | null | undefined>(
  config: C,
  cwd: string | null,
): C {
  if (!config) return config;
  let byCwd = configsForCwd.get(config);
  if (!byCwd) {
    byCwd = new Map();
    configsForCwd.set(config, byCwd);
  }
  let resolved = byCwd.get(cwd);
  if (!resolved) {
    const harnesses = resolveHarnessesForCwd(config.harnesses, cwd);
    resolved = harnesses === config.harnesses ? config : { ...config, harnesses };
    byCwd.set(cwd, resolved);
  }
  return resolved as C;
}

/** A saved selection can name a model by an alias, such as Antigravity's default. */
export function findSelectedModel(
  harness: XcodeServerConfig["harnesses"][number] | undefined,
  model: string,
) {
  return (
    harness?.models.find((candidate) => candidate.slug === model) ??
    harness?.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/** Require explicit projectId or null so omissions cannot bypass project provider disablement. */
export function isModelSelectionUnavailable(
  config: XcodeServerConfig | null | undefined,
  selection: ModelSelection | null | undefined,
  projectId: ProjectId | null,
): boolean {
  if (!config || !selection) {
    return false;
  }
  const harness = config.harnesses.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (isDisabledForProject(config, harness, selection.instanceId, projectId)) {
    return true;
  }
  const driver = harness?.driver ?? config.settings?.harnessInstances[selection.instanceId]?.driver;
  if (isDriverDisallowed(config, driver)) {
    return true;
  }
  return (
    driver === "antigravity" &&
    (!harness ||
      !harness.installed ||
      harness.auth.status === "unauthenticated" ||
      harness.availability === "unavailable" ||
      !findSelectedModel(harness, selection.model))
  );
}

export function describeUnavailableModelSelection(
  config: XcodeServerConfig | null | undefined,
  selection: ModelSelection,
  projectId: ProjectId | null,
  m: M = mSource,
): { readonly title: string; readonly detail: string } {
  const harness = config?.harnesses.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const driver = selectionDriver(config, selection.instanceId);
  if (isDriverDisallowed(config, driver)) {
    const label = harnessDisplayLabel({
      driver: driver ?? selection.instanceId,
      displayName:
        harness?.displayName ??
        config?.settings?.harnessInstances[selection.instanceId]?.displayName,
      instanceId: selection.instanceId,
    });
    return {
      title: m(msg("Harness not allowed")),
      detail: m(
        msg`${{ message: disallowedHarnessText(m, config?.managedPolicy?.organization, label) }} Choose another model.`,
      ),
    };
  }
  return isDisabledForProject(config, harness, selection.instanceId, projectId)
    ? {
        title: m(msg("Model turned off for this project")),
        detail: m(msg("Turn it back on from web or desktop, or choose another model.")),
      }
    : {
        title: m(msg`${{ harness: "Antigravity" }} model unavailable`),
        detail: m(
          msg`Set up ${{ harness: "Antigravity" }} on web or desktop, or choose another model.`,
        ),
      };
}

export function resolveSelectableModelSelection(
  config: XcodeServerConfig | null | undefined,
  selection: ModelSelection | null,
  projectId: ProjectId | null,
): ModelSelection | null {
  if (!selection || !config) {
    return selection;
  }
  const harness = config.harnesses.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const driver = harness?.driver ?? config.settings?.harnessInstances[selection.instanceId]?.driver;
  // The new-thread picker never lists a hidden model, so a remembered one is stale.
  const model = findSelectedModel(harness, selection.model);
  if (
    model &&
    !model.isCustom &&
    config.settings?.harnessModelPreferences?.[selection.instanceId]?.hiddenModels?.includes(
      model.slug,
    )
  ) {
    return null;
  }
  if (driver === "antigravity") {
    return isProjectDisabledOverride(config, selection.instanceId, projectId) ? null : selection;
  }
  return harness &&
    isHarnessEnabledForProject(config, harness, projectId) &&
    harness.installed &&
    harness.auth.status !== "unauthenticated"
    ? normalizeSelectionOptions(selection, driver, model?.capabilities)
    : null;
}

export function resolveDefaultableModelSelection(
  config: XcodeServerConfig | null | undefined,
  selection: ModelSelection | null,
  projectId: ProjectId | null,
): ModelSelection | null {
  const usable = resolveSelectableModelSelection(config, selection, projectId);
  if (!usable || !config) {
    return usable;
  }
  const harness = config.harnesses.find((candidate) => candidate.instanceId === usable.instanceId);
  const model = harness?.models.find((candidate) => candidate.slug === usable.model);
  return harness?.driver !== "antigravity" && model?.isLegacy === true ? null : usable;
}

export function resolveNewTaskModelSelection(input: {
  readonly draftSelection: ModelSelection | null;
  readonly projectDefaultSelection: ModelSelection | null;
  readonly stickySelection: ModelSelection | null;
  readonly modelOptions: ReadonlyArray<ModelOption>;
}): ModelSelection | null {
  return (
    input.draftSelection ??
    input.projectDefaultSelection ??
    input.stickySelection ??
    input.modelOptions.find((option) => option.isDefault && !option.isUnavailable)?.selection ??
    input.modelOptions.find((option) => !option.isUnavailable)?.selection ??
    null
  );
}

/** The thread's model, or the first usable one when its unstarted seed's agent can't run. */
export function resolveThreadModelSelection(
  config: XcodeServerConfig | null | undefined,
  thread: Parameters<typeof resolveUnstartedThreadModelSelection>[0] & {
    readonly projectId: ProjectId;
  },
): ModelSelection {
  return resolveUnstartedThreadModelSelection(thread, config?.harnesses ?? [], () =>
    resolveNewTaskModelSelection({
      draftSelection: null,
      projectDefaultSelection: null,
      stickySelection: null,
      modelOptions: buildModelOptions(config, null, undefined, thread.projectId),
    }),
  );
}

// Rows built after a pick on another instance carry no options for the thread's own model.
export function withStoredThreadModelOptions(
  option: ModelOption,
  stored: ModelSelection,
): ModelSelection {
  return normalizeSelectionOptions(
    withStoredModelOptions(option.selection, stored),
    option.harnessDriver,
    option.capabilities,
  );
}

// A config is replaced, never changed, when the server pushes one. Thread screens, drafts and
// settings each rebuild options for every model it offers, hundreds with some harnesses.
const modelOptionsCache = new WeakMap<XcodeServerConfig, Map<string, ReadonlyArray<ModelOption>>>();

export function buildModelOptions(
  config: XcodeServerConfig | null | undefined,
  fallbackModelSelection: ModelSelection | null,
  harnessInstanceId: ModelSelection["instanceId"] | undefined,
  projectId: ProjectId | null,
  includeHidden = false,
): ReadonlyArray<ModelOption> {
  if (!config) {
    return computeModelOptions(
      config,
      fallbackModelSelection,
      harnessInstanceId,
      projectId,
      includeHidden,
    );
  }
  let byArguments = modelOptionsCache.get(config);
  if (!byArguments) {
    byArguments = new Map();
    modelOptionsCache.set(config, byArguments);
  }
  const key = JSON.stringify([
    fallbackModelSelection,
    harnessInstanceId ?? null,
    projectId,
    includeHidden,
  ]);
  let options = byArguments.get(key);
  if (!options) {
    options = computeModelOptions(
      config,
      fallbackModelSelection,
      harnessInstanceId,
      projectId,
      includeHidden,
    );
    byArguments.set(key, options);
  }
  return options;
}

function computeModelOptions(
  config: XcodeServerConfig | null | undefined,
  fallbackModelSelection: ModelSelection | null,
  harnessInstanceId: ModelSelection["instanceId"] | undefined,
  projectId: ProjectId | null,
  includeHidden: boolean,
): ReadonlyArray<ModelOption> {
  const options = new Map<string, ModelOption>();
  const lockedHarness = config?.harnesses.find(
    (harness) => harness.instanceId === harnessInstanceId,
  );
  const matchesLockedHarness = (harness: XcodeServerConfig["harnesses"][number]) => {
    if (harnessInstanceId === undefined || harness.instanceId === harnessInstanceId) return true;
    if (!lockedHarness || harness.driver !== lockedHarness.driver) return false;
    const groupKey = lockedHarness.continuation?.groupKey;
    if (groupKey) return harness.continuation?.groupKey === groupKey;
    return harness.driver !== "antigravity";
  };
  const registryAgentId = (instanceId: ModelSelection["instanceId"]) => {
    const configValue = config?.settings?.harnessInstances[instanceId]?.config;
    if (configValue === null || typeof configValue !== "object") return undefined;
    const agentId = "agentId" in configValue ? configValue.agentId : undefined;
    return "source" in configValue && configValue.source === "local"
      ? undefined
      : typeof agentId === "string"
        ? agentId.trim() || undefined
        : undefined;
  };
  const badgeEntries = (config?.harnesses ?? []).map((harness) => ({
    instanceId: harness.instanceId,
    displayName: resolveHarnessInstanceDisplayName(harness),
    driverKind: harness.driver,
    enabled: harness.enabled,
    acpRegistryAgentId: registryAgentId(harness.instanceId),
  }));
  const harnessBadgeFor = (instanceId: ModelSelection["instanceId"]) => {
    const snapshot = config?.harnesses.find((harness) => harness.instanceId === instanceId);
    const instance = config?.settings?.harnessInstances[instanceId];
    const driver = snapshot?.driver ?? instance?.driver;
    if (!driver) return undefined;
    const accentColor = normalizeHarnessAccentColor(snapshot?.accentColor ?? instance?.accentColor);
    const entry = {
      instanceId,
      displayName: resolveHarnessInstanceDisplayName({
        instanceId,
        driver,
        displayName: snapshot?.displayName ?? instance?.displayName,
      }),
      driverKind: driver,
      acpRegistryAgentId: registryAgentId(instanceId),
      enabled: snapshot?.enabled ?? instance?.enabled ?? false,
    };
    return {
      displayName: entry.displayName,
      ...(accentColor ? { accentColor } : {}),
      showBadge: shouldShowInstanceBadge({ ...entry, accentColor }, badgeEntries),
      initials: resolveHarnessInstanceInitials(entry, badgeEntries),
    };
  };

  for (const harness of config?.harnesses ?? []) {
    if (
      !matchesLockedHarness(harness) ||
      isDriverDisallowed(config, harness.driver) ||
      !isHarnessEnabledForProject(config, harness, projectId) ||
      !harness.installed ||
      harness.auth.status === "unauthenticated" ||
      (harness.driver === "antigravity" && harness.availability === "unavailable")
    ) {
      continue;
    }

    const harnessLabel = resolveHarnessInstanceDisplayName(harness);
    const harnessBadge = harnessBadgeFor(harness.instanceId);
    const updateRequired = harness.updateRequiredModels?.length
      ? {
          driver: harness.driver,
          updateRequiredModels: harness.updateRequiredModels,
          ...(harness.versionAdvisory ? { versionAdvisory: harness.versionAdvisory } : {}),
        }
      : undefined;
    const preferences = config?.settings?.harnessModelPreferences?.[harness.instanceId];
    const hiddenModels = new Set(preferences?.hiddenModels ?? []);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    const models = harness.models.filter(
      (model) => includeHidden || model.isCustom || !hiddenModels.has(model.slug),
    );
    if (order.size > 0)
      models.sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
    for (const model of models) {
      const key = `${harness.instanceId}:${model.slug}`;
      const shortName = resolveModelShortName(model, harness.driver);
      options.set(key, {
        key,
        slug: model.slug,
        label: model.name,
        ...(shortName ? { shortName } : {}),
        subtitle: modelProviderLabel(harness.driver, model) ?? "",
        harnessKey: harness.instanceId,
        harnessLabel,
        harnessDriver: harness.driver,
        ...(model.supportsAudioInput ? { supportsAudioInput: true } : {}),
        harnessBadge,
        ...(harness.supportedRuntimeModes === undefined
          ? {}
          : { supportedRuntimeModes: harness.supportedRuntimeModes }),
        ...(harness.iconUrl ? { harnessIconUrl: harness.iconUrl } : {}),
        isHidden: !model.isCustom && hiddenModels.has(model.slug),
        isDefault: model.isDefault === true,
        isLegacy: model.isLegacy === true,
        ...(model.notice ? { notice: model.notice } : {}),
        ...(updateRequired ? { harnessUpdateRequired: updateRequired } : {}),
        ...(harness.providers?.length ? { harnessProviders: harness.providers } : {}),
        capabilities: model.capabilities,
        selection: { instanceId: harness.instanceId, model: model.slug },
      });
    }
  }

  if (
    fallbackModelSelection &&
    (harnessInstanceId === undefined || fallbackModelSelection.instanceId === harnessInstanceId)
  ) {
    const harness = config?.harnesses.find(
      (candidate) => candidate.instanceId === fallbackModelSelection.instanceId,
    );
    const model = findSelectedModel(harness, fallbackModelSelection.model);
    const slug = model?.slug ?? fallbackModelSelection.model;
    const key = `${fallbackModelSelection.instanceId}:${slug}`;
    const existing = options.get(key);
    if (existing) {
      options.set(key, {
        ...existing,
        selection: normalizeSelectionOptions(
          fallbackModelSelection,
          existing.harnessDriver,
          existing.capabilities,
        ),
      });
    } else if (
      // A hidden model adds no row. Hidden models are saved by slug, also for a saved alias.
      model?.isCustom ||
      !config?.settings?.harnessModelPreferences?.[
        fallbackModelSelection.instanceId
      ]?.hiddenModels?.includes(slug)
    ) {
      const instanceConfig = config?.settings?.harnessInstances[fallbackModelSelection.instanceId];
      const harnessDriver =
        harness?.driver ?? instanceConfig?.driver ?? fallbackModelSelection.instanceId;
      const harnessBadge = harnessBadgeFor(fallbackModelSelection.instanceId);
      const harnessLabel =
        harnessBadge?.displayName ??
        harnessDisplayLabel({
          driver: harnessDriver,
          displayName: harness?.displayName ?? instanceConfig?.displayName,
          instanceId: fallbackModelSelection.instanceId,
        });
      const shortName = model
        ? resolveModelShortName(model, isHarnessDriverKind(harnessDriver) ? harnessDriver : null)
        : undefined;
      options.set(key, {
        key,
        slug,
        label: model?.name ?? fallbackModelSelection.model,
        ...(shortName ? { shortName } : {}),
        subtitle:
          model && isHarnessDriverKind(harnessDriver)
            ? (modelProviderLabel(harnessDriver, model) ?? "")
            : "",
        harnessKey: fallbackModelSelection.instanceId,
        harnessLabel,
        harnessDriver,
        harnessBadge,
        isDefault: false,
        isLegacy: model?.isLegacy === true,
        ...(model?.notice ? { notice: model.notice } : {}),
        isRetired: !model && harness?.installed === true && harness.models.length > 0,
        ...(isModelSelectionUnavailable(config, fallbackModelSelection, projectId) ||
        (harness !== undefined && !isHarnessEnabledForProject(config, harness, projectId)) ||
        harness?.updateRequiredModels?.some((gated) => gated.slug === slug)
          ? { isUnavailable: true }
          : {}),
        capabilities: model?.capabilities ?? null,
        selection: fallbackModelSelection,
      });
    }
  }

  return [...options.values()];
}

export function groupByHarness(options: ReadonlyArray<ModelOption>): ReadonlyArray<HarnessGroup> {
  const groups = new Map<
    string,
    {
      harnessLabel: string;
      models: ModelOption[];
      updateRequired: HarnessUpdateRequired | undefined;
      providers: ModelOption["harnessProviders"];
    }
  >();
  for (const option of options) {
    const existing = groups.get(option.harnessKey);
    if (existing) {
      existing.models.push(option);
      existing.updateRequired ??= option.harnessUpdateRequired;
      existing.providers ??= option.harnessProviders;
    } else {
      groups.set(option.harnessKey, {
        harnessLabel: option.harnessLabel,
        models: [option],
        updateRequired: option.harnessUpdateRequired,
        providers: option.harnessProviders,
      });
    }
  }

  return [...groups.entries()].map(([harnessKey, group]) => ({
    harnessKey,
    harnessLabel: group.harnessLabel,
    models: group.models,
    ...(group.updateRequired ? { updateRequired: group.updateRequired } : {}),
    ...(group.providers ? { providers: group.providers } : {}),
  }));
}
