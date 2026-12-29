import {
  defaultInstanceIdForDriver,
  isHarnessWorkspaceSnapshotCurrent,
  isHarnessWorkspaceSnapshotPending,
  HarnessDriverKind,
  type HarnessInstanceId,
  type HarnessRuntimeModeLimit,
  type SecretReference,
  type ServerHarness,
  type ServerHarnessUpdateState,
} from "@xcode/contracts";
import type { HarnessDriverError } from "./Errors.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@xcode/shared/HostProcess";

import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import { usageProbeTime } from "@xcode/harness-core/server/usageLimits";
import * as ModelManifest from "./ModelManifest.ts";
import { applyHarnessCompatibility } from "./harnessCompatibility.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { refreshPathFromLoginShell, refreshWindowsPath } from "../os-jank.ts";
import * as HarnessInstallationGate from "./HarnessInstallationGate.ts";
import * as HarnessInstanceRegistry from "./HarnessInstanceRegistry.ts";
import * as HarnessInstanceRegistryMutator from "./HarnessInstanceRegistryMutator.ts";
import {
  hydrateCachedHarness,
  isCachedHarnessCorrelated,
  orderHarnessSnapshots,
  readHarnessStatusCache,
  resolveHarnessStatusCachePath,
  writeHarnessStatusCache,
} from "./harnessStatusCache.ts";
import type { HarnessInstance, HarnessWorkspaceSnapshot } from "@xcode/harness-core/server/driver";
import {
  makeManualOnlyHarnessMaintenanceCapabilities,
  type HarnessMaintenanceCapabilities,
  latestHarnessVersionCacheKeys,
} from "@xcode/harness-core/server/maintenanceResolver";
import type { HarnessSnapshotSource } from "./builtInHarnessCatalog.ts";
import * as MutableRef from "effect/MutableRef";
import { runUnlessUpdating } from "./harnessMaintenanceCommandCoordinator.ts";

export type HarnessMaintenanceActionKind = "update";

