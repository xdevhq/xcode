import { TextGenerationError } from "@xcode/contracts";
import { FxSettings } from "../settings.ts";
import * as HostProcess from "@xcode/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import { makeLazyHarnessAdapter } from "@xcode/harness-core/server/lazyAdapter";
import { acpSelectionTransition } from "@xcode/harness-core/server/selectionTransition";
import type { FxAdapterDriverEnv } from "./adapter.ts";
import { HarnessDriverError } from "@xcode/harness-core/server/errors";
import {
  buildInitialFxHarnessSnapshot,
  checkFxHarnessStatus,
  readFxDefaultChoice,
} from "./status.ts";
import { makeManagedServerHarness } from "@xcode/harness-core/server/managedHarness";
import {
  defaultHarnessContinuationIdentity,
  type HarnessDriver,
  type HarnessInstance,
} from "@xcode/harness-core/server/driver";
import { withInstanceIdentity } from "@xcode/harness-core/server/instanceIdentity";
import { mergeHarnessInstanceEnvironment } from "@xcode/harness-core/server/instanceEnvironment";
import { expandHomePath } from "@xcode/harness-core/server/pathExpansion";
import { discoverFxSkills } from "./skills.ts";
import {
  enrichHarnessSnapshotWithVersionAdvisory,
  makeCachedHarnessMaintenanceResolution,
  resolveHarnessMaintenanceCapabilitiesEffect,
} from "@xcode/harness-core/server/maintenanceResolver";
import { fetchLatestFxVersion, makeFxMaintenance } from "./maintenance.ts";
import {
  haveHarnessSnapshotSettingsChanged,
  makeHarnessSnapshotSettingsSource,
  type HarnessSnapshotSettings,
} from "@xcode/harness-core/server/snapshotSettings";
import type { HarnessTextGeneration } from "@xcode/harness-core/server/textGeneration";
import { FX_DRIVER_KIND, FxHarnessCapabilities } from "./constants.ts";

const decodeFxSettings = Schema.decodeSync(FxSettings);

// See `supportsTextGeneration` in status.ts.
const unsupportedTextGeneration: HarnessTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "fx does not provide application text generation.",
      }),
    );
  return {
    extractMemoryFacts: () => unsupported("extractMemoryFacts"),
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    describeImage: () => unsupported("describeImage"),
    webSearch: () => unsupported("webSearch"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type FxDriverEnv =
  | FxAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | HarnessHost.HarnessHost
  | HarnessLatestVersions.HarnessLatestVersions;

export const FxDriver: HarnessDriver<FxSettings, FxDriverEnv> = {
  driverKind: FX_DRIVER_KIND,
  metadata: {
    displayName: "fx",
    supportsMultipleInstances: true,
  },
  configSchema: FxSettings,
  defaultConfig: (): FxSettings => decodeFxSettings({}),
  create: Effect.fn("FxDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* HarnessHost.HarnessHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* HarnessLatestVersions.HarnessLatestVersions;
    const processEnv = yield* mergeHarnessInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultHarnessContinuationIdentity({
      driverKind: FX_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: FX_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies FxSettings;
    const resolveMaintenance = yield* makeCachedHarnessMaintenanceResolution(
      resolveHarnessMaintenanceCapabilitiesEffect(
        makeFxMaintenance(
          fetchLatestFxVersion().pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
        ),
        {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
          npmCacheDir: path.join(host.paths.harnessStatusCacheDir, "npm"),
        },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const snapshotSettings = yield* makeHarnessSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerHarness<HarnessSnapshotSettings<FxSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveHarnessSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialFxHarnessSnapshot(settings.harness).pipe(Effect.map(stampIdentity)),
      checkHarness: checkFxHarnessStatus(effectiveConfig, processEnv).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichHarnessSnapshotWithVersionAdvisory(currentSnapshot, maintenanceCapabilities, {
              enableHarnessUpdateChecks: settings.enableHarnessUpdateChecks,
            }),
          ),
          Effect.flatMap(publishSnapshot),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessDriverError({
            driver: FX_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the fx provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeLazyHarnessAdapter({
      instanceId,
      driver: FX_DRIVER_KIND,
      getCapabilities: () => Effect.succeed(FxHarnessCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeFxAdapterDriver }) =>
        makeFxAdapterDriver((cwd) =>
          readFxDefaultChoice(effectiveConfig, processEnv, cwd).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ).create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });

    return {
      instanceId,
      driverKind: FX_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverFxSkills({ cwd, environment: processEnv }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ),
            ]).pipe(Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills }))),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies HarnessInstance;
  }),
};
