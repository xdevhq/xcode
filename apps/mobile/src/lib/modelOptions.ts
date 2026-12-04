import {
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@xcode/client-runtime/state/harness-instance-display";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";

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
  resolveProjectHarnessInstanceEnabled,
} from "@xcode/contracts";
import {
  buildExplicitHarnessOptionSelectionsFromDescriptors,
  getHarnessOptionDescriptors,
} from "@xcode/shared/model";
import { resolveModelShortName } from "@xcode/client-runtime/harness-clients";
import { resolveHarnessesForCwd } from "@xcode/client-runtime/harnessSkills";

/** The contracts `disallowedHarnessMessage` English, as translatable sentences. */
function disallowedHarnessText(organization: string | undefined, label: string): string {
  return organization === undefined
    ? m(msg("Your organization policy does not allow the {label} harness.", { label }))
    : m(
        msg("{organization}''s policy does not allow the {label} harness.", {
          organization,
          label,
        }),
      );
}
export type ModelOption = {
  readonly key: string;
  readonly label: string;
  readonly shortName?: string;
  readonly subtitle: string;
  readonly harnessKey: string;
  readonly harnessLabel: string;
  readonly harnessDriver: string;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly harnessIconUrl?: string | undefined;
  readonly harnessBadge?: {
    readonly displayName: string;
    readonly accentColor?: string;
    readonly showBadge: boolean;
  };
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
  readonly isUnavailable?: boolean;
  readonly isHidden?: boolean;
  readonly canHide?: boolean;
  readonly capabilities: ModelCapabilities | null;
  readonly selection: ModelSelection;
  readonly harnessUpdateRequired?: HarnessUpdateRequired;
  readonly providerProviders?: XcodeServerConfig["harnesses"][number]["providers"];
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
  readonly providers?: ModelOption["providerProviders"];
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
  harness:
    | { readonly instanceId: ModelSelection["instanceId"]; readonly enabled: boolean }
    | undefined,
  projectId: ProjectId | null,
): boolean {
  if (!harness) {
    return false;
  }
  return config?.settings
    ? resolveProjectHarnessInstanceEnabled(config.settings, projectId, harness.instanceId)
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
  harness:
    | { readonly instanceId: ModelSelection["instanceId"]; readonly enabled: boolean }
    | undefined,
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
  return (
    driver !== undefined &&
    isHarnessDriverKind(driver) &&
    !isManagedDriverAllowed(config?.managedPolicy, driver)
  );
}

function normalizeSelectionOptions(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null,
): ModelSelection {
  if (!capabilities) {
    return selection;
  }
  if (!selection.options?.length) {
    return { instanceId: selection.instanceId, model: selection.model };
  }
  const options = buildExplicitHarnessOptionSelectionsFromDescriptors(
    getHarnessOptionDescriptors({
      caps: capabilities,
      selections: selection.options,
    }),
    selection.options,
  );
  return options
    ? { ...selection, options }
    : {
        instanceId: selection.instanceId,
        model: selection.model,
      };
}

/** The config as a project at `cwd` sees it, with that project's own provider models. */
export function serverConfigForCwd<C extends XcodeServerConfig | null | undefined>(
  config: C,
  cwd: string | null,
): C {
  if (!config) return config;
  const harnesses = resolveHarnessesForCwd(config.harnesses, cwd);
  return harnesses === config.harnesses ? config : { ...config, harnesses };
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
      !harness.models.some((model) => model.slug === selection.model))
  );
}

