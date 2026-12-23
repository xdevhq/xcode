import * as HarnessRegistry from "../HarnessRegistry.ts";
import type { ServerHarness } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeManualOnlyHarnessMaintenanceCapabilities } from "@xcode/harness-core/server/maintenanceResolver";

const makeHarnessRegistryMock = (
  harnesses: ReadonlyArray<ServerHarness> = [],
): HarnessRegistry.HarnessRegistry["Service"] => ({
  getHarnesses: Effect.succeed(harnesses),
  refresh: () => Effect.succeed(harnesses),
  refreshInstance: () => Effect.succeed(harnesses),
  reloadSecretsAndRefresh: () => Effect.succeed(harnesses),
  rebuildMissingAndRefresh: Effect.succeed(harnesses),
  applySecretAndRefresh: () => Effect.succeed(harnesses),
  prepareUpdate: () => Effect.void,
  refreshAfterUpdate: () => Effect.succeed(harnesses),
  refreshWorkspaceSnapshot: () => Effect.succeed(harnesses),
  rescanWorkspace: () => Effect.void,
  preloadAdapter: () => Effect.void,
  runtimeModeLimits: () => Effect.succeed([]),
  invalidateModelCaches: () => Effect.void,
  refreshModelCatalog: Effect.void,
  refreshUsageLimits: () => Effect.void,
  getHarnessMaintenanceCapabilitiesForInstance: (_instanceId, harness) =>
    Effect.succeed(makeManualOnlyHarnessMaintenanceCapabilities({ harness, packageName: null })),
  setHarnessMaintenanceActionState: () => Effect.succeed(harnesses),
  streamChanges: Stream.empty,
});

export const layer = (harnesses: ReadonlyArray<ServerHarness> = []) =>
  Layer.succeed(HarnessRegistry.HarnessRegistry, makeHarnessRegistryMock(harnesses));
