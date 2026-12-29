import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  HarnessDriverKind,
  type HarnessInstallCancelInput,
  type HarnessInstallState,
  type HarnessInstanceId,
  HarnessSetupError,
  type HarnessSetupInput,
} from "@xcode/contracts";
import { resolveCommandPath } from "@xcode/shared/shell";
import type { VendorCliInstallDriver } from "@xcode/shared/vendorCliInstall";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { deriveHarnessInstanceConfigMap } from "./HarnessInstanceRegistryHydration.ts";
import * as HarnessInstanceRegistry from "./HarnessInstanceRegistry.ts";
import * as HarnessRegistry from "./HarnessRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";
import {
  mergeHarnessInstanceEnvironment,
  withVendorCliInstallPath,
} from "@xcode/harness-core/server/instanceEnvironment";

const ANTIGRAVITY = HarnessDriverKind.make("antigravity");
const CODEX = HarnessDriverKind.make("codex");
const CLAUDE = HarnessDriverKind.make("claudeAgent");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const isTerminal = (state: HarnessInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

export class HarnessInstallation extends Context.Service<
  HarnessInstallation,
  {
    readonly start: (
      input: HarnessSetupInput,
    ) => Effect.Effect<HarnessInstallState, HarnessSetupError>;
    readonly cancel: (
      input: HarnessInstallCancelInput,
    ) => Effect.Effect<HarnessInstallState, HarnessSetupError>;
    readonly subscribe: (
      input: HarnessSetupInput,
    ) => Stream.Stream<HarnessInstallState, HarnessSetupError>;
    readonly remove: (
      input: HarnessSetupInput,
    ) => Effect.Effect<HarnessInstallState, HarnessSetupError>;
  }
>()("xcode/harness/harnessInstallation") {}

type InstallationError =
  | AntigravityInstallation.AntigravityInstallationError
  | CodexInstallation.CodexInstallationError
  | VendorCliInstallation.VendorCliInstallationError;

/** One instance's installer: X's managed download, or the vendor's own script. */
interface InstallRoute {
  readonly start: Effect.Effect<HarnessInstallState, InstallationError>;
  readonly cancel: (operationId: string) => Effect.Effect<HarnessInstallState, InstallationError>;
  readonly changes: Stream.Stream<HarnessInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove:
    | ((
        protectedPaths: ReadonlyArray<string>,
      ) => Effect.Effect<HarnessInstallState, InstallationError>)
    | undefined;
}

const make = Effect.fn("makeHarnessInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const vendorInstallation = yield* VendorCliInstallation.VendorCliInstallation;
  const instances = yield* HarnessInstanceRegistry.HarnessInstanceRegistry;
  const harnesses = yield* HarnessRegistry.HarnessRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;

  const readEntries = Effect.fn("HarnessInstallation.readEntries")(function* (
    instanceId: HarnessInstanceId,
    operation: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new HarnessSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
            cause,
          }),
      ),
    );
    return deriveHarnessInstanceConfigMap(current);
  });

  const managedRoute = <E extends InstallationError>(installation: {
    readonly start: Effect.Effect<HarnessInstallState, E>;
    readonly cancel: (operationId: string) => Effect.Effect<HarnessInstallState, E>;
    readonly changes: Stream.Stream<HarnessInstallState>;
    readonly checkForUpdate: Effect.Effect<void>;
    readonly state: Effect.Effect<HarnessInstallState>;
    readonly remove: (protectedPaths?: ReadonlyArray<string>) => Effect.Effect<void, E>;
  }): InstallRoute => ({
    start: installation.start,
    cancel: installation.cancel,
    changes: installation.changes,
    checkForUpdate: installation.checkForUpdate,
    remove: (protectedPaths) =>
      installation.remove(protectedPaths).pipe(Effect.andThen(installation.state)),
  });

  const vendorRoute = (driver: VendorCliInstallDriver, env: NodeJS.ProcessEnv): InstallRoute => ({
    start: vendorInstallation.start({ driver, env }),
    cancel: (operationId) => vendorInstallation.cancel(driver, operationId),
    changes: vendorInstallation.changes(driver),
    checkForUpdate: Effect.void,
    remove: undefined,
  });

  // Google's script first, so `agy` lands on PATH like a manual install; the managed runtime
  // when the script fails or its CLI cannot run here. Clients see one operation either way.
  // A managed runtime that is already there keeps its own updates and reinstalls, and a compatible
  // `agy` already on PATH means the user asked for the managed runtime (the script would stop there).
  const antigravityRoute = (env: NodeJS.ProcessEnv): InstallRoute => {
    const managed = managedRoute(antigravityInstallation);
    const compatiblePath = antigravityInstallation.resolveCompatiblePath(env);
    const vendorStart = vendorInstallation.start({
      driver: "antigravity",
      env,
      verify: compatiblePath.pipe(
        Effect.mapError(
          (cause) =>
            new VendorCliInstallation.VendorCliInstallationError({
              driver: "antigravity",
              operation: "verify",
              detail: cause.detail,
              cause,
            }),
        ),
        Effect.filterOrFail(
          (executable) => executable !== null,
          () =>
            new VendorCliInstallation.VendorCliInstallationError({
              driver: "antigravity",
              operation: "verify",
              detail: "No compatible Antigravity CLI is on PATH.",
            }),
        ),
      ),
      fallback: antigravityInstallation,
    });
    return {
      ...managed,
      // A running vendor install owns the work, even after its fallback made a managed runtime.
      start: Effect.all([
        vendorInstallation.state("antigravity"),
        antigravityInstallation.state,
      ]).pipe(
        Effect.flatMap(([vendor, runtime]) => {
          if (vendor.phase !== "idle" && !isTerminal(vendor)) return vendorStart;
          if (runtime.canRemove) return managed.start;
          return compatiblePath.pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((executable) => (executable === null ? vendorStart : managed.start)),
          );
        }),
      ),
      // The vendor service refuses only ids it does not own (running or current).
      cancel: (operationId) =>
        vendorInstallation.cancel("antigravity", operationId).pipe(
          Effect.catchTags({
            VendorCliInstallationError: () => antigravityInstallation.cancel(operationId),
          }),
        ),
      // The vendor operation is the newest news until the managed state changes and sets it to idle.
      changes: Stream.zipLatest(
        vendorInstallation.changes("antigravity"),
        antigravityInstallation.changes,
      ).pipe(Stream.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor))),
    };
  };

  const requireRoute = Effect.fn("HarnessInstallation.requireRoute")(function* (
    instanceId: HarnessInstanceId,
    operation: string,
    refuseCustomExecutable = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const driver = instance?.driverKind;
    if (driver !== ANTIGRAVITY && driver !== CODEX && driver !== CLAUDE) {
      return yield* new HarnessSetupError({
        instanceId,
        operation,
        detail: "Installation is not available for this provider instance.",
      });
    }
    const entries = yield* readEntries(instanceId, operation);
    const entry = entries[instanceId];
    const invalidConfig = () =>
      new HarnessSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const customExecutable = () =>
      new HarnessSetupError({
        instanceId,
        operation,
        detail:
          "This harness runs a custom executable. Clear Command in its settings to manage installation in X Code.",
      });
    // The vendor scripts install into these folders, so their verify step must look there too.
    const env = yield* withVendorCliInstallPath(
      yield* mergeHarnessInstanceEnvironment(entry?.environment),
    );
    if (driver === CODEX) {
      const config = yield* decodeCodexSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "codex") {
        return yield* customExecutable();
      }
      // Managed setup keeps X's private download; any other Codex uses OpenAI's script.
      return config.setupMode === "managed"
        ? { driver, route: managedRoute(codexInstallation) }
        : { driver, route: vendorRoute("codex", env) };
    }
    if (driver === CLAUDE) {
      const config = yield* decodeClaudeSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "claude") {
        return yield* customExecutable();
      }
      return { driver, route: vendorRoute("claudeAgent", env) };
    }
    const config = yield* decodeAntigravitySettings(entry?.config ?? {}).pipe(
      Effect.mapError(invalidConfig),
    );
    if (refuseCustomExecutable && config.binaryPath) return yield* customExecutable();
    return { driver, route: antigravityRoute(env) };
  });

  const failure = (instanceId: HarnessInstanceId) => (error: InstallationError) =>
    new HarnessSetupError({ instanceId, operation: error.operation, detail: error.detail });

  // Every instance without a custom executable runs the one managed runtime, so an install
  // replaces the runtime behind all of their model lists, not only the instance that asked.
  const checkManagedRuntimeInstances = Effect.fn(
    "HarnessInstallation.checkManagedRuntimeInstances",
  )(function* () {
    const entries = deriveHarnessInstanceConfigMap(yield* settings.getSettings);
    for (const instance of yield* instances.listInstances) {
      if (instance.driverKind !== ANTIGRAVITY || !instance.enabled || !instance.refreshModels) {
        continue;
      }
      const config = yield* decodeAntigravitySettings(
        entries[instance.instanceId]?.config ?? {},
      ).pipe(Effect.option);
      if (Option.isNone(config) || config.value.binaryPath) continue;
      yield* instance.refreshModels().pipe(Effect.ignore({ log: true }));
      yield* harnesses.refreshInstance(instance.instanceId);
    }
  });

  const refreshDriverInstances = Effect.fn("HarnessInstallation.refreshDriverInstances")(function* (
    driver: HarnessDriverKind,
  ) {
    const all = yield* instances.listInstances;
    yield* Effect.forEach(
      all.filter((instance) => instance.driverKind === driver),
      (instance) => harnesses.refreshInstance(instance.instanceId),
      { discard: true },
    );
  });

  const succeededOnce = (changes: Stream.Stream<HarnessInstallState>) =>
    changes.pipe(
      Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
      Stream.changesWith((previous, next) => previous.operationId === next.operationId),
    );

  // Watched for the server's lifetime: the provider update flow starts installs too, and one
  // can finish while every client is disconnected. An operation is checked once.
  yield* antigravityInstallation.changes.pipe(
    succeededOnce,
    Stream.runForEach(() => checkManagedRuntimeInstances().pipe(Effect.ignore({ log: true }))),
    Effect.forkIn(scope),
  );
  // A vendor script finished: re-probe so instances report the new CLI without a restart. A
  // managed fallback for Antigravity is already covered by the watch above.
  yield* vendorInstallation.changes("antigravity").pipe(
    succeededOnce,
    Stream.filter((state) => state.source === "local"),
    Stream.runForEach(() => checkManagedRuntimeInstances().pipe(Effect.ignore({ log: true }))),
    Effect.forkIn(scope),
  );
  for (const [vendorDriver, driver] of [
    ["claudeAgent", CLAUDE],
    ["codex", CODEX],
  ] as const) {
    yield* vendorInstallation.changes(vendorDriver).pipe(
      succeededOnce,
      Stream.runForEach(() => refreshDriverInstances(driver).pipe(Effect.ignore({ log: true }))),
      Effect.forkIn(scope),
    );
  }

  const start = Effect.fn("HarnessInstallation.start")(function* (input: HarnessSetupInput) {
    const { route } = yield* requireRoute(input.instanceId, "install", true);
    return yield* route.start.pipe(Effect.mapError(failure(input.instanceId)));
  });

  const cancel = Effect.fn("HarnessInstallation.cancel")(function* (
    input: HarnessInstallCancelInput,
  ) {
    const { route } = yield* requireRoute(input.instanceId, "cancel-install");
    return yield* route.cancel(input.operationId).pipe(Effect.mapError(failure(input.instanceId)));
  });

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribe = (input: HarnessSetupInput) =>
    Stream.unwrap(
      requireRoute(input.instanceId, "observe-install").pipe(
        Effect.tap(({ route }) =>
          settings.getSettings.pipe(
            Effect.flatMap((current) =>
              current.enableHarnessUpdateChecks
                ? Effect.forkDetach(route.checkForUpdate)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
        Effect.map(({ route }) => route.changes),
      ),
    );

  const remove = Effect.fn("HarnessInstallation.remove")(function* (input: HarnessSetupInput) {
    const { route, driver } = yield* requireRoute(input.instanceId, "remove-install", true);
    if (!route.remove) {
      return yield* new HarnessSetupError({
        instanceId: input.instanceId,
        operation: "remove-install",
        detail:
          "X Code did not install this CLI, so it cannot remove it. Use the vendor's uninstall steps.",
      });
    }
    const entries = yield* readEntries(input.instanceId, "remove-install");
    const protectedPaths = yield* Effect.forEach(
      Object.values(entries),
      Effect.fnUntraced(function* (entry) {
        if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
          return [];
        }
        const binaryPath = entry.config.binaryPath.trim();
        const resolved = yield* resolveCommandPath(binaryPath, {
          env: yield* mergeHarnessInstanceEnvironment(entry.environment),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return resolved === null ? [binaryPath] : [binaryPath, resolved];
      }),
    );
    const state = yield* route
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    yield* refreshDriverInstances(driver);
    return state;
  });

  return { start, cancel, subscribe, remove };
});

export const layer = Layer.effect(HarnessInstallation, make());
