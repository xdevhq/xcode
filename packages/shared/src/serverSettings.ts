import type { ModelPreferences } from "@xcode/contracts/settings";
import {
  codexMcpToolApprovalKey,
  DEFAULT_MODEL_BY_HARNESS,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_HARNESS,
  defaultInstanceIdForDriver,
  globalIdleCompaction,
  type IdleCompactionMode,
  isHarnessAvailable,
  isHarnessCheckoutInvestigationCapable,
  resolveProjectHarnessInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  textGeneratorForSelection,
  isHarnessTextGenerationCapable,
  type McpServerName,
  type McpServerProjectOverride,
  type ModelSelection,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  ProjectSettingsOverrides,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
  ServerSettings,
  type ServerSettingsPatch,
  withIdleCompaction,
} from "@xcode/contracts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { deepMerge } from "./Struct.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection, readCustomModelEntries } from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

// Only observability: a value the server migrates on load elsewhere in the file must not drop it.
const ServerObservabilitySettingsJson = fromLenientJson(
  Schema.Struct({ observability: ServerSettings.fields.observability }),
);
const decodeServerObservabilitySettingsJson = Schema.decodeUnknownOption(
  ServerObservabilitySettingsJson,
);

export function isModelSelectionHarnessEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  return resolveTextGenerationSelectionEnabled(settings, null, selection.instanceId);
}

const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "muse",
  "pi",
  "opencode",
  "antigravity",
].map((driver) => HarnessDriverKind.make(driver));

/** Configured instances come after every default instance, so they only win when no default qualifies. */
export function fallbackTextGenerationModelSelection(
  harnessInstances: ServerSettings["harnessInstances"],
  isEnabled: (instanceId: HarnessInstanceId, driver: HarnessDriverKind, model: string) => boolean,
  options?: { readonly defaultModelSelection?: ModelSelection | null },
): ModelSelection | null {
  const threadDefault = options?.defaultModelSelection;
  // The thread default's custom model wins on its instance; the driver default still serves when that model is unusable.
  const selectionsFor = (instanceId: HarnessInstanceId, driver: HarnessDriverKind) => {
    const instance = harnessInstances[instanceId];
    if (instance && instance.driver !== driver) return [];
    const config = instance?.config as { customModels?: unknown } | undefined;
    const driverDefault = { instanceId, model: defaultTextGenerationModel(driver) };
    return threadDefault?.instanceId === instanceId &&
      readCustomModelEntries(config?.customModels).some(
        (entry) => entry.slug === threadDefault.model,
      )
      ? [threadDefault, driverDefault]
      : [driverDefault];
  };
  const candidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...Object.entries(harnessInstances).flatMap(([instanceId, instance]) =>
      TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
        ? [[HarnessInstanceId.make(instanceId), instance.driver] as const]
        : [],
    ),
  ];
  for (const [instanceId, driver] of candidates) {
    for (const selection of selectionsFor(instanceId, driver)) {
      if (isEnabled(instanceId, driver, selection.model)) return selection;
    }
  }
  return null;
}

function defaultTextGenerationModel(driver: HarnessDriverKind): string {
  return (
    DEFAULT_TEXT_GENERATION_MODEL_BY_HARNESS[driver] ??
    DEFAULT_MODEL_BY_HARNESS[driver] ??
    DEFAULT_TEXT_GENERATION_MODEL
  );
}