export function describeUnavailableModelSelection(
  config: XcodeServerConfig | null | undefined,
  selection: ModelSelection,
  projectId: ProjectId | null,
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
        msg("{message} Choose another model.", {
          message: disallowedHarnessText(config?.managedPolicy?.organization, label),
        }),
      ),
    };
  }
  return isDisabledForProject(config, harness, selection.instanceId, projectId)
    ? {
        title: m(msg("Model turned off for this project")),
        detail: m(msg("Turn it back on from web or desktop, or choose another model.")),
      }
    : {
        title: m(msg("{provider} model unavailable", { provider: "Antigravity" })),
        detail: m(
          msg("Set up {provider} on web or desktop, or choose another model.", {
            provider: "Antigravity",
          }),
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
  if (driver === "antigravity") {
    return isProjectDisabledOverride(config, selection.instanceId, projectId) ? null : selection;
  }
  return harness &&
    isHarnessEnabledForProject(config, harness, projectId) &&
    harness.installed &&
    harness.auth.status !== "unauthenticated"
    ? selection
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

// Rows built after a pick on another instance carry no options for the thread's own model.
export function withStoredThreadModelOptions(
  selection: ModelSelection,
  stored: ModelSelection,
): ModelSelection {
  if (
    (selection.options?.length ?? 0) > 0 ||
    !stored.options?.length ||
    selection.instanceId !== stored.instanceId ||
    selection.model !== stored.model
  ) {
    return selection;
  }
  return { ...selection, options: stored.options };
}

export function buildModelOptions(
  config: XcodeServerConfig | null | undefined,
  fallbackModelSelection: ModelSelection | null,
  harnessInstanceId: ModelSelection["instanceId"] | undefined,
  projectId: ProjectId | null,
  includeHidden = false,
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
    return {
      displayName: resolveHarnessInstanceDisplayName({
        instanceId,
        driver,
        displayName: snapshot?.displayName ?? instance?.displayName,
      }),
      ...(accentColor ? { accentColor } : {}),
      showBadge: shouldShowInstanceBadge(
        {
          driverKind: driver,
          accentColor,
          acpRegistryAgentId: registryAgentId(instanceId),
          enabled: snapshot?.enabled ?? instance?.enabled ?? false,
        },
        badgeEntries,
      ),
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

    const harnessLabel = harnessDisplayLabel(harness);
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
        label: model.name,
        ...(shortName ? { shortName } : {}),
        subtitle: modelProviderLabel(harness.driver, model) ?? "",
        harnessKey: harness.instanceId,
        harnessLabel,
        harnessDriver: harness.driver,
        harnessBadge,
        ...(harness.supportedRuntimeModes === undefined
          ? {}
          : { supportedRuntimeModes: harness.supportedRuntimeModes }),
        ...(harness.iconUrl ? { harnessIconUrl: harness.iconUrl } : {}),
        isHidden: !model.isCustom && hiddenModels.has(model.slug),
        canHide: !model.isCustom,
        isDefault: model.isDefault === true,
        isLegacy: model.isLegacy === true,
        ...(updateRequired ? { harnessUpdateRequired: updateRequired } : {}),
        ...(harness.providers?.length ? { providerProviders: harness.providers } : {}),
        capabilities: model.capabilities,
        selection: normalizeSelectionOptions(
          {
            instanceId: harness.instanceId,
            model: model.slug,
          },
          model.capabilities,
        ),
      });
    }
  }

  if (
    fallbackModelSelection &&
    (harnessInstanceId === undefined || fallbackModelSelection.instanceId === harnessInstanceId) &&
    (!config?.settings?.harnessModelPreferences?.[
      fallbackModelSelection.instanceId
    ]?.hiddenModels?.includes(fallbackModelSelection.model) ||
      config?.harnesses
        .find((harness) => harness.instanceId === fallbackModelSelection.instanceId)
        ?.models.find((model) => model.slug === fallbackModelSelection.model)?.isCustom)
  ) {
    const key = `${fallbackModelSelection.instanceId}:${fallbackModelSelection.model}`;
    const existing = options.get(key);
    if (existing) {
      options.set(key, {
        ...existing,
        selection:
          existing.harnessDriver === "antigravity"
            ? fallbackModelSelection
            : normalizeSelectionOptions(fallbackModelSelection, existing.capabilities),
      });
    } else {
      const harness = config?.harnesses.find(
        (candidate) => candidate.instanceId === fallbackModelSelection.instanceId,
      );
      const instanceConfig = config?.settings?.harnessInstances[fallbackModelSelection.instanceId];
      const model = harness?.models.find(
        (candidate) => candidate.slug === fallbackModelSelection.model,
      );
      const harnessDriver =
        harness?.driver ?? instanceConfig?.driver ?? fallbackModelSelection.instanceId;
      const harnessLabel = harnessDisplayLabel({
        driver: harnessDriver,
        displayName: harness?.displayName ?? instanceConfig?.displayName,
        instanceId: fallbackModelSelection.instanceId,
      });
      const shortName = model
        ? resolveModelShortName(model, isHarnessDriverKind(harnessDriver) ? harnessDriver : null)
        : undefined;
      options.set(key, {
        key,
        label: model?.name ?? fallbackModelSelection.model,
        ...(shortName ? { shortName } : {}),
        subtitle:
          model && isHarnessDriverKind(harnessDriver)
            ? (modelProviderLabel(harnessDriver, model) ?? "")
            : "",
        harnessKey: fallbackModelSelection.instanceId,
        harnessLabel,
        harnessDriver,
        harnessBadge: harnessBadgeFor(fallbackModelSelection.instanceId),
        isDefault: false,
        isLegacy: model?.isLegacy === true,
        ...(isModelSelectionUnavailable(config, fallbackModelSelection, projectId) ||
        (harness !== undefined && !isHarnessEnabledForProject(config, harness, projectId)) ||
        harness?.updateRequiredModels?.some((gated) => gated.slug === fallbackModelSelection.model)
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
      providers: ModelOption["providerProviders"];
    }
  >();
  for (const option of options) {
    const existing = groups.get(option.harnessKey);
    if (existing) {
      existing.models.push(option);
      existing.updateRequired ??= option.harnessUpdateRequired;
      existing.providers ??= option.providerProviders;
    } else {
      groups.set(option.harnessKey, {
        harnessLabel: option.harnessLabel,
        models: [option],
        updateRequired: option.harnessUpdateRequired,
        providers: option.providerProviders,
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
