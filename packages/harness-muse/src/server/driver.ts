import { HarnessDriverKind, type ServerHarness } from "@xcode/contracts";
import { MuseSettings } from "../settings.ts";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import {
  makeLazyHarnessAdapter,
  makeLazyHarnessTextGeneration,
} from "@xcode/harness-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@xcode/harness-core/server/selectionTransition";
import { expandHomePath } from "@xcode/harness-core/server/pathExpansion";
import { HarnessDriverError } from "@xcode/harness-core/server/errors";
import { makeMuseEnvironment, MuseHarnessCapabilities } from "./capabilities.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import { checkMuseHarnessStatus, makePendingMuseHarness } from "./status.ts";
import * as HarnessEventLoggers from "@xcode/harness-core/server/HarnessEventLoggers";
import { makeManagedServerHarness } from "@xcode/harness-core/server/managedHarness";
import type { HarnessUsageLimitsReport } from "@xcode/harness-core/server/snapshot";
import { makeUsageLimits } from "@xcode/harness-core/server/usageLimits";
import { enrichMuseSnapshot, latestMuseVersion, museMaintenance } from "./maintenance.ts";
import { museUsageReader } from "./usage.ts";
import type * as MuseUsageHome from "./MuseUsageHome.ts";
import {
  defaultHarnessContinuationIdentity,
  type HarnessDriver,
  type HarnessInstance,
} from "@xcode/harness-core/server/driver";
import { mergeHarnessInstanceEnvironment } from "@xcode/harness-core/server/instanceEnvironment";
import {
  makeCachedHarnessMaintenanceResolution,
  resolveHarnessMaintenanceCapabilitiesEffect,
} from "@xcode/harness-core/server/maintenanceResolver";
import {
  haveHarnessSnapshotSettingsChanged,
  makeHarnessSnapshotSettingsSource,
  type HarnessSnapshotSettings,
} from "@xcode/harness-core/server/snapshotSettings";
import { withInstanceIdentity } from "@xcode/harness-core/server/instanceIdentity";

const DRIVER_KIND = HarnessDriverKind.make("muse");
const decodeMuseSettings = Schema.decodeSync(MuseSettings);

export type MuseDriverEnv =
  | IdAllocator.IdAllocatorV2
  | McpHarnessSessions.McpHarnessSessions
  | HarnessHost.HarnessHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | HarnessLatestVersions.HarnessLatestVersions
  | Path.Path
  | HarnessEventLoggers.HarnessEventLoggers;

export const MuseDriver: HarnessDriver<
  MuseSettings,
  MuseDriverEnv,
  Path.Path | MuseUsageHome.MuseUsageHome
> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Muse Code", supportsMultipleInstances: true },
  usage: museUsageReader,
  configSchema: MuseSettings,
  defaultConfig: () => decodeMuseSettings({}),
  create: Effect.fn("MuseDriver.create")(function* ({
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
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* HarnessLatestVersions.HarnessLatestVersions;
    const host = yield* HarnessHost.HarnessHost;
    const eventLoggers = yield* HarnessEventLoggers.HarnessEventLoggers;
    const { cwd } = host.paths;
    const continuationRequests = yield* HarnessContinuationRequests.HarnessContinuationRequests;
    const hostEnvironment = yield* HostProcess.Environment;
    // Drop an inherited META_API_KEY so Muse uses its login; an instance value still wins.
    const processEnvironment = yield* mergeHarnessInstanceEnvironment(
      environment,
      makeMuseEnvironment(hostEnvironment),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies MuseSettings;
    const continuationIdentity = defaultHarnessContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // Only a running CLI reports usage; status probes cannot fetch it.
    const latestUsage = yield* Ref.make<HarnessUsageLimitsReport | undefined>(undefined);
    const usagePermit = yield* Semaphore.make(1);
    const withLatestUsage = (harness: ServerHarness) =>
      Ref.get(latestUsage).pipe(
        Effect.map((report): ServerHarness =>
          report
            ? {
                ...harness,
                ...(report.authLabel ? { auth: { ...harness.auth, label: report.authLabel } } : {}),
                usageLimits: makeUsageLimits({
                  checkedAt: report.checkedAt,
                  windows: report.windows,
                }),
              }
            : harness,
        ),
      );
    const snapshotSettings = yield* makeHarnessSnapshotSettingsSource(effectiveConfig);
    const resolveInstallation = yield* makeCachedHarnessMaintenanceResolution(
      resolveHarnessMaintenanceCapabilitiesEffect(museMaintenance, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnvironment,
        npmCacheDir: path.join(host.paths.harnessStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const resolveMaintenance = Effect.fn("MuseDriver.resolveMaintenance")(function* (options?: {
      readonly fresh?: boolean;
    }) {
      const capabilities = yield* resolveInstallation(options);
      // The maintenance runner requests fresh capabilities around an explicit update
      // and needs the native target version to verify that the command actually upgraded.
      const latestVersion =
        options?.fresh && !capabilities.lookupLatestVersion
          ? yield* latestMuseVersion(processEnvironment, { fresh: true }).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
            )
          : undefined;
      return latestVersion !== undefined ? { ...capabilities, latestVersion } : capabilities;
    });
    const snapshot = yield* makeManagedServerHarness<HarnessSnapshotSettings<MuseSettings>>({
      // Status refresh respects update checks; explicit updates use the resolver below.
      resolveMaintenance: (options) =>
        host.settings.get.pipe(
          Effect.orDie,
          Effect.flatMap((settings) =>
            settings.enableHarnessUpdateChecks
              ? resolveMaintenance(options)
              : resolveInstallation(options),
          ),
        ),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveHarnessSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingMuseHarness(settings.harness).pipe(Effect.map(stampIdentity)),
      checkHarness: checkMuseHarnessStatus(effectiveConfig, processEnvironment, cwd).pipe(
        Effect.map(stampIdentity),
        Effect.flatMap(withLatestUsage),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichMuseSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableHarnessUpdateChecks: settings.enableHarnessUpdateChecks,
              environment: processEnvironment,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
          Effect.flatMap(publishSnapshot),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Muse Code snapshot.",
            cause,
          }),
      ),
    );
    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeLazyHarnessAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(MuseHarnessCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeMuseAdapter }) =>
        makeMuseAdapter({
          instanceId,
          settings: effectiveConfig,
          environment: processEnvironment,
          modelCatalog,
          ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
          continuationRequests,
          onUsageLimits: (report) =>
            usagePermit.withPermits(1)(
              Effect.gen(function* () {
                const previous = yield* Ref.get(latestUsage);
                if (previous && Date.parse(report.checkedAt) < Date.parse(previous.checkedAt))
                  return;
                yield* Ref.set(latestUsage, report);
                yield* snapshot.applyUsageLimits({ ...report, complete: true });
              }),
            ),
        }),
    });
    const textGeneration = yield* makeLazyHarnessTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makeMuseTextGeneration }) =>
          makeMuseTextGeneration(effectiveConfig, {
            environment: processEnvironment,
            modelCatalog,
          }),
        ),
      ),
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: { ...snapshot, resolveMaintenance, refreshUsage: () => Effect.void },
      orchestrationAdapter,
      textGeneration,
    } satisfies HarnessInstance;
  }),
};