/** A text generator, or a provider whose snapshot can generate text; no snapshots trusts settings. */
function isTextGenerationTargetUsable(
  settings: ServerSettings,
  harnesses: ReadonlyArray<ServerHarness> | undefined,
  instanceId: HarnessInstanceId,
): boolean {
  if (harnesses === undefined || textGeneratorForSelection(settings, instanceId) !== undefined) {
    return true;
  }
  const harness = harnesses.find((candidate) => candidate.instanceId === instanceId);
  return (
    harness?.enabled === true &&
    isHarnessAvailable(harness) &&
    isHarnessTextGenerationCapable(harness)
  );
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  harnesses: ReadonlyArray<ServerHarness> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;
  return selection &&
    resolveTextGenerationSelectionEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, harnesses, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

function isReviewGuideTargetUsable(
  settings: ServerSettings,
  harnesses: ReadonlyArray<ServerHarness> | undefined,
  instanceId: HarnessInstanceId,
): boolean {
  const harness = harnesses?.find((candidate) => candidate.instanceId === instanceId);
  return (
    isTextGenerationTargetUsable(settings, harnesses, instanceId) &&
    (harness === undefined || isHarnessCheckoutInvestigationCapable(harness))
  );
}

export function resolveReviewGuideModelSelection(
  settings: ServerSettings,
  harnesses: ReadonlyArray<ServerHarness> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.reviewGuideModelSelection;
  // Text generators and non-investigating agents cannot investigate a checkout read-only.
  return selection &&
    textGeneratorForSelection(settings, selection.instanceId) === undefined &&
    resolveProjectHarnessInstanceEnabled(settings, projectId, selection.instanceId) &&
    isReviewGuideTargetUsable(settings, harnesses, selection.instanceId)
    ? selection
    : resolveSourceControlWriterModelSelection(settings, harnesses, projectId);
}

/** Transcript cleanup follows the text generation model unless its own usable model is set. */
export function resolveSpeechPostProcessingModelSelection(
  settings: ServerSettings,
  harnesses?: ReadonlyArray<ServerHarness>,
): ModelSelection {
  const selection = settings.speechPostProcessingModelSelection;
  return selection &&
    isModelSelectionHarnessEnabled(settings, selection) &&
    isTextGenerationTargetUsable(settings, harnesses, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpLogsUrl: string | undefined;
}

function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
    otlpLogsUrl: normalizePersistedServerSettingString(input.observability?.otlpLogsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerObservabilitySettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }
  return Object.fromEntries(next);
}

// Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key.
const byHost = (tokens: unknown) =>
  Object.fromEntries(
    Object.entries(Predicate.isObject(tokens) ? tokens : {}).map(([host, token]) => [
      host.trim().toLowerCase(),
      token,
    ]),
  );

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

function pickOverrideKeys(entry: ProjectSettingsOverrides | undefined, known: boolean) {
  return Object.fromEntries(
    Object.entries<unknown>(entry ?? {}).filter(
      ([key]) => knownProjectOverrideKeys.has(key) === known,
    ),
  );
}

// Older clients omit harnessInstances during whole-entry replacement; preserve it to avoid wiping overrides.
function mergeProjectSettingsOverridesPatch(
  current: Readonly<Record<string, ProjectSettingsOverrides>>,
  patch: Readonly<Record<string, ProjectSettingsOverrides | null>>,
): Record<string, ProjectSettingsOverrides> {
  const next = new Map(Object.entries(current));
  for (const [projectId, entry] of Object.entries(patch)) {
    if (entry === null) {
      next.delete(projectId);
      continue;
    }
    const storedHarnessInstances = current[projectId]?.harnessInstances;
    next.set(projectId, {
      // Preserve downgraded storage, but reject new unknown writes so clients can detect unsupported settings.
      ...pickOverrideKeys(current[projectId], false),
      ...pickOverrideKeys(entry, true),
      ...(Object.hasOwn(entry, "harnessInstances") || storedHarnessInstances === undefined
        ? {}
        : { harnessInstances: storedHarnessInstances }),
    });
  }
  return Object.fromEntries(next);
}

export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }
    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }
    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }
  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

function translateLegacyProjectOverridePatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
    ...rest
  } = patch;
  if (
    projectAgentBrowserAccessOverrides === undefined &&
    projectAutoPullOverrides === undefined &&
    projectScriptOverrides === undefined
  ) {
    return patch;
  }
  const currentEntries: Readonly<Record<string, ProjectSettingsOverrides>> =
    current.projectSettingsOverrides;
  const entries = new Map<string, ProjectSettingsOverrides | null>(
    Object.entries(rest.projectSettingsOverrides ?? {}),
  );
  // Canonical entries outrank legacy maps, including deliberately omitted keys.
  const canonicalProjectIds = new Set(Object.keys(rest.projectSettingsOverrides ?? {}));
  const applyKey = <K extends ProjectScopedServerSettingKey>(
    map: Readonly<Record<string, ProjectSettingsOverrides[K] | null>> | undefined,
    key: K,
  ) => {
    if (map === undefined) return;
    for (const [projectId, value] of Object.entries(map)) {
      if (canonicalProjectIds.has(projectId)) continue;
      const entry: ProjectSettingsOverrides = {
        ...(entries.get(projectId) ?? currentEntries[projectId]),
      };
      if (value === null || value === undefined) {
        delete entry[key];
      } else {
        entry[key] = value;
      }
      entries.set(projectId, Object.keys(entry).length === 0 ? null : entry);
    }
  };
  applyKey(projectAgentBrowserAccessOverrides, "enableAgentBrowserAccess");
  applyKey(projectAutoPullOverrides, "defaultAutoPull");
  applyKey(projectScriptOverrides, "defaultProjectScripts");
  return {
    ...rest,
    projectSettingsOverrides: Object.fromEntries(entries),
  } as ServerSettingsPatch;
}

