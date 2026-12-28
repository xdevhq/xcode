import { skillInstallTargets } from "@xcode/harness-core/server/driver";
import { resolveHarnessProbeTimeoutMs } from "@xcode/harness-core/server/snapshotProbe";
import { CodexSettings, HarnessDriverKind } from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@xcode/harness-core/server/pathExpansion";
import * as HarnessEventLoggers from "@xcode/harness-core/server/HarnessEventLoggers";
import { makeLazyHarnessAdapter } from "@xcode/harness-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@xcode/harness-core/server/selectionTransition";
import {
  codexViewedIdlePolicy,
  CodexHarnessCapabilities,
  type CodexAdapterDriverEnv,
  enabledSkillNames,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { HarnessDriverError } from "../Errors.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkCodexHarnessStatus,
  makeCodexAppServerHelper,
  makePendingCodexHarness,
  makeCodexSkillsProbe,
  probeCodexUsageLimits,
  shouldRefreshCodexHarnessOnInterval,
  withCodexAppServerClient,
} from "../CodexHarness.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import {
  watchDirectoryEntry,
  watchDirectoryReplacements,
} from "../../watchDirectoryReplacements.ts";
import { makeManagedServerHarness } from "@xcode/harness-core/server/managedHarness";
import * as ModelCatalog from "@xcode/harness-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { HarnessDriver, HarnessInstance } from "@xcode/harness-core/server/driver";
import { withInstanceIdentity } from "@xcode/harness-core/server/instanceIdentity";
import {
  mergeHarnessInstanceEnvironment,
  withVendorCliInstallPath,
} from "@xcode/harness-core/server/instanceEnvironment";
import {
  enrichHarnessSnapshotWithVersionAdvisory,
  makeCachedHarnessMaintenanceResolution,
  makePackageManagedHarnessMaintenanceResolver,
  resolveHarnessMaintenanceCapabilitiesEffect,
  type HarnessMaintenanceCapabilities,
  type HarnessMaintenanceCapabilitiesResolver,
  lookUpLatestVersion,
} from "@xcode/harness-core/server/maintenanceResolver";
import {
  haveHarnessSnapshotSettingsChanged,
  makeHarnessSnapshotSettingsSource,
  type HarnessSnapshotSettings,
} from "@xcode/harness-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
  codexSharedConfigChanges,
} from "./CodexHomeLayout.ts";
import { makeManagedCodexHarness } from "./CodexManagedHarness.ts";
import { makeCodexCliAuth } from "../CodexCliAuth.ts";
import { codexUsageReader } from "./codexUsage.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@xcode/shared/HostProcess";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = HarnessDriverKind.make("codex");
const CODEX_STANDALONE_HOME_PATTERN = /^(.*)\/packages\/standalone\//is;

function codexStandaloneHome(commandPath: string): string | null {
  // Slash replacement preserves indices; Unicode lowercasing can change the path length.
  const match = CODEX_STANDALONE_HOME_PATTERN.exec(commandPath.replaceAll("\\", "/"));
  if (!match) {
    return null;
  }
  const home = match[1]!;
  // Keep root separators: `C:` is drive-relative, and an empty home is not `/`.
  const isRoot = home === "" || /^[a-z]:$/i.test(home);
  return commandPath.slice(0, home.length + (isRoot ? 1 : 0));
}

// Standalone updates locate their install through CODEX_HOME. Account and auth-overlay
// homes can share an executable, so only the updater uses the executable's owning home.
function makeCodexMaintenanceResolver(
  sharedHomePath: string,
): HarnessMaintenanceCapabilitiesResolver {
  const resolver = makePackageManagedHarnessMaintenanceResolver({
    harness: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    mise: { tool: "codex" },
    nativeUpdate: {
      args: ["update"],
      isCommandPath: (commandPath) => codexStandaloneHome(commandPath) !== null,
      requiresCommandPath: true,
      env: (context) => ({
        CODEX_HOME:
          codexStandaloneHome(context.realCommandPath) ??
          codexStandaloneHome(context.resolvedCommandPath) ??
          sharedHomePath,
      }),
    },
  });
  // A managed account can reuse this PATH launcher without offering an update command.
  return {
    resolve: (context) =>
      resolver
        .resolve(context)
        .pipe(
          Effect.map((capabilities) =>
            context && capabilities.update
              ? { ...capabilities, installPath: context.resolvedCommandPath }
              : capabilities,
          ),
        ),
  };
}

