import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@xcode/shared/HostProcess";
import type { HarnessHost } from "@xcode/harness-core/server/HarnessHost";
import type { IdAllocatorV2 } from "@xcode/harness-core/server/IdAllocator";
import type { McpHarnessSessions } from "@xcode/harness-core/server/McpHarnessSessions";
import type { HarnessSecretInputs } from "@xcode/harness-core/server/HarnessSecretInputs";
import { mergeHarnessInstanceEnvironment } from "@xcode/harness-core/server/instanceEnvironment";
import {
  HarnessAdapterDriverCreateError,
  type HarnessAdapterDriver,
} from "@xcode/harness-core/server/adapterDriver";
import { OmpSettings } from "../settings.ts";
import { makeOmpAdapterV2, OMP_DRIVER } from "./adapter.ts";
export type OmpAdapterV2DriverEnv =
  | HarnessHost
  | IdAllocatorV2
  | McpHarnessSessions
  | HarnessSecretInputs
  | ChildProcessSpawner.ChildProcessSpawner;
const decodeSettings = Schema.decodeSync(OmpSettings);
export const OmpAdapterV2Driver: HarnessAdapterDriver<OmpSettings, OmpAdapterV2DriverEnv> = {
  driverKind: OMP_DRIVER,
  configSchema: OmpSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("OmpAdapterV2Driver.create")(
    function* (input) {
      return yield* makeOmpAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeHarnessInstanceEnvironment(
          input.environment,
          yield* HostProcess.Environment,
        ),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new HarnessAdapterDriverCreateError({
              driver: OMP_DRIVER,
              instanceId: input.instanceId,
              detail: "Guarded OMP adapter could not be created",
              cause,
            }),
        ),
      ),
  ),
};

import type { ServerHarness } from "@xcode/contracts";
import type { HarnessDriver } from "@xcode/harness-core/server/driver";
import { defaultHarnessContinuationIdentity } from "@xcode/harness-core/server/driver";
import { HarnessDriverError } from "@xcode/harness-core/server/errors";
import { makeManagedServerHarness } from "@xcode/harness-core/server/managedHarness";
import { HarnessHost as Host } from "@xcode/harness-core/server/HarnessHost";
import { makeOmpTextGeneration } from "./textGeneration.ts";
import { discoverOmpWorkspace, projectOmpDiscovery } from "./status.ts";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { resolveInstalledOmp } from "./launch.ts";
import { ompUsageReader, type OmpUsageReaderEnv } from "./usage.ts";
export const OmpDriver: HarnessDriver<OmpSettings, OmpAdapterV2DriverEnv, OmpUsageReaderEnv> = {
  usage: ompUsageReader,
  driverKind: OMP_DRIVER,
  metadata: { displayName: "OMP", supportsMultipleInstances: true },
  configSchema: OmpSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("OmpDriver.create")(
    function* (input) {
      const host = yield* Host;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const config = { ...input.config, enabled: input.enabled };
      const environment = yield* mergeHarnessInstanceEnvironment(
        input.environment,
        yield* HostProcess.Environment,
      );
      const identity = defaultHarnessContinuationIdentity({
        driverKind: OMP_DRIVER,
        instanceId: input.instanceId,
      });
      const base = Effect.fn("OmpDriver.base")(function* () {
        return {
          instanceId: input.instanceId,
          driver: OMP_DRIVER,
          ...(input.displayName ? { displayName: input.displayName } : {}),
          ...(input.accentColor ? { accentColor: input.accentColor } : {}),
          continuation: { groupKey: identity.continuationKey },
          enabled: config.enabled,
          installed: false,
          version: null,
          status: config.enabled ? "warning" : "disabled",
          auth: { status: "unknown" },
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          models: [],
          slashCommands: [],
          skills: [],
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          supportsConversationRollback: true,
          supportsTextGeneration: true,
          reportsContextWindow: true,
        } satisfies ServerHarness;
      });
      const check = Effect.fn("OmpDriver.check")(function* (cwd: string) {
        const initial = yield* base();
        if (!config.enabled) return initial;
        const installed = yield* Effect.try({
          try: () => {
            resolveInstalledOmp(config.binaryPath, environment);
            return true;
          },
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        return yield* discoverOmpWorkspace(
          config,
          environment,
          cwd,
          host.paths.harnessStatusCacheDir,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.match({
            onSuccess: (discovery) => ({
              ...initial,
              ...projectOmpDiscovery(discovery),
              installed: true,
              version: "18.16.0",
              status: discovery.models.length ? ("ready" as const) : ("warning" as const),
              auth: {
                status: discovery.models.length
                  ? ("authenticated" as const)
                  : ("unauthenticated" as const),
              },
              ...(discovery.models.length
                ? {}
                : { message: "OMP has no available credentialed model." }),
            }),
            onFailure: () => ({
              ...initial,
              installed,
              status: "error" as const,
              message:
                "Guarded OMP is unavailable: check the pinned runtime, policy compatibility and native configuration.",
            }),
          }),
        );
      });
      const snapshot = yield* makeManagedServerHarness({
        getSettings: Effect.succeed(config),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => base(),
        checkHarness: check(host.paths.cwd),
        refreshOnInterval: false,
        resolveMaintenance: () =>
          Effect.succeed({
            harness: OMP_DRIVER,
            packageName: "@oh-my-pi/pi-coding-agent",
            update: null,
          }),
      });
      return {
        instanceId: input.instanceId,
        driverKind: OMP_DRIVER,
        continuationIdentity: identity,
        displayName: input.displayName,
        accentColor: input.accentColor,
        enabled: config.enabled,
        nativeSkillContentAccess: "external" as const,
        snapshot,
        snapshotForCwd: (cwd: string) =>
          check(cwd).pipe(Effect.map((value) => ({ ...value, slashCommandsPending: false }))),
        orchestrationAdapter: yield* OmpAdapterV2Driver.create(input),
        textGeneration: yield* makeOmpTextGeneration(config, environment),
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new HarnessDriverError({
              driver: OMP_DRIVER,
              instanceId: input.instanceId,
              detail: "OMP provider creation failed",
              cause,
            }),
        ),
      ),
  ),
};