/**
 * A client from before `idleCompaction` patches the old boolean switch. Turning
 * it off keeps "Never" rather than reverting to the default.
 */
function patchedIdleCompaction(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): IdleCompactionMode {
  if (patch.idleCompaction !== undefined) return patch.idleCompaction;
  const legacy = patch.compactIdleThreads;
  if (legacy === undefined) return globalIdleCompaction(current);
  if (typeof legacy === "string") return legacy;
  if (legacy) return "beforeCacheExpires";
  return globalIdleCompaction(current) === "off" ? "off" : "onReturn";
}

/**
 * `settings` with one server in a project's overrides set, or removed with `null`; the rest is kept.
 * A server saved without a startup choice keeps its stored one, which a policy lock hides from callers.
 */
export function setProjectMcpServer(
  settings: ServerSettings,
  projectId: ProjectId,
  name: McpServerName,
  server: McpServerProjectOverride | null,
): ServerSettings {
  const entry = settings.projectSettingsOverrides[projectId];
  if (server === null && !Object.hasOwn(entry?.mcpServers ?? {}, name)) return settings;
  const { [name]: replaced, ...others } = entry?.mcpServers ?? {};
  const kept =
    server?.transport && server.eager === undefined && replaced?.eager !== undefined
      ? { ...server, eager: replaced.eager }
      : server;
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: {
        ...entry,
        mcpServers: kept === null ? others : { ...others, [name]: kept },
      },
    },
  };
}

