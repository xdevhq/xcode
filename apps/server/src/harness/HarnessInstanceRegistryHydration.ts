import {
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  HarnessInstanceId,
  harnessInstanceConfigEnabledFlag,
  resolveHarnessInstanceEnabled,
  type HarnessInstanceConfig,
  type HarnessInstanceConfigMap,
  ServerSettings,
} from "@xcode/contracts";
import * as NodeUtil from "node:util";

import * as HostProcess from "@xcode/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ManagedHarnesses from "../policy/managedHarnesses.ts";
import * as Settings from "../serverSettings.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import { BUILT_IN_DRIVERS, type BuiltInDriversEnv } from "./builtInDrivers.ts";
import * as HarnessInstanceRegistry from "./HarnessInstanceRegistry.ts";
import * as HarnessInstanceRegistryMutator from "./HarnessInstanceRegistryMutator.ts";
import * as HarnessOrchestrationAdapterInfrastructure from "./HarnessOrchestrationAdapterInfrastructure.ts";
import * as AcpRegistrySupport from "@xcode/harness-acp-registry/server/AcpRegistrySupport";
import * as HarnessHostLive from "./HarnessHostLive.ts";
import type * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import type * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import type * as PortScanner from "../preview/PortScanner.ts";

type HarnessInstanceRegistryHydrationEnv =
  | Exclude<
      BuiltInDriversEnv,
      | HarnessOrchestrationAdapterInfrastructure.HarnessOrchestrationAdapterInfrastructure
      | AcpRegistrySupport.AcpRegistryCatalog
      | HarnessHost.HarnessHost
    >
  | Settings.ServerSettingsService
  | BackgroundPolicy.BackgroundPolicy
  | ServerConfig.ServerConfig
  | Path.Path
  | FileSystem.FileSystem
  // Secret provider reads.
  | SecureRandom.SecureRandom
  // The Claude runner counts its CLIs as running agents for port discovery.
  | PortScanner.PortDiscovery
  // Adapter ids read which subagent threads predate short ids.
  | SqlClient.SqlClient;

export const deriveHarnessInstanceConfigMap = (
  settings: ServerSettings,
): HarnessInstanceConfigMap => {
  const merged: Record<string, HarnessInstanceConfig> = { ...settings.harnessInstances };

  for (const driver of BUILT_IN_DRIVERS) {
    if (driver.metadata.hasDefaultInstance === false) continue;
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (instanceId in merged) continue;
    merged[instanceId] = { driver: driver.driverKind };
  }

  // Probe project-enabled instances even if disabled machine-wide; project threads can still route to them.
  for (const overrides of Object.values(settings.projectSettingsOverrides)) {
    for (const [rawInstanceId, projectOverride] of Object.entries(
      overrides?.harnessInstances ?? {},
    )) {
      if (projectOverride.enabled !== true) continue;
      const instanceId = rawInstanceId as HarnessInstanceId;
      const existing = merged[instanceId];
      if (existing === undefined || resolveHarnessInstanceEnabled(existing)) continue;
      merged[instanceId] = {
        ...existing,
        enabled: true,
        ...(harnessInstanceConfigEnabledFlag(existing.config) === false
          ? { config: { ...(existing.config as Record<string, unknown>), enabled: true } }
          : {}),
      };
    }
  }

  return merged as HarnessInstanceConfigMap;
};

const DEV_REPLAY_INSTANCE_ID = HarnessInstanceId.make("devReplay");

/**
 * Dev servers run from source keep a free ACP agent that replays recorded turns, so UI checks
 * need no paid model. Bundled servers, such as desktop dev, have no agent script and skip it.
 */
const seedDevReplayInstance = Effect.fn("HarnessInstanceRegistryHydration.seedDevReplayInstance")(
  function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (config.devUrl === undefined) return;
    const path = yield* Path.Path;
    const agentPath = yield* path.fromFileUrl(
      new URL("../../scripts/dev-replay-agent.ts", import.meta.url),
    );
    if (!(yield* (yield* FileSystem.FileSystem).exists(agentPath))) return;
    const commandPath = yield* HostProcess.ExecutablePath;
    const serverSettings = yield* Settings.ServerSettingsService;
    const existing = (yield* serverSettings.getSettings).harnessInstances[DEV_REPLAY_INSTANCE_ID];
    const existingConfig = existing?.config as Record<string, unknown> | undefined;
    // Rewritten only when stale: the node and checkout paths can move.
    if (
      existingConfig?.commandPath === commandPath &&
      (existingConfig.commandArgs as ReadonlyArray<unknown> | undefined)?.[0] === agentPath
    ) {
      return;
    }
    // Keeps user edits, such as turning the provider off.
    const instance: HarnessInstanceConfig = {
      displayName: "Replay (dev)",
      ...existing,
      driver: HarnessDriverKind.make("acpRegistry"),
      config: { ...existingConfig, source: "local", commandPath, commandArgs: [agentPath] },
    };
    yield* serverSettings.updateHarnessInstance({
      operation: "upsert",
      instanceId: DEV_REPLAY_INSTANCE_ID,
      instance,
    });
  },
);

