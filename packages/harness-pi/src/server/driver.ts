// User-wide ~/.pi/agent state makes continuation identity use default instance grouping.
import { HarnessDriverKind, type ServerHarness } from "@xcode/contracts";
import { PiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import {
  makeLazyHarnessAdapter,
  makeLazyHarnessTextGeneration,
} from "@xcode/harness-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@xcode/harness-core/server/selectionTransition";
import { piUsageReader, type PiUsageReaderEnv } from "./usage.ts";
import { PiMaintenanceResolver } from "./maintenance.ts";
import type { PiAdapterDriverEnv } from "./adapter.ts";
import { PiHarnessCapabilities } from "./capabilities.ts";
import { HarnessDriverError } from "@xcode/harness-core/server/errors";
import {
  buildInitialPiHarnessSnapshot,
  checkPiHarnessStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { makeManagedServerHarness } from "@xcode/harness-core/server/managedHarness";
import {
  defaultHarnessContinuationIdentity,
  type HarnessDriver,
  type HarnessInstance,
} from "@xcode/harness-core/server/driver";
import type { ServerHarnessDraft } from "@xcode/harness-core/server/snapshotProbe";
import { mergeHarnessInstanceEnvironment } from "@xcode/harness-core/server/instanceEnvironment";
import { expandHomePath } from "@xcode/harness-core/server/pathExpansion";
import * as HostProcess from "@xcode/shared/HostProcess";
import {
  makeCachedHarnessMaintenanceResolution,
  resolveHarnessMaintenanceCapabilitiesEffect,
} from "@xcode/harness-core/server/maintenanceResolver";
import {
  haveHarnessSnapshotSettingsChanged,
  makeHarnessSnapshotSettingsSource,
  type HarnessSnapshotSettings,
} from "@xcode/harness-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const DRIVER_KIND = HarnessDriverKind.make("pi");

export type PiDriverEnv =
  | PiAdapterDriverEnv
  | HarnessHost.HarnessHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | HarnessLatestVersions.HarnessLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: HarnessInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerHarnessDraft): ServerHarness => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const PiDriver: HarnessDriver<PiSettings, PiDriverEnv, PiUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* HarnessLatestVersions.HarnessLatestVersions;
    const host = yield* HarnessHost.HarnessHost;
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.harnessStatusCacheDir, "pi-status-probe");
    const processEnv = yield* mergeHarnessInstanceEnvironment(environment);
    const continuationIdentity = defaultHarnessContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies PiSettings;
    const resolveMaintenance = yield* makeCachedHarnessMaintenanceResolution(
      resolveHarnessMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: pathService.join(host.paths.harnessStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const orchestrationAdapter = yield* makeLazyHarnessAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(PiHarnessCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ PiAdapterDriver }) =>
        PiAdapterDriver.create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });
    const textGeneration = yield* makeLazyHarnessTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makePiTextGeneration }) =>
          makePiTextGeneration(effectiveConfig, processEnv, host.compatibility),
        ),
      ),
    });

    const checkHarness = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          checkPiHarnessStatus(effectiveConfig, processEnv, probeCwd, host.compatibility),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

    const snapshotSettings = yield* makeHarnessSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerHarness<HarnessSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveHarnessSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiHarnessSnapshot(settings.harness).pipe(Effect.map(stampIdentity)),
      checkHarness,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableHarnessUpdateChecks: settings.enableHarnessUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new HarnessDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: "Failed to discover Pi workspace commands.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machineSnapshot, commands]) => ({
                ...machineSnapshot,
                ...commands,
                slashCommandsPending: false,
              })),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies HarnessInstance;
  }),
};