function setMembership(names: readonly string[], name: string, include: boolean) {
  if (names.includes(name) === include) return names;
  return include ? [...names, name] : names.filter((entry) => entry !== name);
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  rawPatch: ServerSettingsPatch,
): ServerSettings {
  const patch = translateLegacyProjectOverridePatch(current, rawPatch);
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    migrateModelPreferences,
    setModelFavorites,
    setModelsHidden,
    setModelMentions,
    setHarnessModelOrder,
    harnessModelPreferences,
    automaticGitFetchInterval,
    harnessHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    usageLimitSources: usageLimitSourcesPatch,
    textGenerators: textGeneratorsPatch,
    secretProviders: secretProvidersPatch,
    sourceControlHosts: sourceControlHostsPatch,
    usagePriceOverrides: usagePriceOverridesPatch,
    usageModelAliases: usageModelAliasesPatch,
    usageLimitMappings: usageLimitMappingsPatch,
    mcpServers: mcpServersPatch,
    removeProjectMcpServer,
    setProjectMcpServer: projectMcpServer,
    rememberCodexMcpToolApproval,
    revokeCodexMcpToolApprovals,
    setAgentMcpServerOff,
    setMcpServerEager,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    projectAgentBrowserAccessOverrides: _legacyBrowserAccess,
    projectAutoPullOverrides: _legacyAutoPull,
    projectScriptOverrides: _legacyScripts,
    ...patchForMerge
  } = patch;
  let codexMcpToolApprovals = current.codexMcpToolApprovals;
  if (rememberCodexMcpToolApproval !== undefined) {
    const key = codexMcpToolApprovalKey(rememberCodexMcpToolApproval);
    if (!codexMcpToolApprovals.some((approval) => codexMcpToolApprovalKey(approval) === key)) {
      codexMcpToolApprovals = [...codexMcpToolApprovals, rememberCodexMcpToolApproval];
    }
  }
  if (revokeCodexMcpToolApprovals !== undefined) {
    const revoked = new Set(revokeCodexMcpToolApprovals.map(codexMcpToolApprovalKey));
    codexMcpToolApprovals = codexMcpToolApprovals.filter(
      (approval) => !revoked.has(codexMcpToolApprovalKey(approval)),
    );
  }
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || harnessHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || harnessHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(harnessHealthRefreshInterval !== undefined ? { harnessHealthRefreshInterval } : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || harnessHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(harnessHealthRefreshInterval !== undefined
                ? { harnessHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;
  const favorites =
    setModelFavorites?.reduce(
      (current, change) => {
        const exists = current.some(
          (favorite) => favorite.harness === change.harness && favorite.model === change.model,
        );
        if (change.favorite) {
          if (!exists) current.push({ harness: change.harness, model: change.model });
          return current;
        }
        return current.filter(
          (favorite) => favorite.harness !== change.harness || favorite.model !== change.model,
        );
      },
      [...(initialFavorites ?? [])],
    ) ?? initialFavorites;
  const initialModelPreferences =
    harnessModelPreferences ??
    current.harnessModelPreferences ??
    migrateModelPreferences?.harnessModelPreferences ??
    null;
  let nextModelPreferences = initialModelPreferences;
  if (setModelsHidden?.length) {
    const updated = { ...initialModelPreferences };
    for (const change of setModelsHidden) {
      const preferences = (Object.hasOwn(updated, change.harness)
        ? updated[change.harness]
        : undefined) ?? {
        hiddenModels: [],
        modelOrder: [],
      };
      const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);
      if (change.hidden) hiddenModels.push(change.model);
      updated[change.harness] = { ...preferences, hiddenModels };
    }
    nextModelPreferences = updated;
  }
  if (setHarnessModelOrder) {
    const preferences = nextModelPreferences?.[setHarnessModelOrder.harness] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    nextModelPreferences = {
      ...nextModelPreferences,
      [setHarnessModelOrder.harness]: {
        ...preferences,
        modelOrder: [...setHarnessModelOrder.modelOrder],
      },
    };
  }
  const mentionChanges = [
    ...(setModelFavorites ?? []).flatMap((change) =>
      change.favorite &&
      nextModelPreferences?.[change.harness]?.mentions?.some(
        (entry) => entry.model === change.model && !entry.enabled,
      ) &&
      !initialFavorites?.some(
        (favorite) => favorite.harness === change.harness && favorite.model === change.model,
      )
        ? [{ ...change, enabled: null }]
        : [],
    ),
    ...(setModelMentions ?? []),
  ];
  if (mentionChanges.length > 0) {
    const updated = { ...nextModelPreferences };
    let changed = false;
    for (const change of mentionChanges) {
      const preferences = Object.hasOwn(updated, change.harness)
        ? updated[change.harness]
        : undefined;
      if (
        change.enabled === null &&
        !preferences?.mentions?.some((entry) => entry.model === change.model)
      )
        continue;
      const mentions = preferences?.mentions?.filter((entry) => entry.model !== change.model) ?? [];
      if (change.enabled !== null) mentions.push({ model: change.model, enabled: change.enabled });
      updated[change.harness] = { hiddenModels: [], modelOrder: [], ...preferences, mentions };
      changed = true;
    }
    if (changed) nextModelPreferences = updated;
  }
  const next = deepMerge(current, patchForMerge);
  const nextWithReplacementsBase = {
    ...next,
    disabledAgentMcpServers: setAgentMcpServerOff
      ? setMembership(
          next.disabledAgentMcpServers,
          setAgentMcpServerOff.name,
          setAgentMcpServerOff.off,
        )
      : next.disabledAgentMcpServers,
    eagerMcpServers: setMcpServerEager
      ? setMembership(next.eagerMcpServers, setMcpServerEager.name, setMcpServerEager.eager)
      : next.eagerMcpServers,
    favorites,
    harnessModelPreferences: nextModelPreferences,
    ...(worktreeCleanupPatch === undefined
      ? {}
      : {
          worktreeCleanup:
            worktreeCleanupPatch?.mode === "custom"
              ? {
                  mode: "custom" as const,
                  rules: {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...(current.worktreeCleanup?.mode === "custom"
                      ? current.worktreeCleanup.rules
                      : {}),
                    ...worktreeCleanupPatch.rules,
                  },
                }
              : worktreeCleanupPatch,
        }),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            ...(backgroundActivity.overrides !== undefined
              ? { overrides: backgroundActivity.overrides }
              : {}),
          },
        }
      : { backgroundActivity: currentBackgroundActivity }),
    ...(backgroundActivity === undefined && backgroundActivityPatch !== undefined
      ? { backgroundActivity: backgroundActivityPatch }
      : {}),
    ...(patch.harnessInstances !== undefined ? { harnessInstances: patch.harnessInstances } : {}),
    // A set layout replaces the old one whole, so `{}` restores the stock layout.
    ...(patch.defaultSidebarRowLayout !== undefined
      ? { defaultSidebarRowLayout: patch.defaultSidebarRowLayout }
      : {}),
    ...(patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
      ? {
          previousWorktreesDirectories: [
            ...current.previousWorktreesDirectories.filter(
              (directory) => directory !== patch.worktreesDirectory,
            ),
            ...(current.worktreesDirectory !== "" &&
            !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
              ? [current.worktreesDirectory]
              : []),
          ],
        }
      : {}),
    // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
    ...(sourceControlHostsPatch !== undefined
      ? {
          sourceControlHosts: {
            ...current.sourceControlHosts,
            ...Object.fromEntries(
              Object.entries(sourceControlHostsPatch).map(([kind, fields]) => {
                const saved = current.sourceControlHosts[kind];
                return [
                  kind,
                  {
                    ...saved,
                    ...fields,
                    // Older clients send the whole token map; a host missing from it keeps its saved
                    // token. An empty map still clears them all.
                    ...(Predicate.isObject(fields.tokens) && Object.keys(fields.tokens).length > 0
                      ? {
                          tokens: {
                            ...byHost(saved?.tokens),
                            ...byHost(fields.tokens),
                          },
                        }
                      : {}),
                  },
                ];
              }),
            ),
          },
        }
      : {}),
    ...(projectSettingsOverridesPatch !== undefined
      ? {
          projectSettingsOverrides: Object.fromEntries(
            Object.entries(
              mergeProjectSettingsOverridesPatch(
                current.projectSettingsOverrides,
                projectSettingsOverridesPatch,
              ),
            ).filter(([, entry]) => Object.keys(entry).length > 0),
          ),
        }
      : {}),
    ...(patch.defaultModelSelection !== undefined
      ? { defaultModelSelection: patch.defaultModelSelection }
      : {}),
    ...(patch.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: patch.fallbackModelSelection }
      : {}),
    ...(patch.speechPostProcessingModelSelection !== undefined
      ? { speechPostProcessingModelSelection: patch.speechPostProcessingModelSelection }
      : {}),
    ...(patch.defaultProjectScripts !== undefined
      ? { defaultProjectScripts: patch.defaultProjectScripts }
      : {}),
    ...(usageLimitSourcesPatch !== undefined
      ? {
          usageLimitSources: mergeSettingsEntries(
            current.usageLimitSources,
            usageLimitSourcesPatch,
          ),
        }
      : {}),
    ...(textGeneratorsPatch !== undefined
      ? {
          textGenerators: mergeSettingsEntries(
            current.textGenerators,
            Object.fromEntries(
              Object.entries(textGeneratorsPatch).flatMap(([id, entry]) =>
                entry === null || !("update" in entry)
                  ? [[id, entry]]
                  : Object.hasOwn(current.textGenerators, id)
                    ? [[id, entry.update]]
                    : [],
              ),
            ),
          ),
        }
      : {}),
    ...(secretProvidersPatch !== undefined
      ? { secretProviders: mergeSettingsEntries(current.secretProviders, secretProvidersPatch) }
      : {}),
    ...(usagePriceOverridesPatch !== undefined
      ? {
          usagePriceOverrides: mergeSettingsEntries(
            current.usagePriceOverrides,
            usagePriceOverridesPatch,
          ),
        }
      : {}),
    ...(usageModelAliasesPatch !== undefined
      ? {
          usageModelAliases: mergeSettingsEntries(
            current.usageModelAliases,
            usageModelAliasesPatch,
          ),
        }
      : {}),
    ...(usageLimitMappingsPatch !== undefined
      ? {
          usageLimitMappings: mergeSettingsEntries(
            current.usageLimitMappings,
            usageLimitMappingsPatch,
          ),
        }
      : {}),
    // Each server is replaced whole: deepMerge would mix a stdio and an http
    // transport, or keep a variable the client removed.
    ...(mcpServersPatch !== undefined
      ? { mcpServers: mergeSettingsEntries(current.mcpServers, mcpServersPatch) }
      : {}),
    ...(patch.disabledSkills !== undefined ? { disabledSkills: patch.disabledSkills } : {}),
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(patch.reviewGuideModelSelection !== undefined
      ? { reviewGuideModelSelection: patch.reviewGuideModelSelection }
      : {}),
    ...(patch.visionModelSelection !== undefined
      ? { visionModelSelection: patch.visionModelSelection }
      : {}),
    ...(patch.webSearchModelSelection !== undefined
      ? { webSearchModelSelection: patch.webSearchModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(harnessHealthRefreshInterval !== undefined ? { harnessHealthRefreshInterval } : {}),
  };
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const updated = {
    ...withIdleCompaction(nextWithReplacementsBase, patchedIdleCompaction(current, patch)),
    codexMcpToolApprovals,
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    harnessHealthRefreshInterval: resolvedBackgroundActivity.harnessHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };
  const projectServer =
    projectMcpServer ?? (removeProjectMcpServer && { ...removeProjectMcpServer, server: null });
  const nextWithReplacements = projectServer
    ? setProjectMcpServer(
        updated,
        projectServer.projectId,
        projectServer.name,
        projectServer.server,
      )
    : updated;
  if (!selectionPatch) {
    return nextWithReplacements;
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
  };
}