// `codex update` installs this channel's release, which can lag npm's latest tag.
const CODEX_NATIVE_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const CodexNativeRelease = Schema.Struct({ tag_name: Schema.String });

function withCodexNativeLatestVersion(
  capabilities: HarnessMaintenanceCapabilities,
  http: HttpClient.HttpClient,
): HarnessMaintenanceCapabilities {
  if (capabilities.update?.lockKey !== `${DRIVER_KIND}-native`) return capabilities;
  return {
    ...capabilities,
    latestVersion: null,
    latestVersionCacheKey: CODEX_NATIVE_CHANNEL,
    lookupLatestVersion: http.get(CODEX_NATIVE_CHANNEL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(CodexNativeRelease)),
      Effect.map((release) => /^rust-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1] ?? null),
      lookUpLatestVersion,
    ),
  };
}

export type CodexDriverEnv =
  | CodexAdapterDriverEnv
  | HarnessHost.HarnessHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Signature.Signature
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | HarnessLatestVersions.HarnessLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | HarnessEventLoggers.HarnessEventLoggers
  | ServerConfig.ServerConfig
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation
  | CodexManagedTokenBroker.CodexManagedTokenBroker;

export const CodexHomeParentWatcher = Context.Reference<
  (path: string, ready: Deferred.Deferred<void>) => Stream.Stream<unknown, unknown>
>("xcode/harness/Drivers/CodexDriver/CodexHomeParentWatcher", {
  defaultValue: () => watchDirectoryEntry,
});