// A label is display-only, so only kind and config can change what a vault returns.
const vaultConfigs = (settings: ServerSettings) =>
  Object.entries(settings.secretProviders).map(([id, { kind, config }]) => [id, kind, config]);

// A host built earlier (for the ACP registry) lacks PortDiscovery; build this one fresh.
const harnessHostLayer = Layer.fresh(HarnessHostLive.layer);

export const layerSettingsWatcher = (
  settingsChanges: Stream.Stream<ServerSettings>,
  // The settings the registry was built from: a change queued during startup differs from these.
  initialSettings: ServerSettings | undefined,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const mutator = yield* HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator;
      const serverSettings = yield* Settings.ServerSettingsService;
      let secretProviders = initialSettings && vaultConfigs(initialSettings);
      yield* settingsChanges.pipe(
        Stream.runForEach(() =>
          // The subscription predates the seed read, so a queued change can be
          // older than the seed. A failed current read must leave the registry intact.
          serverSettings.getSettings.pipe(
            Effect.flatMap((current) =>
              Effect.gen(function* () {
                yield* mutator.reconcile(deriveHarnessInstanceConfigMap(current));
                // Reconcile leaves instances parked on an unreadable secret alone,
                // and a corrected secret provider is what can make them readable.
                const next = vaultConfigs(current);
                if (!NodeUtil.isDeepStrictEqual(secretProviders, next)) {
                  secretProviders = next;
                  yield* mutator.reloadSecrets();
                }
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("HarnessInstanceRegistry reconcile failed", cause),
            ),
          ),
        ),
        Effect.forkScoped,
      );
    }),
  );

export const layer: Layer.Layer<
  | HarnessInstanceRegistry.HarnessInstanceRegistry
  | HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator,
  never,
  HarnessInstanceRegistryHydrationEnv
> = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    yield* seedDevReplayInstance().pipe(
      Effect.catchCause((cause) => Effect.logWarning("Dev replay agent unavailable", cause)),
    );
    // Subscribe before the seed read so saves during registry construction are queued.
    const settingsChanges = yield* serverSettings.subscribeChanges;
    const initialSettings: ServerSettings | undefined = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const initialConfigMap =
      initialSettings === undefined
        ? ({} as HarnessInstanceConfigMap)
        : deriveHarnessInstanceConfigMap(initialSettings);

    // Drivers launch from the host environment, minus launch overrides a policy ignores.
    const hostEnvironment = ManagedHarnesses.harnessHostEnvironment(
      serverSettings.managedPolicy,
      yield* HostProcess.Environment,
    );
    // Instances of drivers the policy leaves out stay listed, as unavailable, so their threads
    // explain why instead of losing their provider.
    const layerMutable = HarnessInstanceRegistry.layer({
      drivers: BUILT_IN_DRIVERS,
      configMap: initialConfigMap,
      blockedReason: (driver) =>
        ManagedHarnesses.disallowedDriverReason(serverSettings.managedPolicy, driver),
    }).pipe(
      Layer.provide(HarnessOrchestrationAdapterInfrastructure.layer),
      Layer.provide(AcpRegistrySupport.layerFromHost),
      Layer.provide(harnessHostLayer),
      Layer.provide(Layer.succeed(HostProcess.Environment, hostEnvironment)),
      Layer.provide(SecretResolver.layer),
    );

    return layerSettingsWatcher(settingsChanges, initialSettings).pipe(
      Layer.provideMerge(layerMutable),
    );
  }),
) as Layer.Layer<
  | HarnessInstanceRegistry.HarnessInstanceRegistry
  | HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator,
  never,
  HarnessInstanceRegistryHydrationEnv
>;
