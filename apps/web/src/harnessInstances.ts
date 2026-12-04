import { pipe } from "effect/Function";
import {
  DEFAULT_MODEL_BY_HARNESS,
  defaultInstanceIdForDriver,
  resolveProjectHarnessInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
  type ServerHarnessModel,
  type ServerSettings,
  type ServerHarnessState,
} from "@xcode/contracts";
import {
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@xcode/client-runtime/state/harness-instance-display";

export { normalizeHarnessAccentColor, shouldShowInstanceBadge };

/** Placeholder for untargetable drafts. Never persist or dispatch it; disable send until replaced. */
export const NO_HARNESS_MODEL_SELECTION: ModelSelection = {
  instanceId: HarnessInstanceId.make("xcode_no_harness"),
  model: "",
};

export interface HarnessInstanceEntry {
  readonly instanceId: HarnessInstanceId;
  readonly driverKind: HarnessDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly continuationGroupKey?: string | undefined;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerHarnessState;
  readonly isDefault: boolean;
  readonly isAvailable: boolean;
  readonly snapshot: ServerHarness;
  readonly models: ReadonlyArray<ServerHarnessModel>;
}

/** Status dots share one corner per user, so a badge on one row can't move only that row's dot. */
export function hasInstanceBadge(entries: ReadonlyArray<HarnessInstanceEntry>): boolean {
  return entries.some((entry) => shouldShowInstanceBadge(entry, entries));
}

/**
 * Disabled instances may retain ready status until reconciliation. A warning still offers
 * the models of providers that report no problem of their own.
 */
function isHarnessInstanceHealthy(entry: HarnessInstanceEntry): boolean {
  if (!entry.enabled || !entry.isAvailable) return false;
  if (entry.status === "ready") return true;
  if (entry.status !== "warning") return false;
  const usable = new Set(
    entry.snapshot.providers?.flatMap((provider) =>
      provider.unavailableReason === undefined ? [provider.name] : [],
    ),
  );
  return entry.models.some((model) => model.provider !== undefined && usable.has(model.provider));
}

/** Also true after a check that only failed or ran late: an earlier check's models stay offered. */
export function isHarnessInstancePickerReady(entry: HarnessInstanceEntry): boolean {
  if (isHarnessInstanceHealthy(entry)) return true;
  const { providers, auth, modelsRetained } = entry.snapshot;
  if (!entry.enabled || !entry.isAvailable || providers !== undefined) return false;
  if (modelsRetained === true) return true;
  // The sign-in was confirmed, so the warning is about something else, such as a late catalog.
  return (
    entry.status === "warning" &&
    entry.installed &&
    auth.status === "authenticated" &&
    entry.models.length > 0
  );
}

export function isHarnessInstancePickerVisible(entry: HarnessInstanceEntry): boolean {
  return entry.enabled;
}

export function deriveHarnessInstanceEntries(
  harnesses: ReadonlyArray<ServerHarness>,
): ReadonlyArray<HarnessInstanceEntry> {
  return harnesses.map((snapshot) => {
    const instanceId = snapshot.instanceId;
    const driverKind = snapshot.driver;
    const defaultId = defaultInstanceIdForDriver(driverKind);
    const isDefault = instanceId === defaultId;
    return {
      instanceId,
      driverKind,
      displayName: resolveHarnessInstanceDisplayName(snapshot),
      accentColor: normalizeHarnessAccentColor(snapshot.accentColor),
      ...(driverKind === "acpRegistry" && snapshot.iconUrl
        ? { acpRegistryIconUrl: snapshot.iconUrl }
        : {}),
      continuationGroupKey: snapshot.continuation?.groupKey,
      enabled: snapshot.enabled,
      installed: snapshot.installed,
      status: snapshot.status,
      isDefault,
      isAvailable: snapshot.availability !== "unavailable",
      snapshot,
      models: snapshot.models,
    } satisfies HarnessInstanceEntry;
  });
}

/** Instance ids repeat across environments; lookups must stay scoped. */
export function deriveHarnessEntriesByEnvironment(
  harnessesByEnvironment: Iterable<
    readonly [
      string,
      ReadonlyArray<ServerHarness>,
      Pick<ServerSettings, "harnessInstances" | "projectSettingsOverrides">?,
    ]
  >,
): ReadonlyMap<string, ReadonlyMap<string, HarnessInstanceEntry>> {
  const byEnvironment = new Map<string, ReadonlyMap<string, HarnessInstanceEntry>>();
  for (const [environmentId, harnesses, settings] of harnessesByEnvironment) {
    const derived = deriveHarnessInstanceEntries(harnesses);
    const entries = settings ? brandHarnessInstanceEntries(derived, settings) : derived;
    byEnvironment.set(
      environmentId,
      new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
    );
  }
  return byEnvironment;
}

// The snapshot includes instances enabled by any project; machine settings alone do not.
export function brandHarnessInstanceEntries(
  entries: ReadonlyArray<HarnessInstanceEntry>,
  settings: Pick<ServerSettings, "harnessInstances">,
): ReadonlyArray<HarnessInstanceEntry> {
  return entries.map((entry) => applyHarnessInstanceBranding(entry, settings));
}

/** projectId applies project overrides; explicit null uses machine settings. */
export function applyHarnessInstanceSettings(
  entries: ReadonlyArray<HarnessInstanceEntry>,
  settings: Pick<ServerSettings, "harnessInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
): ReadonlyArray<HarnessInstanceEntry> {
  return entries.map((entry) => {
    const enabled = resolveProjectHarnessInstanceEnabled(settings, projectId, entry.instanceId);
    return applyHarnessInstanceBranding(
      enabled === entry.enabled ? entry : { ...entry, enabled },
      settings,
    );
  });
}

function applyHarnessInstanceBranding(
  entry: HarnessInstanceEntry,
  settings: Pick<ServerSettings, "harnessInstances">,
): HarnessInstanceEntry {
  const explicitInstance = Object.hasOwn(settings.harnessInstances, entry.instanceId)
    ? settings.harnessInstances[entry.instanceId]
    : undefined;
  if (entry.driverKind !== "acpRegistry" || explicitInstance === undefined) return entry;
  const config =
    explicitInstance.config !== null && typeof explicitInstance.config === "object"
      ? (explicitInstance.config as Readonly<Record<string, unknown>>)
      : null;
  if (config?.source === "local") {
    return { ...entry, acpRegistryAgentId: undefined, acpRegistryIconUrl: undefined };
  }
  const agentId = config?.agentId;
  const iconUrl = config?.registryIconUrl;
  return {
    ...entry,
    ...(typeof agentId === "string" && agentId.trim()
      ? { acpRegistryAgentId: agentId.trim() }
      : {}),
    ...(typeof iconUrl === "string" && iconUrl.trim()
      ? { acpRegistryIconUrl: iconUrl.trim() }
      : {}),
  };
}

/** Picker order: each driver's default instance first, then its custom instances. */
export function harnessInstanceEntriesFor(
  harnesses: ReadonlyArray<ServerHarness>,
  settings: Pick<ServerSettings, "harnessInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
): ReadonlyArray<HarnessInstanceEntry> {
  return pipe(
    deriveHarnessInstanceEntries(harnesses),
    (entries) => applyHarnessInstanceSettings(entries, settings, projectId),
    sortHarnessInstanceEntries,
  );
}

function sortHarnessInstanceEntries(
  entries: ReadonlyArray<HarnessInstanceEntry>,
): ReadonlyArray<HarnessInstanceEntry> {
  const byKind = new Map<HarnessDriverKind, HarnessInstanceEntry[]>();
  for (const entry of entries) {
    const bucket = byKind.get(entry.driverKind);
    if (bucket) {
      bucket.push(entry);
    } else {
      byKind.set(entry.driverKind, [entry]);
    }
  }
  const sorted: HarnessInstanceEntry[] = [];
  for (const bucket of byKind.values()) {
    const defaults = bucket.filter((entry) => entry.isDefault);
    const customs = bucket.filter((entry) => !entry.isDefault);
    sorted.push(...defaults, ...customs);
  }
  return sorted;
}

function getHarnessInstanceEntry(
  harnesses: ReadonlyArray<ServerHarness>,
  instanceId: HarnessInstanceId,
): HarnessInstanceEntry | undefined {
  return deriveHarnessInstanceEntries(harnesses).find((entry) => entry.instanceId === instanceId);
}

export function getDefaultHarnessInstanceModel(
  harnesses: ReadonlyArray<ServerHarness>,
  instanceId: HarnessInstanceId,
): string | undefined {
  const entry = getHarnessInstanceEntry(harnesses, instanceId);
  if (!entry) return undefined;
  return (
    entry.models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    entry.models.find((model) => !model.isCustom)?.slug ??
    entry.models[0]?.slug ??
    DEFAULT_MODEL_BY_HARNESS[entry.driverKind]
  );
}

const isSelectableHarnessInstanceEntry = (entry: HarnessInstanceEntry): boolean =>
  entry.enabled && entry.isAvailable;

export function resolveSelectableHarnessInstanceEntry(
  entries: ReadonlyArray<HarnessInstanceEntry>,
  instanceId: HarnessInstanceId | undefined,
): HarnessInstanceEntry | undefined {
  if (instanceId !== undefined) {
    const requested = entries.find((entry) => entry.instanceId === instanceId);
    if (requested && isSelectableHarnessInstanceEntry(requested)) {
      return requested;
    }
  }
  return (
    entries.find(isHarnessInstanceHealthy) ??
    entries.find((entry) => isSelectableHarnessInstanceEntry(entry) && entry.status !== "error")
  );
}

export function resolveSelectableHarnessInstance(
  harnesses: ReadonlyArray<ServerHarness>,
  instanceId: HarnessInstanceId | undefined,
): HarnessInstanceId | undefined {
  const entries = deriveHarnessInstanceEntries(harnesses);
  return resolveSelectableHarnessInstanceEntry(entries, instanceId)?.instanceId;
}

export function resolveDefaultHarnessModelSelection(
  harnesses: ReadonlyArray<ServerHarness>,
  selection: ModelSelection | null | undefined,
): ModelSelection | null {
  const instanceId = resolveSelectableHarnessInstance(harnesses, selection?.instanceId);
  if (instanceId === undefined) return null;
  if (selection?.instanceId === instanceId) return selection;
  const model = getDefaultHarnessInstanceModel(harnesses, instanceId);
  return model ? { instanceId, model } : null;
}

export function resolveProjectDefaultHarnessModelSelection(
  harnesses: ReadonlyArray<ServerHarness>,
  settings: ServerSettings,
  projectId: ProjectId | null,
): ModelSelection | null {
  const entries = harnessInstanceEntriesFor(harnesses, settings, projectId);
  // Matches resolveComposerHarnessSelection: the first driver group wins before any other.
  const entry =
    resolveSelectableHarnessInstanceEntry(
      entries.filter((candidate) => candidate.driverKind === entries[0]?.driverKind),
      undefined,
    ) ?? resolveSelectableHarnessInstanceEntry(entries, undefined);
  const model = entry ? getDefaultHarnessInstanceModel(harnesses, entry.instanceId) : undefined;
  return entry && model ? { instanceId: entry.instanceId, model } : null;
}