export const CodexDriver: HarnessDriver<
  CodexSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory | ServerConfig.ServerConfig
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  create: Effect.fn("CodexDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    if (config.setupMode === "managed")
      return yield* makeManagedCodexHarness({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const host = yield* HarnessHost.HarnessHost;
    const harnessScope = yield* Scope.Scope;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* HarnessLatestVersions.HarnessLatestVersions;
    const installation = yield* CodexInstallation.CodexInstallation;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER_KIND);
    const instanceEnv = yield* withVendorCliInstallPath(
      yield* mergeHarnessInstanceEnvironment(environment, yield* HostProcess.Environment),
    );
    const environmentHome = instanceEnv.CODEX_HOME;
    const homeConfig =
      !config.homePath.trim() && environmentHome?.trim()
        ? { ...config, homePath: environmentHome }
        : config;
    const homeLayout = yield* resolveCodexHomeLayout(homeConfig);
    const processEnv = withCodexSqliteHome(homeLayout, instanceEnv);
    let login = { changed: Deferred.makeUnsafe<void>(), account: "" };
    const continuationIdentity = codexContinuationIdentity(homeLayout);
    const stampInstance = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampIdentity: typeof stampInstance = (draft) => ({
      ...stampInstance(draft),
      // The vendor installer puts `codex` on PATH, so it cannot fill a custom binary path.
      setup: {
        canAuthenticate: true,
        canInstall: ["", "codex"].includes(config.binaryPath.trim()),
      },
    });
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      homePath: homeLayout.effectiveHomePath ?? "",
      launchArgs: codexHomeLaunchArgs(pathService, homeLayout, config.launchArgs),
    } satisfies CodexSettings;
    const resolveInstallation = yield* makeCachedHarnessMaintenanceResolution(
      resolveHarnessMaintenanceCapabilitiesEffect(
        makeCodexMaintenanceResolver(homeLayout.sharedHomePath),
        {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
          npmCacheDir: pathService.join(host.paths.harnessStatusCacheDir, "npm"),
        },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );
    const resolveMaintenance: typeof resolveInstallation = (options) =>
      resolveInstallation(options).pipe(
        Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, httpClient)),
      );

    const skillNamesByCwd = new Map<string, ReadonlySet<string>>();
    const orchestrationAdapter = yield* makeLazyHarnessAdapter({
      instanceId,
      driver: DRIVER_KIND,
      checksVersionAtHandshake: true,
      requiresInstallationWhileRunning: true,
      viewedIdlePolicy: () => codexViewedIdlePolicy(Deferred.await(login.changed)),
      getCapabilities: () => Effect.succeed(CodexHarnessCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      hasNeedsOwnTurn: true,
      loadModule: () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
      create: ({ createCodexAdapter }) =>
        createCodexAdapter(
          {
            instanceId,
            displayName,
            accentColor,
            environment,
            enabled,
            config: homeConfig,
          },
          {
            onUsageLimits: (update) => snapshot.applyUsageLimits(update),
            usageLogin: () => login,
            models: Effect.suspend(() => snapshot.getSnapshot).pipe(
              Effect.map((value) => value.models),
            ),
            compatibility: installation.compatibility,
            skillNamesByCwd,
          },
        ),
    });

    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    const checkHarness = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        Effect.zipWith(
          checkCodexHarnessStatus(effectiveConfig, undefined, processEnv).pipe(
            Effect.provideService(Scope.Scope, harnessScope),
          ),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
          { concurrent: true },
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const codexHelper = yield* makeCodexAppServerHelper().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const checkUsageLimits = probeCodexUsageLimits({
      helper: codexHelper,
      codexSettings: effectiveConfig,
      environment: processEnv,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const snapshotSettings = yield* makeHarnessSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerHarness<HarnessSnapshotSettings<CodexSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveHarnessSnapshotSettingsChanged,
      refreshOnInterval: shouldRefreshCodexHarnessOnInterval,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexHarness(settings.harness),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
        ),
      checkHarness: Effect.gen(function* () {
        const checked = login;
        const harness = yield* checkHarness;
        const { email, workspaceId } = harness.auth;
        // An auth.json rewrite can renew the same login. Only trust a probe from this generation.
        if (checked === login && email && workspaceId) {
          login.account = `${email}\0${workspaceId}`;
        }
        return harness;
      }),
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichHarnessSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableHarnessUpdateChecks: settings.enableHarnessUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new HarnessDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    // The auth.json directory. Auth overlays use effectiveHomePath; the continuation key would
    // conflate them with shared homes.
    const accountKey = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
    const auth = yield* makeCodexCliAuth({
      instanceId,
      credentialKey: `codex:${accountKey}`,
      launch: {
        binaryPath: effectiveConfig.binaryPath,
        homePath: effectiveConfig.homePath,
        launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
        environment: processEnv,
      },
      onChanged: codexHelper.invalidateAll.pipe(
        Effect.andThen(snapshot.refresh),
        Effect.ignoreCause({ log: true }),
      ),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot,
    );
    const probeSkills = yield* makeCodexSkillsProbe(codexHelper).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            probeSkills({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd,
              environment: processEnv,
            }).pipe(
              Effect.timeout(resolveHarnessProbeTimeoutMs("codex", 20_000, processEnv)),
              Effect.tap((skills) =>
                Effect.sync(() => skillNamesByCwd.set(cwd, enabledSkillNames(skills))),
              ),
            ),
          ]).pipe(
            Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills })),
            Effect.mapError(
              (cause) =>
                new HarnessDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          );

    // Redemption spends account credit; serialize by the auth.json directory, keep one idempotency key
    // until the outcome, and bound the wait so a hung app-server cannot hold the account lock.
    const consumeResetCredit: NonNullable<HarnessInstance["consumeResetCredit"]> = () =>
      resetCreditCoordinator
        .redeem(accountKey, (idempotencyKey) =>
          Effect.gen(function* () {
            const { client } = yield* withCodexAppServerClient({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd: process.cwd(),
              environment: processEnv,
            });
            const response = yield* client.request("account/rateLimitResetCredit/consume", {
              idempotencyKey,
            });
            return response.outcome;
          }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
        )
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(
            (cause) =>
              new HarnessDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail: "Codex could not redeem the reset credit.",
                cause,
              }),
          ),
          Effect.tap((outcome) =>
            ResetCreditCoordinator.refreshAfterRedemption({
              outcome,
              getSnapshot: snapshot.getSnapshot,
              refresh: snapshot.refresh,
            }).pipe(
              Effect.filterOrFail(
                (confirmed) => confirmed,
                () =>
                  new HarnessDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail:
                      "The reset was applied, but Codex could not confirm the new limits. Refresh to check.",
                  }),
              ),
            ),
          ),
        );

    // `codex login` and `codex logout` rewrite auth.json outside Xcode.
    // A running app-server can keep using the previous login after auth.json changes.
    const invalidateLogin = Effect.sync(() => {
      const previous = login.changed;
      login = { changed: Deferred.makeUnsafe<void>(), account: "" };
      Deferred.doneUnsafe(previous, Exit.void);
    });
    // A missing home cannot be watched, so wait for it, watch it, and recheck once that watch
    // is ready: a login written before then produces no event.
    const homeFileChanges = (
      recheckWhenReady: boolean,
    ): Stream.Stream<void, PlatformError.PlatformError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const changes = fileSystem
            .watch(accountKey, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
            .pipe(
              Stream.map((event) => pathService.basename(event.path)),
              Stream.filter((name) => name === "auth.json" || name === "config.toml"),
              Stream.mapEffect((name) => (name === "auth.json" ? invalidateLogin : Effect.void)),
            );
          return recheckWhenReady
            ? Stream.merge(
                changes,
                Stream.fromEffect(Deferred.await(ready).pipe(Effect.andThen(invalidateLogin))),
              )
            : changes;
        }),
      ).pipe(
        Stream.catchReason("PlatformError", "NotFound", () =>
          Stream.fromEffect(
            fileSystem
              .exists(accountKey)
              .pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced("1 second") })),
          ).pipe(Stream.drain, Stream.concat(Stream.suspend(() => homeFileChanges(true)))),
        ),
      );
    const watchHomeParent = yield* CodexHomeParentWatcher;
    // A watch follows the folder it opened, so when the home is replaced, watch the new one.
    let homeWatched = false;
    const homeChanges = watchDirectoryReplacements(
      (ready) => watchHomeParent(pathService.resolve(accountKey), ready),
      Stream.suspend(() => {
        const replaced = homeWatched;
        homeWatched = true;
        return homeFileChanges(replaced).pipe(Stream.ignoreCause({ log: true }));
      }),
    );
    if (effectiveConfig.enabled) {
      // A shared config created after overlay setup has no link yet. Only add the
      // missing file before debouncing both events. Leave local files and live locks alone.
      const linkSharedConfig = Effect.gen(function* () {
        const shared = pathService.join(homeLayout.sharedHomePath, "config.toml");
        const local = pathService.join(accountKey, "config.toml");
        if ((yield* fileSystem.exists(local)) || !(yield* fileSystem.exists(shared))) return;
        yield* fileSystem
          .symlink(shared, local)
          .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
      }).pipe(Effect.ignoreCause({ log: true }));
      const changes =
        homeLayout.mode === "authOverlay"
          ? Stream.merge(
              homeChanges,
              codexSharedConfigChanges(homeLayout).pipe(Stream.tap(() => linkSharedConfig)),
            )
          : homeChanges;
      let helperLogin = login;
      yield* changes.pipe(
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() =>
          Effect.suspend(() => {
            // A config edit leaves the warm helper usable; only a new login replaces it.
            if (helperLogin === login) return snapshot.refresh;
            helperLogin = login;
            return codexHelper.invalidateAll.pipe(Effect.andThen(snapshot.refresh));
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      resolveSkillInstallTargets: (projectRoot?: string) =>
        Effect.succeed(
          skillInstallTargets({
            driverKind: DRIVER_KIND,
            environment: processEnv,
            ...(projectRoot ? { projectRoot } : {}),
          }),
        ),
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd,
      consumeResetCredit,
      auth,
      invalidateCaches: codexHelper.invalidateAll,
      // On Windows the idle helper locks the executable the updater must replace.
      beforeUpdate: codexHelper.invalidateAll,
      orchestrationAdapter,
      textGeneration,
      investigatesCheckout: true,
    } satisfies HarnessInstance;
  }),
};
