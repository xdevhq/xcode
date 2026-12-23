import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ServerConfig,
  type ServerHarness,
} from "@xcode/contracts";
import { Atom } from "effect/reactivity";

export type ThreadListProvider = Pick<
  ServerHarness,
  "instanceId" | "driver" | "enabled" | "displayName" | "accentColor" | "iconUrl"
> & {
  /** Distinct registry agents have distinct logos; local agents share one fallback glyph. */
  readonly acpRegistryAgentId?: string | undefined;
};

function acpRegistryAgentIdFor(config: ServerConfig, harness: ServerHarness) {
  if (harness.driver !== "acpRegistry") return undefined;
  const instanceConfig = config.settings.harnessInstances?.[harness.instanceId]?.config;
  if (instanceConfig === null || typeof instanceConfig !== "object") return undefined;
  if ("source" in instanceConfig && instanceConfig.source === "local") return undefined;
  const agentId = "agentId" in instanceConfig ? instanceConfig.agentId : undefined;
  return typeof agentId === "string" ? agentId.trim() || undefined : undefined;
}

interface ListEnvironment {
  readonly config: ServerConfig;
  readonly isConnected: boolean;
  readonly harnesses: ReadonlyArray<ThreadListProvider>;
  readonly machineKind: EnvironmentMachineKind;
  readonly threadAutoSettleOptOut: boolean;
  readonly snoozePresets: ServerConfig["settings"]["snoozePresets"];
}

function sameHarnesses(
  left: ReadonlyArray<ThreadListProvider>,
  right: ReadonlyArray<ThreadListProvider>,
) {
  return (
    left.length === right.length &&
    left.every((harness, index) => {
      const other = right[index]!;
      return (
        harness.instanceId === other.instanceId &&
        harness.driver === other.driver &&
        harness.enabled === other.enabled &&
        harness.displayName === other.displayName &&
        harness.accentColor === other.accentColor &&
        harness.iconUrl === other.iconUrl &&
        harness.acpRegistryAgentId === other.acpRegistryAgentId
      );
    })
  );
}

function sameSnoozePresets(
  left: ListEnvironment["snoozePresets"],
  right: ListEnvironment["snoozePresets"],
) {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((preset, index) => {
    const other = right[index]!;
    if (preset.kind === "after") {
      return other.kind === "after" && preset.minutes === other.minutes;
    }
    return other.kind === "at" && preset.day === other.day && preset.time === other.time;
  });
}

function sameMap<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>) {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (!right.has(key) || right.get(key) !== value) return false;
  }
  return true;
}