export function resolveModelPreferences(
  settings: Pick<ServerSettings, "favorites" | "harnessModelPreferences">,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences {
  return {
    favorites: settings.favorites ?? legacy.favorites ?? [],
    harnessModelPreferences:
      settings.harnessModelPreferences ?? legacy.harnessModelPreferences ?? {},
  };
}

export function enabledModelMentions(
  favorites: Iterable<string>,
  overrides: NonNullable<
    ModelPreferences["harnessModelPreferences"][HarnessInstanceId]
  >["mentions"],
): ReadonlySet<string> {
  const enabled = new Set(favorites);
  for (const override of overrides ?? []) {
    if (override.enabled) enabled.add(override.model);
    else enabled.delete(override.model);
  }
  return enabled;
}

type ModelFavorite = ModelPreferences["favorites"][number];
type FavoriteCatalog = ReadonlyArray<Pick<ServerHarness, "instanceId" | "models">>;

// A provider's model list is replaced, never changed, so each list is indexed once.
const slugsByModelName = new WeakMap<ServerHarness["models"], Map<string, string>>();

/**
 * The catalog slug of the row a saved favorite sits on. Older mobile builds saved a favorite
 * under an alias of its model, such as Antigravity's default. An exact slug wins over an alias,
 * and a model the instance does not list keeps its saved name.
 */
export function resolveModelFavoriteSlug(
  harnesses: FavoriteCatalog,
  favorite: ModelFavorite,
): string {
  const models = harnesses.find((harness) => harness.instanceId === favorite.harness)?.models;
  if (!models) return favorite.model;
  let slugs = slugsByModelName.get(models);
  if (!slugs) {
    slugs = new Map();
    for (const model of models) {
      for (const alias of model.aliases ?? []) {
        if (!slugs.has(alias)) slugs.set(alias, model.slug);
      }
    }
    for (const model of models) slugs.set(model.slug, model.slug);
    slugsByModelName.set(models, slugs);
  }
  return slugs.get(favorite.model) ?? favorite.model;
}

/**
 * The `setModelFavorites` changes that star or unstar the catalog row `row.model`. A star saves
 * the slug. An unstar also names each saved alias of the row, because the server removes by exact
 * model.
 */
export function modelFavoriteChanges(
  harnesses: FavoriteCatalog,
  favorites: ReadonlyArray<ModelFavorite>,
  row: ModelFavorite,
  favorite: boolean,
): NonNullable<ServerSettingsPatch["setModelFavorites"]> {
  const saved = favorite
    ? []
    : favorites
        .filter(
          (candidate) =>
            candidate.harness === row.harness &&
            resolveModelFavoriteSlug(harnesses, candidate) === row.model,
        )
        .map((candidate) => candidate.model);
  return [...new Set([row.model, ...saved])].map((model) => ({
    harness: row.harness,
    model,
    favorite,
  }));
}

/** Empty legacy values do not claim ownership before another client can migrate its saved list. */
export function modelPreferencesMigrationPatch(
  settings: Pick<ServerSettings, "favorites" | "harnessModelPreferences">,
  legacy: Partial<ModelPreferences>,
): ServerSettingsPatch | null {
  const favorites =
    settings.favorites === null && (legacy.favorites?.length ?? 0) > 0
      ? legacy.favorites
      : undefined;
  const harnessModelPreferences =
    settings.harnessModelPreferences === null &&
    Object.keys(legacy.harnessModelPreferences ?? {}).length > 0
      ? legacy.harnessModelPreferences
      : undefined;
  return favorites === undefined && harnessModelPreferences === undefined
    ? null
    : {
        migrateModelPreferences: {
          ...(favorites === undefined ? {} : { favorites }),
          ...(harnessModelPreferences === undefined ? {} : { harnessModelPreferences }),
        },
      };
}
