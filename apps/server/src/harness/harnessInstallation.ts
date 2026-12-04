import {
  AntigravitySettings,
  CodexSettings,
  HarnessDriverKind,
  type HarnessInstallCancelInput,
  type HarnessInstallState,
  type HarnessInstanceId,
  HarnessSetupError,
  type HarnessSetupInput,
} from "@xcode/contracts";
import { resolveCommandPath } from "@xcode/shared/shell";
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
import { mergeHarnessInstanceEnvironment } from "@xcode/harness-core/server/instanceEnvironment";

const ANTIGRAVITY = HarnessDriverKind.make("antigravity");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);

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

const make = Effect.fn("makeHarnessInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const instances = yield* HarnessInstanceRegistry.HarnessInstanceRegistry;
  const harnesses = yield* HarnessRegistry.HarnessRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  // A start during a running install joins it, so one operation is checked once whichever instance asked.
  let accountCheckOperation: string | undefined;

  const readEntries = Effect.fn("HarnessInstallation.readEntries")(function* (
    instanceId: HarnessInstanceId,
    operation: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          new HarnessSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
          }),
      ),
    );
    return deriveHarnessInstanceConfigMap(current);
  });

  const requireInstance = Effect.fn("HarnessInstallation.requireInstance")(function* (
    instanceId: HarnessInstanceId,
    operation: string,
    managedOnly = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const isCodex = instance?.driverKind === HarnessDriverKind.make("codex");
    if (instance?.driverKind !== ANTIGRAVITY && !isCodex) {
      return yield* new HarnessSetupError({
        instanceId,
        operation,
        detail: "Managed installation is not available for this provider instance.",
      });
    }
    const installation = isCodex ? codexInstallation : antigravityInstallation;
    const entries = yield* readEntries(instanceId, operation);
    const invalidConfig = () =>
      new HarnessSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const config = isCodex
      ? yield* decodeCodexSettings(entries[instanceId]?.config ?? {}).pipe(
          Effect.mapError(invalidConfig),
        )
      : yield* decodeAntigravitySettings(entries[instanceId]?.config ?? {}).pipe(
          Effect.mapError(invalidConfig),
        );
    if (isCodex && (!("setupMode" in config) || config.setupMode !== "managed")) {
      return yield* new HarnessSetupError({
        instanceId,
        operation,
        detail: "Choose managed setup to install Codex in X Code.",
      });
    }
    if (managedOnly && config.binaryPath && (!isCodex || config.binaryPath !== "codex")) {
      return yield* new HarnessSetupError({
        instanceId,
        operation,
        detail:
          "This instance uses a custom executable. Clear its binary path to manage installation in X Code.",
      });
    }
    return { installation, driver: instance.driverKind };
  });

  const failure =
    (instanceId: HarnessInstanceId) =>
    (
      error:
        | AntigravityInstallation.AntigravityInstallationError
        | CodexInstallation.CodexInstallationError,
    ) =>
      new HarnessSetupError({ instanceId, operation: error.operation, detail: error.detail });

  // Every instance without a custom executable runs the one managed runtime, so an install
  // replaces the runtime behind all of their model lists, not only the instance that asked.
  const checkManagedRuntimeInstances = Effect.fn(
    "HarnessInstallation.checkManagedRuntimeInstances",
  )(function* (instanceId: HarnessInstanceId) {
    const entries = yield* readEntries(instanceId, "install");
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

  const start = Effect.fn("HarnessInstallation.start")(function* (input: HarnessSetupInput) {
    const { installation, driver } = yield* requireInstance(input.instanceId, "install", true);
    const started = yield* installation.start.pipe(Effect.mapError(failure(input.instanceId)));
    if (
      driver === ANTIGRAVITY &&
      started.operationId !== null &&
      accountCheckOperation !== started.operationId
    ) {
      accountCheckOperation = started.operationId;
      // Installation outlives the request and may finish while every client is disconnected.
      yield* installation.changes.pipe(
        Stream.filter(
          (state) =>
            state.operationId !== started.operationId ||
            state.phase === "succeeded" ||
            state.phase === "failed" ||
            state.phase === "cancelled",
        ),
        Stream.runHead,
        Effect.flatMap((result) =>
          Option.isSome(result) &&
          result.value.operationId === started.operationId &&
          result.value.phase === "succeeded"
            ? checkManagedRuntimeInstances(input.instanceId)
            : Effect.void,
        ),
        Effect.ignore({ log: true }),
        Effect.forkIn(scope),
      );
    }
    return started;
  });

  const cancel = Effect.fn("HarnessInstallation.cancel")(function* (
    input: HarnessInstallCancelInput,
  ) {
    const { installation } = yield* requireInstance(input.instanceId, "cancel-install");
    return yield* installation
      .cancel(input.operationId)
      .pipe(Effect.mapError(failure(input.instanceId)));
  });

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribe = (input: HarnessSetupInput) =>
    Stream.unwrap(
      requireInstance(input.instanceId, "observe-install").pipe(
        Effect.tap(({ installation }) =>
          settings.getSettings.pipe(
            Effect.flatMap((current) =>
              current.enableHarnessUpdateChecks
                ? Effect.forkDetach(installation.checkForUpdate)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
        Effect.map(({ installation }) => installation.changes),
      ),
    );

  const remove = Effect.fn("HarnessInstallation.remove")(function* (input: HarnessSetupInput) {
    const { installation, driver } = yield* requireInstance(
      input.instanceId,
      "remove-install",
      true,
    );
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
    yield* installation
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    const allInstances = yield* instances.listInstances;
    yield* Effect.forEach(
      allInstances.filter((instance) => instance.driverKind === driver),
      (instance) => harnesses.refreshInstance(instance.instanceId),
      { discard: true },
    );
    return yield* installation.state;
  });

  return { start, cancel, subscribe, remove };
});

export const layer = Layer.effect(HarnessInstallation, make());