function sameSet<T>(left: ReadonlySet<T>, right: ReadonlySet<T>) {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function selectEnvironment(
  config: ServerConfig,
  isConnected: boolean,
  prior: ListEnvironment | undefined,
): ListEnvironment {
  if (prior !== undefined && prior.config === config) {
    return prior.isConnected === isConnected ? prior : { ...prior, isConnected };
  }
  const selectedHarnesses = config.harnesses.map((harness) => ({
    instanceId: harness.instanceId,
    driver: harness.driver,
    enabled: harness.enabled,
    displayName: harness.displayName,
    accentColor: harness.accentColor,
    iconUrl: harness.iconUrl,
    acpRegistryAgentId: acpRegistryAgentIdFor(config, harness),
  }));
  const harnesses =
    prior !== undefined && sameHarnesses(prior.harnesses, selectedHarnesses)
      ? prior.harnesses
      : selectedHarnesses;
  const machineKind = resolveEnvironmentMachineKind(config);
  const threadAutoSettleOptOut = config.environment.capabilities.threadAutoSettleOptOut === true;
  const snoozePresets =
    prior !== undefined && sameSnoozePresets(prior.snoozePresets, config.settings.snoozePresets)
      ? prior.snoozePresets
      : config.settings.snoozePresets;
  return {
    config,
    isConnected,
    harnesses,
    machineKind,
    threadAutoSettleOptOut,
    snoozePresets,
  };
}

interface ThreadListEnvironments {
  readonly harnessesByEnvironmentId: Map<EnvironmentId, ReadonlyArray<ThreadListProvider>>;
  readonly machineByEnvironmentId: Map<EnvironmentId, EnvironmentMachineKind>;
  readonly settlementEnvironmentIds: Set<EnvironmentId>;
  readonly snoozeEnvironmentIds: Set<EnvironmentId>;
  readonly pinningEnvironmentIds: Set<EnvironmentId>;
  readonly autoSettleOptOutEnvironmentIds: Set<EnvironmentId>;
  readonly pinReorderEnvironmentIds: Set<EnvironmentId>;
  readonly activeReorderEnvironmentIds: Set<EnvironmentId>;
  readonly titleRegenerationEnvironmentIds: Set<EnvironmentId>;
  readonly snoozePresetsByEnvironmentId: Map<EnvironmentId, ListEnvironment["snoozePresets"]>;
}

function collectEnvironments(
  environments: ReadonlyMap<EnvironmentId, ListEnvironment>,
  previous?: ThreadListEnvironments,
): ThreadListEnvironments {
  const nextHarnessesByEnvironmentId = new Map<EnvironmentId, ReadonlyArray<ThreadListProvider>>();
  const nextMachineByEnvironmentId = new Map<EnvironmentId, EnvironmentMachineKind>();
  // Every protocol-2 server supports these thread actions; they only wait for its config.
  const nextLoadedEnvironmentIds = new Set<EnvironmentId>();
  const nextAutoSettleOptOutEnvironmentIds = new Set<EnvironmentId>();
  const nextReorderableEnvironmentIds = new Set<EnvironmentId>();
  const nextSnoozePresetsByEnvironmentId = new Map<
    EnvironmentId,
    ListEnvironment["snoozePresets"]
  >();
  for (const [
    id,
    { harnesses, machineKind, threadAutoSettleOptOut, isConnected, snoozePresets },
  ] of environments) {
    nextHarnessesByEnvironmentId.set(id, harnesses);
    nextSnoozePresetsByEnvironmentId.set(id, snoozePresets);
    nextMachineByEnvironmentId.set(id, machineKind);
    nextLoadedEnvironmentIds.add(id);
    if (threadAutoSettleOptOut) nextAutoSettleOptOutEnvironmentIds.add(id);
    if (isConnected) nextReorderableEnvironmentIds.add(id);
  }
  const harnessesByEnvironmentId =
    previous !== undefined &&
    sameMap(previous.harnessesByEnvironmentId, nextHarnessesByEnvironmentId)
      ? previous.harnessesByEnvironmentId
      : nextHarnessesByEnvironmentId;
  const machineByEnvironmentId =
    previous !== undefined && sameMap(previous.machineByEnvironmentId, nextMachineByEnvironmentId)
      ? previous.machineByEnvironmentId
      : nextMachineByEnvironmentId;
  const loadedEnvironmentIds =
    previous !== undefined && sameSet(previous.settlementEnvironmentIds, nextLoadedEnvironmentIds)
      ? previous.settlementEnvironmentIds
      : nextLoadedEnvironmentIds;
  const autoSettleOptOutEnvironmentIds =
    previous !== undefined &&
    sameSet(previous.autoSettleOptOutEnvironmentIds, nextAutoSettleOptOutEnvironmentIds)
      ? previous.autoSettleOptOutEnvironmentIds
      : nextAutoSettleOptOutEnvironmentIds;
  const reorderableEnvironmentIds =
    previous !== undefined &&
    sameSet(previous.pinReorderEnvironmentIds, nextReorderableEnvironmentIds)
      ? previous.pinReorderEnvironmentIds
      : nextReorderableEnvironmentIds;
  const snoozePresetsByEnvironmentId =
    previous !== undefined &&
    sameMap(previous.snoozePresetsByEnvironmentId, nextSnoozePresetsByEnvironmentId)
      ? previous.snoozePresetsByEnvironmentId
      : nextSnoozePresetsByEnvironmentId;
  if (
    previous !== undefined &&
    harnessesByEnvironmentId === previous.harnessesByEnvironmentId &&
    machineByEnvironmentId === previous.machineByEnvironmentId &&
    loadedEnvironmentIds === previous.settlementEnvironmentIds &&
    autoSettleOptOutEnvironmentIds === previous.autoSettleOptOutEnvironmentIds &&
    reorderableEnvironmentIds === previous.pinReorderEnvironmentIds &&
    snoozePresetsByEnvironmentId === previous.snoozePresetsByEnvironmentId
  ) {
    return previous;
  }
  return {
    harnessesByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds: loadedEnvironmentIds,
    snoozeEnvironmentIds: loadedEnvironmentIds,
    pinningEnvironmentIds: loadedEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    pinReorderEnvironmentIds: reorderableEnvironmentIds,
    activeReorderEnvironmentIds: reorderableEnvironmentIds,
    titleRegenerationEnvironmentIds: loadedEnvironmentIds,
    snoozePresetsByEnvironmentId,
  };
}

export function createThreadListEnvironmentsAtom(
  configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
  connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>,
) {
  let previous = new Map<EnvironmentId, ListEnvironment>();
  let result = collectEnvironments(previous);
  return Atom.make((get) => {
    const configs = get(configsAtom);
    const connectedEnvironmentIds = new Set(get(connectedEnvironmentIdsAtom));
    const next = new Map<EnvironmentId, ListEnvironment>();
    let changed = configs.size !== previous.size;
    for (const [id, config] of configs) {
      const prior = previous.get(id);
      const selected = selectEnvironment(config, connectedEnvironmentIds.has(id), prior);
      const unchanged =
        prior !== undefined &&
        prior.harnesses === selected.harnesses &&
        prior.machineKind === selected.machineKind &&
        prior.isConnected === selected.isConnected &&
        prior.snoozePresets === selected.snoozePresets &&
        prior.threadAutoSettleOptOut === selected.threadAutoSettleOptOut;
      next.set(id, selected);
      if (!unchanged) changed = true;
    }
    previous = next;
    if (changed) {
      result = collectEnvironments(next, result);
    }
    return result;
  }).pipe(Atom.withLabel("thread-list-environments"));
}
