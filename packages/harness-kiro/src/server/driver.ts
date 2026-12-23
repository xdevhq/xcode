import { HarnessDriverKind, TextGenerationError } from "@xcode/contracts";
import { KiroSettings } from "../settings.ts";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import {
  defaultHarnessContinuationIdentity,
  type HarnessDriver,
  type HarnessInstance,
} from "@xcode/harness-core/server/driver";
import { HarnessDriverError } from "@xcode/harness-core/server/errors";
import { mergeHarnessInstanceEnvironment } from "@xcode/harness-core/server/instanceEnvironment";
import { expandHomePath } from "@xcode/harness-core/server/pathExpansion";
import { withInstanceIdentity } from "@xcode/harness-core/server/instanceIdentity";
import { makeManualOnlyHarnessMaintenanceCapabilities } from "@xcode/harness-core/server/maintenanceResolver";
import { makeManagedServerHarness } from "@xcode/harness-core/server/managedHarness";
import {
  haveHarnessSnapshotSettingsChanged,
  makeHarnessSnapshotSettingsSource,
  type HarnessSnapshotSettings,
} from "@xcode/harness-core/server/snapshotSettings";
import type { HarnessTextGeneration } from "@xcode/harness-core/server/textGeneration";
import { makeLazyHarnessAdapter } from "@xcode/harness-core/server/lazyAdapter";
import { acpSelectionTransition } from "@xcode/harness-core/server/selectionTransition";
import type { KiroAdapterDriverEnv } from "./adapter.ts";
import { KiroHarnessCapabilities } from "./constants.ts";
import {
  buildInitialKiroHarnessSnapshot,
  checkKiroHarnessStatus,
  kiroDefaultModelId,
} from "./status.ts";

const DRIVER_KIND = HarnessDriverKind.make("kiro");
const decodeKiroSettings = Schema.decodeSync(KiroSettings);
// Kiro updates itself in the background (`kiro-cli update` reports only), so
// X Code offers no one-click update.
const MAINTENANCE = makeManualOnlyHarnessMaintenanceCapabilities({
  harness: DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: HarnessTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Kiro does not provide application text generation.",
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

export type KiroDriverEnv =
  | KiroAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | HarnessHost.HarnessHost;

export const KiroDriver: HarnessDriver<KiroSettings, KiroDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Kiro",
    supportsMultipleInstances: true,
  },
  configSchema: KiroSettings,
  defaultConfig: (): KiroSettings => decodeKiroSettings({}),
  create: Effect.fn("KiroDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const processEnv = yield* mergeHarnessInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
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
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies KiroSettings;
    const snapshotSettings = yield* makeHarnessSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerHarness<HarnessSnapshotSettings<KiroSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveHarnessSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialKiroHarnessSnapshot(settings.harness).pipe(Effect.map(stampIdentity)),
      checkHarness: checkKiroHarnessStatus(effectiveConfig, processEnv).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build Kiro snapshot.",
            cause,
          }),
      ),
    );

    // "Kiro default" selects the default the snapshot read from Kiro's model list.
    const orchestrationAdapter = yield* makeLazyHarnessAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(KiroHarnessCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeKiroAdapterDriver }) =>
        makeKiroAdapterDriver(
          snapshot.getSnapshot.pipe(Effect.map((current) => kiroDefaultModelId(current.models))),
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
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies HarnessInstance;
  }),
};