export class HarnessRegistry extends Context.Service<
  HarnessRegistry,
  {
    readonly getHarnesses: Effect.Effect<ReadonlyArray<ServerHarness>>;
    readonly preloadAdapter: (instanceId: HarnessInstanceId) => Effect.Effect<void>;

    readonly refresh: (harness?: HarnessDriverKind) => Effect.Effect<ReadonlyArray<ServerHarness>>;

    /** Unknown instance ids return the cached list without error. */
    readonly refreshInstance: (
      instanceId: HarnessInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerHarness>>;

    /** Re-reads secret-backed environments first, so a fixed secret applies without a restart. */
    readonly reloadSecretsAndRefresh: (
      instanceId?: HarnessInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerHarness>>;

    /**
     * Rebuilds and re-checks enabled instances not yet found installed after the host environment
     * changed. Drivers copy the environment when built, so only a rebuild sees a later PATH.
     */
    readonly rebuildMissingAndRefresh: Effect.Effect<ReadonlyArray<ServerHarness>>;

    /** Rebuilds and refreshes only the instances that read a secret, with the value the caller just read. */
    readonly applySecretAndRefresh: (
      reference: SecretReference,
      value: string,
    ) => Effect.Effect<ReadonlyArray<ServerHarness>>;

    /** Runs each instance's `beforeUpdate` so nothing X keeps idle holds the binary being replaced. */
    readonly prepareUpdate: (instanceIds: ReadonlyArray<HarnessInstanceId>) => Effect.Effect<void>;

    /** Only refreshed instances can verify an update; the published list still includes every row. */
    readonly refreshAfterUpdate: (
      harness: HarnessDriverKind,
      selectedInstanceId: HarnessInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerHarness>>;

    readonly refreshWorkspaceSnapshot: (input: {
      readonly instanceId: HarnessInstanceId;
      readonly cwd: string;
      /** Directory the driver scans; the snapshot stays keyed by `cwd`. Defaults to `cwd`. */
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      /** Skip harnesses whose scan finds only skills and commands. */
      readonly modelsOnly?: boolean;
    }) => Effect.Effect<ReadonlyArray<ServerHarness>>;

    /**
     * Queues a rescan of `cwd` for every instance that already scanned it, for when X itself
     * changed its skills (a worktree setup script). Clients refetch when the result differs.
     */
    readonly rescanWorkspace: (cwd: string) => Effect.Effect<void>;

    /**
     * Modes the instance offers that cannot run in `scanCwd`. Empty for an unknown instance and
     * for a provider that reports none.
     */
    readonly runtimeModeLimits: (input: {
      readonly instanceId: HarnessInstanceId;
      readonly scanCwd: string;
    }) => Effect.Effect<ReadonlyArray<HarnessRuntimeModeLimit>>;

    /**
     * Drop X Code-owned model caches before an explicit model refresh. Pass the
     * target of the refresh that follows. Background and ordinary refreshes
     * keep their cache timers and must not call this.
     */
    readonly invalidateModelCaches: (input: {
      readonly instanceId?: HarnessInstanceId | undefined;
      readonly cwd?: string | undefined;
      readonly fresh?: boolean | undefined;
    }) => Effect.Effect<void>;

    /**
     * For an opened model picker: refetch a model manifest older than a few
     * minutes. When it changed, recheck latest CLI versions and probe providers.
     */
    readonly refreshModelCatalog: Effect.Effect<void>;

    /**
     * Refresh usage limits without login-shell PATH, maintenance, or full health probes.
     * `fresh` marks a user's refresh; see `ManagedServerHarness.refreshUsage`.
     */
    readonly refreshUsageLimits: (
      instanceId?: HarnessInstanceId,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<void>;

    readonly getHarnessMaintenanceCapabilitiesForInstance: (
      instanceId: HarnessInstanceId,
      harness: HarnessDriverKind,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<HarnessMaintenanceCapabilities>;

    readonly setHarnessMaintenanceActionState: (input: {
      readonly instanceIds: ReadonlyArray<HarnessInstanceId>;
      readonly action: HarnessMaintenanceActionKind;
      readonly state: ServerHarnessUpdateState | null;
      readonly targetVersion?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<ServerHarness>>;

    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerHarness>>;
  }
>()("xcode/harness/HarnessRegistry") {}

const loadHarnesses = (
  harnessSources: ReadonlyArray<HarnessSnapshotSource>,
): Effect.Effect<ReadonlyArray<ServerHarness>> =>
  Effect.forEach(
    harnessSources,
    (harnessSource) =>
      harnessSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(harnessSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualHarnessMaintenanceCapabilities = (harness: HarnessDriverKind) =>
  makeManualOnlyHarnessMaintenanceCapabilities({
    harness,
    packageName: null,
  });

const hasModelCapabilities = (model: ServerHarness["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

/** A select that arrives without a default keeps the cached one while it is still offered. */
const retainSelectDefaults = (
  capabilities: ServerHarness["models"][number]["capabilities"],
  previous: ServerHarness["models"][number]["capabilities"],
): ServerHarness["models"][number]["capabilities"] => {
  if (!capabilities?.optionDescriptors || !previous?.optionDescriptors) return capabilities;
  let changed = false;
  const optionDescriptors = capabilities.optionDescriptors.map((descriptor) => {
    if (descriptor.type !== "select" || descriptor.currentValue !== undefined) return descriptor;
    const cached = previous.optionDescriptors?.find(
      (candidate) => candidate.id === descriptor.id && candidate.type === "select",
    );
    const currentValue = cached?.type === "select" ? cached.currentValue : undefined;
    if (
      currentValue === undefined ||
      !descriptor.options.some((option) => option.id === currentValue)
    ) {
      return descriptor;
    }
    changed = true;
    return { ...descriptor, currentValue };
  });
  return changed ? { ...capabilities, optionDescriptors } : capabilities;
};

const MAX_WORKSPACE_SNAPSHOTS_PER_HARNESS = 16;

function dropHarnessWorkspaceSnapshot(harness: ServerHarness, cwd: string): ServerHarness {
  return harness.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)
    ? {
        ...harness,
        workspaceSnapshots: harness.workspaceSnapshots.filter((snapshot) => snapshot.cwd !== cwd),
      }
    : harness;
}

export function upsertHarnessWorkspaceSnapshot(
  harness: ServerHarness,
  cwd: string,
  scopedSnapshot: HarnessWorkspaceSnapshot,
  fallbackCwd?: string,
): ServerHarness {
  // A scan of another directory has nothing a pending scan of this one may keep.
  const previousSnapshot = harness.workspaceSnapshots?.find(
    (snapshot) => snapshot.cwd === cwd && snapshot.fallbackCwd === fallbackCwd,
  );
  const optionDescriptors = scopedSnapshot.optionDescriptors ?? previousSnapshot?.optionDescriptors;
  const models = scopedSnapshot.workspaceModelsPending
    ? previousSnapshot?.models
    : scopedSnapshot.workspaceModels;
  const workspaceSnapshot = {
    cwd,
    ...(fallbackCwd === undefined ? {} : { fallbackCwd }),
    checkedAt: scopedSnapshot.checkedAt,
    slashCommands: scopedSnapshot.slashCommandsPending
      ? (previousSnapshot?.slashCommands ?? scopedSnapshot.slashCommands)
      : scopedSnapshot.slashCommands,
    ...(scopedSnapshot.slashCommandsPending ? { slashCommandsPending: true } : {}),
    skills: scopedSnapshot.skills,
    ...(optionDescriptors === undefined ? {} : { optionDescriptors }),
    ...(models === undefined ? {} : { models }),
    ...(scopedSnapshot.workspaceModelsPending ? { modelsPending: true } : {}),
  } satisfies NonNullable<ServerHarness["workspaceSnapshots"]>[number];
  return {
    ...harness,
    workspaceSnapshots: [
      ...(harness.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
      workspaceSnapshot,
    ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_HARNESS),
  };
}

const shouldRetainMissingHarnessModels = (harness: ServerHarness): boolean => {
  if (harness.driver === HarnessDriverKind.make("pi")) {
    // Pi auth becomes known only after inventory discovery: empty means unauthenticated; failed/interactive discovery preserves unknown auth and cached models.
    return !(
      harness.installed &&
      (harness.status === "ready" || harness.status === "warning") &&
      harness.auth.status !== "unknown"
    );
  }

  if (harness.driver === HarnessDriverKind.make("acpRegistry")) {
    // Only completed ACP discovery provides nativeSessions and inventory; placeholder probes cannot establish auth for agents without sign-in.
    return !(
      harness.installed &&
      harness.status === "ready" &&
      harness.nativeSessions !== undefined
    );
  }

  if (harness.driver === HarnessDriverKind.make("kiro")) {
    // Kiro is ready once `whoami` confirms the account, even when `--list-models` failed and
    // the snapshot fell back to the built-in list.
    return true;
  }

  if (harness.driver === HarnessDriverKind.make("claudeAgent")) {
    // Claude Code keeps one gateway model cache per Claude home, for one base URL at a time, so a
    // ready probe can omit this instance's gateway models after another instance or a terminal
    // `claude` on a different gateway rewrote that cache.
    return harness.status !== "ready" || harness.modelsIncomplete === true;
  }

  const isAntigravity = harness.driver === HarnessDriverKind.make("antigravity");
  const isCodex = harness.driver === HarnessDriverKind.make("codex");
  const isOpenCode = harness.driver === HarnessDriverKind.make("opencode");
  if (!isAntigravity && !isCodex && !isOpenCode) {
    // Any other driver must report ready only after a completed model listing, or opt out above:
    // a ready list is authoritative, and warning/error probes keep the old models.
    return !(harness.installed && harness.status === "ready");
  }

  if (
    (isAntigravity || isCodex) &&
    (!harness.enabled || harness.auth.status === "unauthenticated")
  ) {
    return false;
  }

  // Antigravity's local health check does not authenticate or discover models.
  const isPendingAntigravityAuthentication =
    isAntigravity && harness.status === "warning" && harness.auth.status === "unknown";
  const isPendingInitialProbe =
    harness.enabled && !harness.installed && harness.status === "warning";
  // A cold OpenCode server can finish its probe as a warning before it lists any models.
  const isIncompleteInstalledProbe =
    harness.installed &&
    (harness.status === "error" || ((isCodex || isOpenCode) && harness.status === "warning"));
  return isPendingAntigravityAuthentication || isPendingInitialProbe || isIncompleteInstalledProbe;
};

const shouldRetainMissingOpenCodeMetadata = (harness: ServerHarness): boolean =>
  harness.driver === HarnessDriverKind.make("opencode") &&
  shouldRetainMissingHarnessModels(harness);

const mergeHarnessModels = (
  harness: ServerHarness,
  previousModels: ReadonlyArray<ServerHarness["models"][number]>,
  nextModels: ReadonlyArray<ServerHarness["models"][number]>,
): ReadonlyArray<ServerHarness["models"][number]> => {
  const shouldRetainMissingModels = shouldRetainMissingHarnessModels(harness);
  const updateRequiredSlugs = new Set(harness.updateRequiredModels?.map((model) => model.slug));
  const unavailableProviders = new Set(
    harness.providers?.flatMap((provider) =>
      provider.unavailableReason === undefined ? [] : [provider.name],
    ),
  );
  const retainablePreviousModels = previousModels.filter(
    (model) =>
      !model.isCustom &&
      !updateRequiredSlugs.has(model.slug) &&
      !unavailableProviders.has(model.provider ?? ""),
  );

  if (shouldRetainMissingModels && nextModels.length === 0 && retainablePreviousModels.length > 0) {
    return retainablePreviousModels;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  const preserveDefault =
    nextModels.length > 0 && !nextModels.some((model) => model.isDefault === true);
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel) {
      return model;
    }
    const capabilities =
      !hasModelCapabilities(model) && hasModelCapabilities(previousModel)
        ? previousModel.capabilities
        : retainSelectDefaults(model.capabilities, previousModel.capabilities);
    const retainDefault = preserveDefault && previousModel.isDefault === true;
    if (capabilities === model.capabilities && !retainDefault) {
      return model;
    }
    const aliases = retainDefault
      ? [...new Set([...(model.aliases ?? []), ...(previousModel.aliases ?? [])])]
      : undefined;
    return {
      ...model,
      ...(capabilities === model.capabilities ? {} : { capabilities }),
      ...(retainDefault
        ? {
            isDefault: true,
            ...(aliases && aliases.length > 0 ? { aliases } : {}),
          }
        : {}),
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return shouldRetainMissingModels
    ? [...mergedModels, ...retainablePreviousModels.filter((model) => !nextSlugs.has(model.slug))]
    : mergedModels;
};

/** Antigravity health checks only initialize; preserve previously verified Google auth across restarts. */
const carrySavedAntigravityAccount = (
  previousHarness: ServerHarness,
  nextHarness: ServerHarness,
): Pick<ServerHarness, "auth" | "status"> | undefined => {
  const antigravity = HarnessDriverKind.make("antigravity");
  if (
    nextHarness.driver !== antigravity ||
    previousHarness.driver !== antigravity ||
    !nextHarness.enabled ||
    nextHarness.auth.status !== "unknown" ||
    previousHarness.auth.status !== "authenticated" ||
    (nextHarness.auth.type !== undefined && nextHarness.auth.type !== previousHarness.auth.type) ||
    (!nextHarness.installed && nextHarness.status !== "warning")
  ) {
    return undefined;
  }
  const status =
    nextHarness.installed && nextHarness.status === "warning" ? "ready" : nextHarness.status;
  const auth = nextHarness.usageLimits
    ? { ...previousHarness.auth, email: nextHarness.auth.email }
    : previousHarness.auth;
  return { auth, status };
};

/** One failed check after a ready one is often transient, so its retained catalog stays offered. */
const retainsReadyCatalog = (
  previousHarness: ServerHarness,
  nextHarness: ServerHarness,
  status: ServerHarness["status"],
  models: ServerHarness["models"],
): boolean =>
  nextHarness.enabled &&
  nextHarness.installed &&
  (status === "error" || status === "warning") &&
  nextHarness.auth.status !== "unauthenticated" &&
  models.length > 0 &&
  (previousHarness.status === "ready" ||
    // Usage and metadata updates republish the same check.
    (previousHarness.modelsRetained === true &&
      previousHarness.checkedAt === nextHarness.checkedAt));

export const mergeHarnessSnapshot = (
  previousHarness: ServerHarness | undefined,
  nextHarness: ServerHarness,
): ServerHarness => {
  if (
    !previousHarness ||
    previousHarness.auth.subscriptionSharing !== nextHarness.auth.subscriptionSharing
  ) {
    return nextHarness;
  }
  const savedAccount = carrySavedAntigravityAccount(previousHarness, nextHarness);
  const { message: _uncheckedMessage, ...nextWithoutMessage } = nextHarness;
  const models = mergeHarnessModels(nextHarness, previousHarness.models, nextHarness.models);
  // Folder catalogs were compared with the old machine catalog, so every folder rescans.
  const previousWorkspaceSnapshots = Equal.equals(models, previousHarness.models)
    ? previousHarness.workspaceSnapshots
    : previousHarness.workspaceSnapshots?.map((snapshot) => ({
        ...snapshot,
        modelsPending: true,
      }));
  const nextWorkspaceSnapshots = nextHarness.workspaceSnapshots;
  // A provider reports only folders its own sessions saw, so registry scans of other folders stay.
  const workspaceSnapshots =
    nextWorkspaceSnapshots === undefined ||
    !nextHarness.enabled ||
    nextHarness.auth.status === "unauthenticated" ||
    (!nextHarness.installed && nextHarness.status === "error")
      ? (nextWorkspaceSnapshots ?? previousWorkspaceSnapshots)
      : [
          ...(previousWorkspaceSnapshots ?? []).filter(
            ({ cwd }) => !nextWorkspaceSnapshots.some((snapshot) => snapshot.cwd === cwd),
          ),
          ...nextWorkspaceSnapshots,
        ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_HARNESS);
  return {
    ...(savedAccount?.status === "ready" ? nextWithoutMessage : nextHarness),
    ...savedAccount,
    models,
    ...(retainsReadyCatalog(
      previousHarness,
      nextHarness,
      savedAccount?.status ?? nextHarness.status,
      models,
    )
      ? { modelsRetained: true }
      : {}),
    ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
    ...(nextHarness.workspaceRescannedAt === undefined &&
    previousHarness.workspaceRescannedAt !== undefined
      ? { workspaceRescannedAt: previousHarness.workspaceRescannedAt }
      : {}),
    ...(shouldRetainMissingOpenCodeMetadata(nextHarness)
      ? {
          slashCommands:
            nextHarness.slashCommands.length === 0
              ? previousHarness.slashCommands
              : nextHarness.slashCommands,
          skills: nextHarness.skills.length === 0 ? previousHarness.skills : nextHarness.skills,
        }
      : {}),
  };
};

const haveHarnessesChanged = (
  previousHarnesses: ReadonlyArray<ServerHarness>,
  nextHarnesses: ReadonlyArray<ServerHarness>,
): boolean =>
  !Equal.equals(previousHarnesses, nextHarnesses) ||
  nextHarnesses.some(
    (harness, index) => usageProbeTime(harness) !== usageProbeTime(previousHarnesses[index]!),
  );

const correlateSnapshotWithSource = (
  source: HarnessSnapshotSource,
  snapshot: ServerHarness,
): Effect.Effect<ServerHarness> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

const snapshotInstanceKey = (harness: ServerHarness): HarnessInstanceId => {
  return harness.instanceId;
};

// Rebuilt instances have new PubSubs; capture their fresh closures instead of a closed source.
const buildSnapshotSource = (instance: HarnessInstance): HarnessSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: instance.snapshot.refresh,
  streamChanges: instance.snapshot.streamChanges,
});

export const layer = Layer.effect(
  HarnessRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* HarnessInstanceRegistry.HarnessInstanceRegistry;
    // The gate sits below the instance registry, so the registry tells it which installation an
    // instance runs; only command installs replace files in place.
    const installationGate = yield* Effect.serviceOption(
      HarnessInstallationGate.HarnessInstallationGate,
    );
    if (Option.isSome(installationGate)) {
      yield* installationGate.value.setInstallationResolver((instanceId) =>
        instanceRegistry
          .getInstance(instanceId)
          .pipe(
            Effect.flatMap((instance) =>
              instance
                ? instance.snapshot
                    .resolveMaintenance()
                    .pipe(Effect.map(HarnessInstallationGate.launchedInstallation))
                : Effect.succeed(null),
            ),
          ),
      );
    }
    const instanceRegistryMutator =
      yield* HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator;
    const manifestService = yield* ModelManifest.ModelManifest;
    const latestVersions = yield* HarnessLatestVersions.HarnessLatestVersions;
    const updateChecksEnabled = (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
      Effect.map((settings) => settings.enableHarnessUpdateChecks),
      Effect.orElseSucceed(() => false),
    );
    const serviceScope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerHarness>>(),
      PubSub.shutdown,
    );

    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackHarnesses = yield* loadHarnesses(bootSources);
    const fallbackByInstance = new Map<HarnessInstanceId, ServerHarness>();
    for (let index = 0; index < fallbackHarnesses.length; index++) {
      const harness = fallbackHarnesses[index];
      const source = bootSources[index];
      if (harness === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, harness);
    }
    // Read after the snapshots: a snapshot read as awaiting is the pre-check placeholder.
    const awaitingBootInstances = new Set<HarnessInstance>();
    for (const instance of bootInstances) {
      if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) {
        awaitingBootInstances.add(instance);
      }
    }

    const bootHarnesses = yield* Effect.forEach(
      bootSources,
      (source, index) =>
        Effect.gen(function* () {
          const filePath = yield* resolveHarnessStatusCachePath({
            cacheDir: config.harnessStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackHarness = fallbackByInstance.get(source.instanceId);
          if (fallbackHarness === undefined) {
            return undefined;
          }
          // A completed check is seeded by the boot upsert instead, which persists it.
          const placeholder = awaitingBootInstances.has(bootInstances[index]!)
            ? fallbackHarness
            : undefined;
          return yield* readHarnessStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedHarness) => {
              if (cachedHarness === undefined) {
                return Effect.succeed(placeholder);
              }
              const correlation = {
                cachedHarness,
                fallbackHarness,
              } as const;
              if (!isCachedHarnessCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedHarness.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedHarness.driver ?? null,
                }).pipe(Effect.as(placeholder));
              }
              return Effect.succeed(hydrateCachedHarness(correlation));
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((harnesses) =>
        orderHarnessSnapshots(
          harnesses.filter((harness): harness is ServerHarness => harness !== undefined),
        ),
      ),
    );
    const initialManifest = yield* manifestService.current;
    const classifyCompatibility = (
      harness: ServerHarness,
      manifest: ModelManifest.ModelManifestData,
    ) =>
      applyHarnessCompatibility(
        harness,
        manifest.compatibility,
        ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
      );
    const harnessesRef = yield* Ref.make<ReadonlyArray<ServerHarness>>(
      bootHarnesses.map((harness) => classifyCompatibility(harness, initialManifest)),
    );
    const workspaceRefreshesRef = yield* Ref.make<
      ReadonlyMap<HarnessInstance, ReadonlyMap<string, Deferred.Deferred<void>>>
    >(new Map());
    const workspaceRescans = yield* Queue.unbounded<{
      readonly instance: HarnessInstance;
      readonly cwd: string;
    }>();
    // Mutable so a harness commit can read and clear it in the same synchronous step.
    const maintenanceActionStatesRef = MutableRef.make<
      ReadonlyMap<
        HarnessInstanceId,
        { readonly update?: ServerHarnessUpdateState; readonly targetVersion?: string | undefined }
      >
    >(new Map());

    const liveSubsRef = yield* Ref.make<ReadonlyMap<HarnessInstanceId, HarnessInstance>>(new Map());
    const syncSemaphore = yield* Semaphore.make(1);

    // The row each instance's cache file should end up with, set in commit order.
    const latestToPersist = new Map<HarnessInstanceId, ServerHarness>();
    const persistHarness = Effect.fn("HarnessRegistry.persistHarness")(function* (
      harness: ServerHarness,
    ): Effect.fn.Return<void> {
      const key = snapshotInstanceKey(harness);
      const filePath = yield* resolveHarnessStatusCachePath({
        cacheDir: config.harnessStatusCacheDir,
        instanceId: key,
      }).pipe(Effect.provideService(Path.Path, path));
      const {
        workspaceSnapshots: _workspaceSnapshots,
        workspaceRescannedAt: _workspaceRescannedAt,
        ...machineHarness
      } = harness;
      yield* writeHarnessStatusCache({ filePath, harness: machineHarness }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.tapError(Effect.logError),
        Effect.ignore,
      );
      // Writes can overlap, so this older one may have just replaced a newer commit's file.
      const latest = latestToPersist.get(key);
      if (latest !== undefined && latest !== harness) yield* persistHarness(latest);
    });

    const applyHarnessUpdateState = (harness: ServerHarness): ServerHarness => {
      const updateState = MutableRef.get(maintenanceActionStatesRef).get(
        harness.instanceId,
      )?.update;
      if (!updateState) {
        const { updateState: _updateState, ...harnessWithoutUpdateState } = harness;
        return harnessWithoutUpdateState;
      }
      return {
        ...harness,
        updateState,
      };
    };

    // Latest-version status cannot resolve a failed recommended-version install.
    const clearResolvedUpdateState = (harness: ServerHarness) => {
      if (harness.versionAdvisory?.status !== "current") return;
      const previous = MutableRef.get(maintenanceActionStatesRef);
      const action = previous.get(harness.instanceId);
      if (
        action?.targetVersion !== undefined ||
        (action?.update?.status !== "unchanged" && action?.update?.status !== "failed")
      ) {
        return;
      }
      const next = new Map(previous);
      next.delete(harness.instanceId);
      MutableRef.set(maintenanceActionStatesRef, next);
    };

    // Orders an instance's snapshots by arrival; `checkedAt` cannot, because the clock can move back.
    type SnapshotSource = { readonly instance: HarnessInstance; readonly seq: number };
    let lastSnapshotSeq = 0;
    const committedSnapshotSeqs = new WeakMap<HarnessInstance, number>();
    const nextSnapshotSource = (instance: HarnessInstance): SnapshotSource => ({
      instance,
      seq: ++lastSnapshotSeq,
    });
    // Stamped before the read, so a snapshot streamed in meanwhile counts as newer.
    const readInstanceSnapshot = (instance: HarnessInstance) =>
      Effect.suspend(() => {
        const source = nextSnapshotSource(instance);
        return instance.snapshot.getSnapshot.pipe(Effect.map((harness) => ({ harness, source })));
      });

    const upsertHarnesses = Effect.fn("upsertHarnesses")(function* (
      nextHarnesses: ReadonlyArray<ServerHarness>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
        readonly source?: SnapshotSource;
      },
    ) {
      const manifest = yield* manifestService.current;
      const { changed, harnesses, harnessesToPersist } = yield* Ref.modify(
        harnessesRef,
        (previousHarnesses) => {
          const source = options?.source;
          if (source !== undefined) {
            if (source.seq < (committedSnapshotSeqs.get(source.instance) ?? 0)) {
              const harnessesToPersist: Array<ServerHarness> = [];
              return [
                { changed: false, harnesses: previousHarnesses, harnessesToPersist },
                previousHarnesses,
              ];
            }
            committedSnapshotSeqs.set(source.instance, source.seq);
            nextHarnesses.forEach(clearResolvedUpdateState);
          }
          const mergedHarnesses = new Map(
            previousHarnesses.map((harness) => [snapshotInstanceKey(harness), harness] as const),
          );
          const updatedKeys = new Set<HarnessInstanceId>();

          for (const rawHarness of nextHarnesses) {
            const harness = applyHarnessUpdateState(rawHarness);
            const key = snapshotInstanceKey(harness);
            updatedKeys.add(key);
            mergedHarnesses.set(
              key,
              options?.replace === true
                ? harness
                : mergeHarnessSnapshot(mergedHarnesses.get(key), harness),
            );
          }

          const harnesses = orderHarnessSnapshots(
            [...mergedHarnesses.values()].map((harness) =>
              classifyCompatibility(harness, manifest),
            ),
          );
          const changed = haveHarnessesChanged(previousHarnesses, harnesses);
          const harnessesToPersist =
            changed && options?.persist !== false
              ? harnesses.filter((harness) => updatedKeys.has(snapshotInstanceKey(harness)))
              : [];
          for (const harness of harnessesToPersist) {
            latestToPersist.set(snapshotInstanceKey(harness), harness);
          }
          return [{ changed, harnesses, harnessesToPersist }, harnesses];
        },
      );

      if (changed) {
        yield* Effect.forEach(harnessesToPersist, persistHarness, {
          concurrency: "unbounded",
          discard: true,
        });
        if (options?.publish !== false) {
          // A newer upsert may have committed and published during the cache write; never republish an older array.
          yield* PubSub.publish(changesPubSub, yield* Ref.get(harnessesRef));
        }
      }

      return harnesses;
    });

    const compatibilityRefreshRunning = yield* Ref.make(false);
    // Reclassify the current model after fetch; republishing the old probe could overwrite newer health results.
    const refreshCompatibility = Effect.gen(function* () {
      if (!(yield* Ref.getAndSet(compatibilityRefreshRunning, true))) {
        yield* manifestService.refresh.pipe(
          Effect.andThen(upsertHarnesses([], { persist: false })),
          Effect.ensuring(Ref.set(compatibilityRefreshRunning, false)),
          Effect.forkIn(serviceScope),
        );
      }
    });
    const syncHarness = Effect.fn("syncHarness")(function* (
      harness: ServerHarness,
      source: SnapshotSource,
    ) {
      const harnesses = yield* upsertHarnesses([harness], { source });
      yield* refreshCompatibility;
      return harnesses;
    });

    const setHarnessMaintenanceActionState = Effect.fn("setHarnessMaintenanceActionState")(
      function* (input: {
        readonly instanceIds: ReadonlyArray<HarnessInstanceId>;
        readonly action: "update";
        readonly state: ServerHarnessUpdateState | null;
        readonly targetVersion?: string | undefined;
      }) {
        const targetIds = new Set(input.instanceIds);
        if (targetIds.size === 0) {
          return yield* Ref.get(harnessesRef);
        }
        MutableRef.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of targetIds) {
            if (input.state === null || input.state.status === "idle") {
              next.delete(instanceId);
            } else {
              next.set(instanceId, { update: input.state, targetVersion: input.targetVersion });
            }
          }
          return next;
        });

        const [previousHarnesses, harnesses] = yield* Ref.modify(harnessesRef, (prev) => {
          const next = prev.map((candidate) =>
            targetIds.has(candidate.instanceId) ? applyHarnessUpdateState(candidate) : candidate,
          );
          return [[prev, next] as const, next];
        });
        if (haveHarnessesChanged(previousHarnesses, harnesses)) {
          yield* PubSub.publish(changesPubSub, yield* Ref.get(harnessesRef));
        }
        return harnesses;
      },
    );

    const isCurrentInstance = (instance: HarnessInstance) =>
      instanceRegistry
        .getInstance(instance.instanceId)
        .pipe(Effect.map((current) => current === instance));

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (instance: HarnessInstance) {
      const harnessSource = buildSnapshotSource(instance);
      // Enrichment can publish a newer snapshot before refresh returns its pre-enrichment probe.
      const probe = yield* harnessSource.refresh.pipe(
        Effect.andThen(readInstanceSnapshot(instance)),
        Effect.exit,
      );
      // Settings can replace or remove the instance mid-probe; its late result or failure is stale.
      if (!(yield* isCurrentInstance(instance))) {
        return yield* Ref.get(harnessesRef);
      }
      const { harness, source } = yield* probe;
      return yield* correlateSnapshotWithSource(harnessSource, harness).pipe(
        Effect.flatMap((next) => syncHarness(next, source)),
      );
    });

    type RefreshAllCompletion = Deferred.Deferred<ReadonlyArray<ServerHarness>>;
    // A refresh is how a user asks X Code to see a CLI installed since launch; a burst shares one probe.
    // Drivers copy the environment when built, so instances still missing their CLI are rebuilt
    // on the new PATH. They cannot have live sessions, and installed ones keep theirs.
    // Compared with the last PATH seen here, since other features re-read the login shell too.
    const hostEnvironment = yield* HostProcess.Environment;
    const readHostPath = () => hostEnvironment.PATH ?? hostEnvironment.Path ?? hostEnvironment.path;
    const lastHostPathRef = yield* Ref.make(readHostPath());
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const refreshHostPath = yield* refreshWindowsPath().pipe(
      Effect.andThen(refreshPathFromLoginShell()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.andThen(
        Effect.suspend(() => {
          const path = readHostPath();
          return Ref.getAndSet(lastHostPathRef, path).pipe(Effect.map((last) => last !== path));
        }),
      ),
      Effect.flatMap((changed) =>
        changed
          ? Ref.get(harnessesRef).pipe(
              Effect.flatMap((harnesses) =>
                instanceRegistryMutator.rebuild(
                  harnesses
                    .filter((harness) => harness.enabled && !harness.installed)
                    .map((harness) => harness.instanceId),
                ),
              ),
            )
          : Effect.void,
      ),
      Effect.cachedWithTTL(Duration.seconds(10)),
    );
    const cacheGenerationRef = yield* Ref.make(0);
    const refreshAllInFlightRef = yield* Ref.make<
      Option.Option<{ readonly completion: RefreshAllCompletion; readonly generation: number }>
    >(Option.none());

    // What the last full pass could see; a later manifest fetch does not reach providers by itself.
    const probedManifestUpdatedAt = yield* Ref.make(initialManifest.updatedAt);

    const refreshAll = Effect.fn("refreshAll")(function* () {
      yield* refreshHostPath;
      const targetGeneration = yield* Ref.get(cacheGenerationRef);
      while (true) {
        const currentGeneration = yield* Ref.get(cacheGenerationRef);
        const claimed = yield* Ref.modify(
          refreshAllInFlightRef,
          (
            inFlight,
          ): readonly [
            {
              readonly kind: "owner" | "join" | "wait-stale";
              readonly completion: RefreshAllCompletion;
            },
            Option.Option<{
              readonly completion: RefreshAllCompletion;
              readonly generation: number;
            }>,
          ] => {
            if (Option.isSome(inFlight)) {
              return [
                {
                  kind: inFlight.value.generation >= targetGeneration ? "join" : "wait-stale",
                  completion: inFlight.value.completion,
                },
                inFlight,
              ];
            }
            const completion = Deferred.makeUnsafe<ReadonlyArray<ServerHarness>>();
            return [
              { kind: "owner", completion },
              Option.some({ completion, generation: currentGeneration }),
            ];
          },
        );
        if (claimed.kind === "wait-stale") {
          // A pass started before `invalidateModelCaches` may have already read stale caches.
          // Wait for it to finish, then start or join a fresh pass for `targetGeneration`.
          yield* Deferred.await(claimed.completion).pipe(Effect.catchDefect(() => Effect.void));
          continue;
        }
        if (claimed.kind === "owner") {
          // Detach shared passes so the first caller's interruption cannot cancel other callers' work.
          // Syncing first keeps a refresh right after a rebuild from probing the replaced instance.
          yield* manifestService.current.pipe(
            Effect.flatMap(({ updatedAt }) =>
              syncLiveSourcesAndContinue.pipe(
                Effect.andThen(Ref.get(liveSubsRef)),
                Effect.flatMap((instances) =>
                  Effect.forEach(instances.values(), (instance) => refreshOneSource(instance), {
                    concurrency: "unbounded",
                    discard: true,
                  }),
                ),
                Effect.andThen(Ref.get(harnessesRef)),
                Effect.tap(() => Ref.set(probedManifestUpdatedAt, updatedAt)),
              ),
            ),
            Effect.onExit((exit) =>
              Ref.update(refreshAllInFlightRef, (current) =>
                Option.isSome(current) && current.value.completion === claimed.completion
                  ? Option.none()
                  : current,
              ).pipe(Effect.andThen(Deferred.done(claimed.completion, exit))),
            ),
            Effect.forkDetach,
          );
        }
        return yield* Deferred.await(claimed.completion);
      }
    });

    const refresh = Effect.fn("refresh")(function* (harness?: HarnessDriverKind) {
      if (harness === undefined) {
        return yield* refreshAll();
      }
      return yield* refreshInstance(defaultInstanceIdForDriver(harness));
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (instanceId: HarnessInstanceId) {
      yield* refreshHostPath;
      yield* syncLiveSourcesAndContinue;
      const instance = (yield* Ref.get(liveSubsRef)).get(instanceId);
      if (!instance) {
        return yield* Ref.get(harnessesRef);
      }
      return yield* refreshOneSource(instance);
    });

    const reloadSecretsAndRefresh = Effect.fn("reloadSecretsAndRefresh")(function* (
      instanceId?: HarnessInstanceId,
    ) {
      yield* instanceRegistryMutator.reloadSecrets(instanceId);
      return yield* instanceId === undefined ? refresh() : refreshInstance(instanceId);
    });

    // Only instances whose CLI was not found are rebuilt; installed ones may have live sessions.
    const rebuildMissingAndRefresh = Effect.fn("rebuildMissingAndRefresh")(function* () {
      const instances = yield* instanceRegistry.listInstances;
      yield* refresh().pipe(Effect.catchCause(recoverRefreshFailure));
      const missing = yield* Effect.filter(instances, (instance) =>
        Effect.gen(function* () {
          // ACP also reports installed:false for setup states unrelated to executable discovery.
          if (
            !instance.enabled ||
            instance.driverKind === "acpRegistry" ||
            !(yield* isCurrentInstance(instance))
          )
            return false;
          const snapshot = yield* instance.snapshot.getSnapshot;
          return !snapshot.installed;
        }),
      );
      if (missing.length === 0) return yield* Ref.get(harnessesRef);
      yield* instanceRegistryMutator.rebuild(missing.map((instance) => instance.instanceId));
      // A shared pass already in flight may hold the retired instances, so probe each rebuilt one.
      yield* Effect.forEach(
        missing,
        (instance) =>
          refreshInstance(instance.instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
        { concurrency: "unbounded", discard: true },
      );
      return yield* Ref.get(harnessesRef);
    });

    const applySecretAndRefresh = Effect.fn("applySecretAndRefresh")(function* (
      reference: SecretReference,
      value: string,
    ) {
      const instanceIds = yield* instanceRegistryMutator.applySecret(reference, value);
      yield* Effect.forEach(instanceIds, refreshInstance, { discard: true });
      return yield* Ref.get(harnessesRef);
    });

    const prepareUpdate = Effect.fn("prepareUpdate")(function* (
      instanceIds: ReadonlyArray<HarnessInstanceId>,
    ) {
      yield* Effect.forEach(
        instanceIds,
        (instanceId) =>
          instanceRegistry
            .getInstance(instanceId)
            .pipe(Effect.flatMap((instance) => instance?.beforeUpdate ?? Effect.void)),
        { concurrency: "unbounded", discard: true },
      );
    });

    const refreshAfterUpdate = Effect.fn("refreshAfterUpdate")(function* (
      harness: HarnessDriverKind,
      selectedInstanceId: HarnessInstanceId,
    ) {
      yield* manifestService.forceRefresh;
      const instances = (yield* instanceRegistry.listInstances).filter(
        (instance) =>
          instance.driverKind === harness &&
          (instance.enabled || instance.instanceId === selectedInstanceId),
      );
      const failedInstances = new Set<HarnessInstanceId>();
      const recoverInstanceFailure = Effect.fn("recoverPostUpdateRefreshFailure")(function* (
        instanceId: HarnessInstanceId,
        cause: Cause.Cause<unknown>,
      ) {
        if (Cause.hasInterruptsOnly(cause)) {
          return yield* Effect.interrupt;
        }
        yield* Effect.logError("provider post-update refresh failed", {
          instanceId,
          cause: Cause.pretty(cause),
        });
        failedInstances.add(instanceId);
        // A cached ready snapshot cannot verify a successful update.
        return yield* updateHarnesses((harnesses) =>
          harnesses.map((candidate) =>
            candidate.instanceId === instanceId
              ? { ...candidate, status: "error", message: "Provider refresh failed after update." }
              : candidate,
          ),
        );
      });
      // Instances can share the replaced service, so none may invalidate before it restarts.
      const selectedInstance = instances.find(
        (instance) => instance.instanceId === selectedInstanceId,
      );
      if (selectedInstance?.afterUpdate !== undefined) {
        // The probe below reports what is running, so a failed hook needs no status of its own.
        yield* selectedInstance.afterUpdate.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("provider post-update hook failed", {
                  instanceId: selectedInstance.instanceId,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }
      // Accounts can share an installation, but discovery must use each
      // instance's own executable, environment, and credentials.
      yield* Effect.forEach(
        instances,
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
            yield* Effect.forEach(
              latestHarnessVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }).pipe(Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause))),
        { concurrency: "unbounded", discard: true },
      );
      yield* Effect.forEach(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        (instance) =>
          refreshOneSource(instance).pipe(
            Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      // A replaced instance's cached row did not come from this pass's probe.
      const refreshedInstances = yield* Effect.filter(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        isCurrentInstance,
      );
      const refreshedInstanceIds = new Set(
        refreshedInstances.map((instance) => instance.instanceId),
      );
      return (yield* Ref.get(harnessesRef)).filter((candidate) =>
        refreshedInstanceIds.has(candidate.instanceId),
      );
    });

    const getHarnessMaintenanceCapabilitiesForInstance = Effect.fn(
      "getHarnessMaintenanceCapabilitiesForInstance",
    )(function* (
      instanceId: HarnessInstanceId,
      harness: HarnessDriverKind,
      options?: { readonly fresh?: boolean },
    ) {
      // liveSubsRef trails reconciliation and could run a retired instance's command; read the registry.
      const instance = yield* instanceRegistry.getInstance(instanceId);
      if (!instance || instance.driverKind !== harness) {
        return makeManualHarnessMaintenanceCapabilities(harness);
      }
      return yield* instance.snapshot.resolveMaintenance(options);
    });

    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableHarnesses = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<HarnessInstanceId, HarnessInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<HarnessInstanceId>(nextByInstance.keys());
        for (const harness of unavailableHarnesses) {
          knownInstanceIds.add(snapshotInstanceKey(harness));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        const carriedOver = new Map<HarnessInstanceId, HarnessInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        const newlyAdded: Array<readonly [HarnessInstanceId, HarnessInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        const rebuiltInstanceIds = new Set(
          newlyAdded
            .map(([instanceId]) => instanceId)
            .filter((instanceId) => previousSubs.has(instanceId)),
        );
        if (rebuiltInstanceIds.size > 0) {
          const [previousHarnesses, harnesses] = yield* Ref.modify(
            harnessesRef,
            (previousHarnesses) => {
              const harnesses = previousHarnesses.map((harness) => {
                if (!rebuiltInstanceIds.has(harness.instanceId)) return harness;
                const { workspaceSnapshots: _workspaceSnapshots, ...machineSnapshot } = harness;
                return machineSnapshot;
              });
              return [[previousHarnesses, harnesses] as const, harnesses];
            },
          );
          if (haveHarnessesChanged(previousHarnesses, harnesses)) {
            yield* PubSub.publish(changesPubSub, harnesses);
          }
        }

        // Subscribe before reading so a probe completing mid-sync is observed by at least one path.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          // Stamped on arrival: a slow cache write holds up the consumer, not the order.
          const updates = yield* source.streamChanges.pipe(
            Stream.map((harness) => ({ harness, source: nextSnapshotSource(instance) })),
            Stream.toQueue({ capacity: "unbounded" }),
          );
          // A replaced instance stays open while its sessions drain; its snapshots are stale.
          yield* Stream.runForEach(Stream.fromQueue(updates), (update) =>
            Effect.gen(function* () {
              if (!(yield* isCurrentInstance(instance))) return;
              yield* correlateSnapshotWithSource(source, update.harness).pipe(
                Effect.flatMap((next) => syncHarness(next, update.source)),
              );
            }),
          ).pipe(Effect.forkScoped);
          if (instance.workspaceRescans) {
            yield* Stream.runForEach(instance.workspaceRescans, (cwd) =>
              Queue.offer(workspaceRescans, { instance, cwd }),
            ).pipe(Effect.forkScoped);
          }
        }
        yield* Effect.yieldNow;

        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) =>
            Effect.gen(function* () {
              const { harness, source } = yield* readInstanceSnapshot(instance);
              // Boot shows the cached status until this instance's first check publishes a result.
              if (
                awaitingBootInstances.has(instance) &&
                (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false))
              ) {
                return yield* refreshCompatibility;
              }
              yield* correlateSnapshotWithSource(buildSnapshotSource(instance), harness).pipe(
                Effect.flatMap((next) => syncHarness(next, source)),
              );
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        // A rename or a usage access answer keeps the instance live, so it only arrives from a fresh read.
        const published = new Map(
          (yield* Ref.get(harnessesRef)).map((harness) => [harness.instanceId, harness]),
        );
        yield* Effect.forEach(
          carriedOver.values(),
          (instance) =>
            Effect.gen(function* () {
              // Its first check publishes the new label anyway; the placeholder must not replace the cache.
              if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) return;
              const { harness, source } = yield* readInstanceSnapshot(instance);
              const previous = published.get(instance.instanceId);
              if (
                previous?.displayName !== harness.displayName ||
                previous?.accentColor !== harness.accentColor ||
                previous?.usageLimits?.usageAccessDenied !== harness.usageLimits?.usageAccessDenied
              ) {
                yield* syncHarness(harness, source);
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertHarnesses(unavailableHarnesses, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        const [previousHarnesses, harnesses] = yield* Ref.modify(
          harnessesRef,
          (previousHarnesses) => {
            const harnesses = orderHarnessSnapshots(
              previousHarnesses.filter((harness) =>
                knownInstanceIds.has(snapshotInstanceKey(harness)),
              ),
            );
            return [[previousHarnesses, harnesses] as const, harnesses];
          },
        );
        if (haveHarnessesChanged(previousHarnesses, harnesses)) {
          yield* PubSub.publish(changesPubSub, harnesses);
        }
        MutableRef.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
      Scope.provide(serviceScope),
    );

    yield* upsertHarnesses(
      fallbackHarnesses.filter((_, index) => !awaitingBootInstances.has(bootInstances[index]!)),
      { publish: false },
    );
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    yield* syncLiveSources;
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(harnessesRef);
    });

    const updateHarnesses = (
      update: (harnesses: ReadonlyArray<ServerHarness>) => ReadonlyArray<ServerHarness>,
    ) =>
      Ref.modify(harnessesRef, (currentHarnesses) => {
        const nextHarnesses = update(currentHarnesses);
        return [[currentHarnesses, nextHarnesses] as const, nextHarnesses];
      }).pipe(
        Effect.tap(([previousHarnesses, nextHarnesses]) =>
          haveHarnessesChanged(previousHarnesses, nextHarnesses)
            ? PubSub.publish(changesPubSub, nextHarnesses)
            : Effect.void,
        ),
        Effect.map(([, nextHarnesses]) => nextHarnesses),
      );

    interface WorkspaceSnapshotRefresh {
      readonly instanceId: HarnessInstanceId;
      readonly cwd: string;
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      readonly modelsOnly?: boolean;
      // Set by an instance's own report that its workspace skills changed.
      readonly rescan?: HarnessInstance;
    }
    const scanWorkspaceSnapshot = (
      input: WorkspaceSnapshotRefresh,
    ): Effect.Effect<ReadonlyArray<ServerHarness>, HarnessDriverError> =>
      refreshWorkspaceSnapshot(input);
    const refreshWorkspaceSnapshot = Effect.fn("refreshWorkspaceSnapshot")(function* (
      input: WorkspaceSnapshotRefresh,
    ) {
      const workspaceSnapshotOf = (candidate: ServerHarness | undefined) =>
        candidate?.workspaceSnapshots?.find((s) => s.cwd === input.cwd);
      const scanCwd = input.scanCwd ?? input.cwd;
      const fallbackCwd = scanCwd === input.cwd ? undefined : scanCwd;
      // What clients saw before the awaited scan, which may already have published the change.
      const heldBeforeWait = input.rescan
        ? workspaceSnapshotOf(
            (yield* Ref.get(harnessesRef)).find(
              (candidate) => candidate.instanceId === input.instanceId,
            ),
          )
        : undefined;
      // A rescan waits for a running scan, which may have read files before the hook linked them.
      // Claims are read before snapshots: a scan publishes before it releases its claim.
      const runningScan = input.rescan
        ? (yield* Ref.get(workspaceRefreshesRef)).get(input.rescan)?.get(input.cwd)
        : undefined;
      if (runningScan) yield* Deferred.await(runningScan);
      if (input.fresh) {
        yield* updateHarnesses((harnesses) =>
          harnesses.map((candidate) =>
            candidate.instanceId === input.instanceId
              ? candidate
              : dropHarnessWorkspaceSnapshot(candidate, input.cwd),
          ),
        );
      }
      const harnesses = yield* Ref.get(harnessesRef);
      const harness = harnesses.find((candidate) => candidate.instanceId === input.instanceId);
      const scannedFrom = workspaceSnapshotOf(harness);
      const now = yield* DateTime.now;
      if (
        !harness ||
        !harness.enabled ||
        (!input.fresh &&
          !input.rescan &&
          scannedFrom &&
          // A folder that is back is scanned at once; its fallback's TTL does not hold it off.
          (scannedFrom.fallbackCwd === undefined || scannedFrom.fallbackCwd === fallbackCwd) &&
          !isHarnessWorkspaceSnapshotPending(scannedFrom) &&
          isHarnessWorkspaceSnapshotCurrent(scannedFrom, DateTime.toEpochMillis(now)))
      ) {
        return harnesses;
      }
      // Use scan start for TTL, not checkedAt inherited from the machine health check.
      const scannedAt = DateTime.formatIso(now);
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      const snapshotForCwd = instance?.snapshotForCwd;
      if (!instance || !snapshotForCwd) return harnesses;
      if (input.modelsOnly && !instance.listsWorkspaceModels) return harnesses;
      // A report never enrolls a cwd nobody requested, nor outlives the instance that made it.
      if (input.rescan && (input.rescan !== instance || (!runningScan && !scannedFrom))) {
        return harnesses;
      }
      const token = yield* Deferred.make<void>();
      // A machine refresh can change this cwd's snapshot, so the scan publishes against the result.
      const refreshMachineSnapshot = input.fresh
        ? (instance.invalidateCaches ?? Effect.void).pipe(
            Effect.andThen(refreshInstance(input.instanceId)),
            Effect.andThen(Ref.get(harnessesRef)),
            Effect.map((current) =>
              workspaceSnapshotOf(
                current.find((candidate) => candidate.instanceId === input.instanceId),
              ),
            ),
          )
        : Effect.succeed(scannedFrom);
      const runScan = refreshMachineSnapshot.pipe(
        Effect.zipWith(snapshotForCwd(scanCwd), (scanBase, scopedSnapshot) => ({
          scanBase,
          scopedSnapshot,
        })),
        // Scans fail on error; returned inventory remains valid even when provider health reports an error.
        Effect.flatMap(({ scanBase, scopedSnapshot }) =>
          instanceRegistry.getInstance(input.instanceId).pipe(
            Effect.flatMap((currentInstance) => {
              if (currentInstance !== instance) return Ref.get(harnessesRef);
              return updateHarnesses((currentHarnesses) => {
                // Read ownership inside the update so a newer claim cannot race publication.
                if (Ref.getUnsafe(workspaceRefreshesRef).get(instance)?.get(input.cwd) !== token) {
                  return currentHarnesses;
                }
                return currentHarnesses.map((candidate) => {
                  if (
                    candidate.instanceId !== input.instanceId ||
                    !Equal.equals(workspaceSnapshotOf(candidate), scanBase)
                  ) {
                    return candidate;
                  }
                  const scanned = upsertHarnessWorkspaceSnapshot(
                    candidate,
                    input.cwd,
                    {
                      ...scopedSnapshot,
                      checkedAt: scannedAt,
                      // Without driver command discovery, retain previous commands after failed health checks and retry.
                      slashCommandsPending:
                        scopedSnapshot.slashCommandsPending ?? scopedSnapshot.status === "error",
                    },
                    fallbackCwd,
                  );
                  // Clients keep fetched snapshots, so a changed rescan must tell them to fetch again.
                  const rescanned = workspaceSnapshotOf(scanned);
                  const held = heldBeforeWait ?? scanBase;
                  return input.rescan &&
                    !(
                      Equal.equals(rescanned?.skills, held?.skills) &&
                      Equal.equals(rescanned?.models, held?.models) &&
                      Equal.equals(rescanned?.slashCommands, held?.slashCommands)
                    )
                    ? { ...scanned, workspaceRescannedAt: scannedAt }
                    : scanned;
                });
              });
            }),
          ),
        ),
        Effect.ensuring(
          Ref.update(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            if (current?.get(input.cwd) !== token) return refreshes;
            const next = new Map(refreshes);
            const nextCwds = new Map(current);
            nextCwds.delete(input.cwd);
            if (nextCwds.size) next.set(instance, nextCwds);
            else next.delete(instance);
            return next;
          }).pipe(Effect.andThen(Deferred.succeed(token, undefined))),
        ),
      );
      // The claim and the fork happen together, so the token is always completed. The scan is
      // detached so a disconnecting owner cannot cancel the result its waiters depend on.
      const claim = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const inFlight = yield* Ref.modify(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            const running = current?.get(input.cwd);
            if (!input.fresh && running) return [running, refreshes] as const;
            const next = new Map(refreshes);
            next.set(instance, new Map(current).set(input.cwd, token));
            return [undefined, next] as const;
          });
          if (inFlight) return { inFlight } as const;
          return {
            // Starting now attaches the scan's `ensuring` before anything can close the scope.
            scan: yield* Effect.forkIn(runScan, serviceScope, { startImmediately: true }),
          } as const;
        }),
      );
      // Wait for the running scan: on-demand clients get its result only in this reply.
      if ("inFlight" in claim) {
        const joined = yield* Deferred.await(claim.inFlight).pipe(
          Effect.andThen(Ref.get(harnessesRef)),
        );
        const joinedFrom = workspaceSnapshotOf(
          joined.find((candidate) => candidate.instanceId === input.instanceId),
        )?.fallbackCwd;
        // The joined scan read another directory in this cwd's place; this request scans its own.
        return joinedFrom !== undefined && joinedFrom !== fallbackCwd
          ? yield* scanWorkspaceSnapshot(input)
          : joined;
      }
      return yield* Fiber.join(claim.scan);
    });
    yield* Stream.runForEach(Stream.fromQueue(workspaceRescans), ({ instance, cwd }) =>
      refreshWorkspaceSnapshot({ instanceId: instance.instanceId, cwd, rescan: instance }).pipe(
        Effect.ignoreCause({ log: true }),
      ),
    ).pipe(Effect.forkScoped);
    const rescanWorkspace = Effect.fn("HarnessRegistry.rescanWorkspace")(function* (cwd: string) {
      const instances = yield* instanceRegistry.listInstances;
      yield* Queue.offerAll(
        workspaceRescans,
        instances.map((instance) => ({ instance, cwd })),
      );
    });

    const preloadAdapter = Effect.fn("HarnessRegistry.preloadAdapter")(function* (
      instanceId: HarnessInstanceId,
    ) {
      const instance = yield* instanceRegistry.getInstance(instanceId);
      if (instance?.enabled && instance.orchestrationAdapter.preload) {
        yield* instance.orchestrationAdapter.preload;
      }
      return instance;
    });

    const runtimeModeLimits = Effect.fn("HarnessRegistry.runtimeModeLimits")(function* (input: {
      readonly instanceId: HarnessInstanceId;
      readonly scanCwd: string;
    }) {
      // Draft threads have no subscription yet. The composer asks for limits on harness selection.
      const instance = yield* preloadAdapter(input.instanceId);
      return instance?.runtimeModeLimitsForCwd === undefined
        ? []
        : yield* instance.runtimeModeLimitsForCwd(input.scanCwd);
    });

    const invalidateModelCaches = Effect.fn("HarnessRegistry.invalidateModelCaches")(function* (
      input: Parameters<HarnessRegistry["Service"]["invalidateModelCaches"]>[0],
    ) {
      yield* manifestService.forceRefresh;
      const instances = yield* instanceRegistry.listInstances;
      const resolved = yield* Effect.forEach(
        instances.filter(
          (instance) => input.instanceId === undefined || input.instanceId === instance.instanceId,
        ),
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            // Instance and full refreshes resolve installer metadata fresh
            // themselves; a cached workspace refresh needs it resolved here.
            const maintenance = yield* instance.snapshot.resolveMaintenance({
              fresh:
                input.instanceId !== undefined && input.cwd !== undefined && input.fresh !== true,
            });
            return { instance, maintenance };
          }),
        { concurrency: "unbounded" },
      );
      if (yield* updateChecksEnabled) {
        // The version cache shares a key's run in flight, so instances on one installation (and
        // a second check started meanwhile) wait for a single refresh before reading versions.
        yield* Effect.forEach(
          new Map(
            resolved.flatMap(({ instance, maintenance }) =>
              instance.enabled && maintenance.refreshLatestVersionSource
                ? [
                    [
                      maintenance.refreshLatestVersionSource.key,
                      maintenance.refreshLatestVersionSource,
                    ] as const,
                  ]
                : [],
            ),
          ),
          ([key, { lockKey, run }]) =>
            latestVersions.cached(
              key,
              runUnlessUpdating(lockKey, run).pipe(
                // A skipped refresh must not count as done, or the next check would skip it too.
                Effect.flatMap((ran) => (ran ? Effect.void : latestVersions.invalidate(key))),
                Effect.as(null),
              ),
            ),
          // One at a time: two Homebrews share a lock, and the second would skip its refresh.
          { discard: true },
        );
      }
      yield* Effect.forEach(
        resolved.flatMap(({ maintenance }) => latestHarnessVersionCacheKeys(maintenance)),
        latestVersions.invalidate,
        { discard: true },
      );
      yield* Ref.update(cacheGenerationRef, (generation) => generation + 1);
    });

    const refreshModelCatalog = Effect.fn("HarnessRegistry.refreshModelCatalog")(function* () {
      const { updatedAt } = yield* manifestService.refreshOnDemand;
      // The first pass can be one that started before the fetch, so allow one more.
      for (let pass = 0; pass < 2; pass++) {
        if ((yield* Ref.get(probedManifestUpdatedAt)) === updatedAt) return;
        // A new model usually ships with the CLI release that supports it.
        yield* latestVersions.invalidateAll;
        yield* Ref.update(cacheGenerationRef, (generation) => generation + 1);
        yield* refreshAll();
      }
    });

    const refreshOneUsage = Effect.fn("refreshOneUsage")(function* (
      instance: HarnessInstance,
      fresh: boolean,
    ) {
      if (!instance.enabled || !instance.snapshot.refreshUsage) return;
      const harnessSource = buildSnapshotSource(instance);
      const result = yield* instance.snapshot
        .refreshUsage({ fresh })
        .pipe(Effect.andThen(readInstanceSnapshot(instance)), Effect.exit);
      if (!(yield* isCurrentInstance(instance))) return;
      if (Exit.isFailure(result)) {
        if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt;
        yield* Effect.logWarning("provider usage limits refresh failed", result.cause).pipe(
          Effect.annotateLogs({
            instanceId: instance.instanceId,
            failure: Cause.hasDies(result.cause) ? "defect" : "error",
          }),
        );
        return;
      }
      const { harness, source } = result.value;
      yield* correlateSnapshotWithSource(harnessSource, harness).pipe(
        Effect.flatMap((next) => syncHarness(next, source)),
      );
    });

    const refreshUsageLimitsInFlightRef = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(
      Option.none(),
    );

    const runAllUsageLimits = syncLiveSourcesAndContinue.pipe(
      Effect.andThen(Ref.get(liveSubsRef)),
      Effect.flatMap((instances) =>
        Effect.forEach(instances.values(), (instance) => refreshOneUsage(instance, false), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );

    // Claim and fork together: an interrupt between them would leave a completion nobody settles.
    const claimUsageLimitsRefresh = Effect.uninterruptibleMask((restore) =>
      Ref.modify(
        refreshUsageLimitsInFlightRef,
        (
          inFlight,
        ): readonly [
          { readonly owner: boolean; readonly completion: Deferred.Deferred<void> },
          Option.Option<Deferred.Deferred<void>>,
        ] => {
          if (Option.isSome(inFlight)) {
            return [{ owner: false, completion: inFlight.value }, inFlight];
          }
          const completion = Deferred.makeUnsafe<void>();
          return [{ owner: true, completion }, Option.some(completion)];
        },
      ).pipe(
        Effect.tap((claimed) =>
          claimed.owner
            ? restore(runAllUsageLimits).pipe(
                Effect.onExit((exit) =>
                  Ref.set(refreshUsageLimitsInFlightRef, Option.none()).pipe(
                    Effect.andThen(Deferred.done(claimed.completion, exit)),
                  ),
                ),
                Effect.forkDetach,
              )
            : Effect.void,
        ),
      ),
    );

    const refreshAllUsageLimits = Effect.fn("refreshAllUsageLimits")(function* () {
      const claimed = yield* claimUsageLimitsRefresh;
      yield* Deferred.await(claimed.completion);
    });

    const refreshUsageLimits = Effect.fn("HarnessRegistry.refreshUsageLimits")(function* (
      instanceId?: HarnessInstanceId,
      options?: { readonly fresh?: boolean },
    ) {
      const fresh = options?.fresh === true;
      // A user's refresh does not join an automatic one, which may skip a recent read.
      if (instanceId === undefined && !fresh) {
        yield* refreshAllUsageLimits();
        return;
      }
      yield* syncLiveSourcesAndContinue;
      const live = yield* Ref.get(liveSubsRef);
      if (instanceId === undefined) {
        yield* Effect.forEach(live.values(), (instance) => refreshOneUsage(instance, true), {
          concurrency: "unbounded",
          discard: true,
        });
        return;
      }
      const instance = live.get(instanceId);
      if (instance) yield* refreshOneUsage(instance, fresh);
    });

    return {
      getHarnesses: Ref.get(harnessesRef),
      refresh: (harness?: HarnessDriverKind) =>
        refresh(harness).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshInstance: (instanceId: HarnessInstanceId) =>
        refreshInstance(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      reloadSecretsAndRefresh: (instanceId?: HarnessInstanceId) =>
        reloadSecretsAndRefresh(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      rebuildMissingAndRefresh: rebuildMissingAndRefresh().pipe(
        Effect.catchCause(recoverRefreshFailure),
      ),
      applySecretAndRefresh: (reference: SecretReference, value: string) =>
        applySecretAndRefresh(reference, value).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshWorkspaceSnapshot: (input) =>
        refreshWorkspaceSnapshot(input).pipe(Effect.catchCause(recoverRefreshFailure)),
      rescanWorkspace,
      prepareUpdate,
      refreshAfterUpdate,
      preloadAdapter: (instanceId) => preloadAdapter(instanceId).pipe(Effect.asVoid),
      runtimeModeLimits,
      invalidateModelCaches,
      refreshModelCatalog: refreshModelCatalog().pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.asVoid,
      ),
      refreshUsageLimits: (instanceId, options) =>
        refreshUsageLimits(instanceId, options).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.asVoid,
        ),
      getHarnessMaintenanceCapabilitiesForInstance,
      setHarnessMaintenanceActionState,
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
    } satisfies HarnessRegistry["Service"];
  }),
);

export const layerEmpty: Layer.Layer<HarnessRegistry> = Layer.succeed(
  HarnessRegistry,
  HarnessRegistry.of({
    getHarnesses: Effect.succeed([]),
    preloadAdapter: Effect.fn("HarnessRegistry.preloadAdapter")(() => Effect.void),
    refresh: Effect.fn("HarnessRegistry.refresh")(() => Effect.succeed([])),
    refreshInstance: Effect.fn("HarnessRegistry.refreshInstance")(() => Effect.succeed([])),
    reloadSecretsAndRefresh: Effect.fn("HarnessRegistry.reloadSecretsAndRefresh")(() =>
      Effect.succeed([]),
    ),
    rebuildMissingAndRefresh: Effect.succeed([]),
    applySecretAndRefresh: Effect.fn("HarnessRegistry.applySecretAndRefresh")(() =>
      Effect.succeed([]),
    ),
    prepareUpdate: Effect.fn("HarnessRegistry.prepareUpdate")(() => Effect.void),
    refreshAfterUpdate: Effect.fn("HarnessRegistry.refreshAfterUpdate")(() => Effect.succeed([])),
    refreshWorkspaceSnapshot: Effect.fn("HarnessRegistry.refreshWorkspaceSnapshot")(() =>
      Effect.succeed([]),
    ),
    rescanWorkspace: Effect.fn("HarnessRegistry.rescanWorkspace")(() => Effect.void),
    runtimeModeLimits: Effect.fn("HarnessRegistry.runtimeModeLimits")(() => Effect.succeed([])),
    invalidateModelCaches: Effect.fn("HarnessRegistry.invalidateModelCaches")(() => Effect.void),
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: Effect.fn("HarnessRegistry.refreshUsageLimits")(() => Effect.void),
    getHarnessMaintenanceCapabilitiesForInstance: Effect.fn(
      "HarnessRegistry.getHarnessMaintenanceCapabilitiesForInstance",
    )(() => Effect.die("HarnessRegistry.layerEmpty: maintenance capabilities unavailable")),
    setHarnessMaintenanceActionState: Effect.fn("HarnessRegistry.setHarnessMaintenanceActionState")(
      () => Effect.succeed([]),
    ),
    streamChanges: Stream.empty,
  }),
);
