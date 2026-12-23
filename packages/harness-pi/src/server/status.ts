import { resolveHarnessProbeTimeoutMs } from "@xcode/harness-core/server/snapshotProbe";
import {
  HarnessDriverKind,
  type CustomModelSetting,
  type ServerHarness,
  type ServerHarnessModel,
} from "@xcode/contracts";
import type { PiSettings } from "../settings.ts";
import { causeErrorTag } from "@xcode/shared/observability";
import { resolveSpawnCommand } from "@xcode/shared/shell";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type HarnessCompatibilityLookup,
} from "@xcode/harness-core/server/compatibility";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import {
  makePiRpcConnection,
  PiRpcError,
  PiRpcTimeoutError,
  piRecordField as recordField,
  piRecordString as recordString,
} from "./rpc.ts";
import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import {
  buildServerHarness,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  harnessModelsFromSettings,
  harnessProbeEnvironment,
  spawnAndCollect,
  type ServerHarnessDraft,
} from "@xcode/harness-core/server/snapshotProbe";
import {
  enrichHarnessSnapshotWithVersionAdvisory,
  type HarnessMaintenanceCapabilities,
} from "@xcode/harness-core/server/maintenanceResolver";
import { EMPTY_PI_MODEL_CAPABILITIES, piModelCapabilities } from "./modelCapabilities.ts";
import {
  parsePiDiscoveredCommands,
  withPiBuiltinSlashCommands,
  type PiDiscoveredCommands,
} from "./commands.ts";

const PI_PRESENTATION = {
  displayName: "Pi",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  reportsContextWindow: true,
} as const;

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const PI_RPC_DISCOVERY_TIMEOUT_MS = 30_000;
const PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS = 5_000;

const decodePiAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);

const PI_DEFAULT_MODEL: ServerHarnessModel = {
  slug: "default",
  name: "Pi default",
  provider: "pi",
  isCustom: false,
  capabilities: EMPTY_PI_MODEL_CAPABILITIES,
};

interface PiDiscovery extends PiDiscoveredCommands {
  readonly models: ReadonlyArray<ServerHarnessModel>;
  /** Pi default runs Pi's active model, so it offers that model's options. */
  readonly defaultModelCapabilities: ServerHarnessModel["capabilities"];
  readonly authenticated: boolean;
  /** Pi's active model when Pi lists no model of its provider, so it cannot start a turn. */
  readonly unavailableActiveModel: { readonly provider: string; readonly id: string } | undefined;
  /** Pi without extensions can load no model, so text generation fails for every entry. */
  readonly textGenerationUnavailable: boolean;
}

function piModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerHarnessModel> = [],
  defaultModelCapabilities: ServerHarnessModel["capabilities"] = PI_DEFAULT_MODEL.capabilities,
): ReadonlyArray<ServerHarnessModel> {
  return harnessModelsFromSettings(
    [{ ...PI_DEFAULT_MODEL, capabilities: defaultModelCapabilities }, ...discovered],
    customModels ?? [],
    EMPTY_PI_MODEL_CAPABILITIES,
    "pi",
  );
}

function parseDiscoveredModels(
  data: unknown,
  state: unknown,
): Result.Result<ReadonlyArray<ServerHarnessModel>, PiRpcError> {
  const models = recordField(data, "models");
  if (!Array.isArray(models)) {
    return Result.fail(
      new PiRpcError({ operation: "get_available_models", detail: "Invalid model inventory" }),
    );
  }
  const activeModel = recordField(state, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const seen = new Set<string>();
  const parsed: Array<ServerHarnessModel> = [];
  for (const model of models) {
    const provider = recordString(model, "provider");
    const id = recordString(model, "id");
    if (provider === undefined || id === undefined || provider.trim() === "" || id.trim() === "") {
      return Result.fail(
        new PiRpcError({ operation: "get_available_models", detail: "Invalid model identity" }),
      );
    }
    const slug = `${provider}/${id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    parsed.push({
      slug,
      name: recordString(model, "name") ?? slug,
      provider: provider,
      isCustom: false,
      capabilities: piModelCapabilities(
        model,
        provider === activeProvider && id === activeModelId
          ? recordString(state, "thinkingLevel")
          : undefined,
      ),
    });
  }
  return Result.succeed(parsed);
}

const makePiDiscoveryConnection = Effect.fnUntraced(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
  textGenerationLaunch = false,
) {
  const launch = buildPiRpcLaunch({
    launchArgs,
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
    ephemeral: true,
    disableExtensions: textGenerationLaunch,
    disableTools: textGenerationLaunch,
    shortLived: true,
  });
  const connection = yield* makePiRpcConnection({
    command: piSettings.binaryPath || "pi",
    args: launch.args,
    cwd,
    env: launch.env,
  });
  yield* Stream.fromQueue(connection.events).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  );
  return connection;
});

// A failed response echoes Pi's own `command` field as the operation, so log only names we sent.
const PI_LOGGED_RPC_OPERATIONS = new Set([
  "spawn",
  "read",
  "write",
  "exit",
  "terminate",
  "get_state",
  "get_available_models",
  "get_commands",
]);

const PI_PROJECT_TRUST_ARGUMENTS = new Set(["--approve", "-a", "--no-approve", "-na"]);

const readPiInventory = Effect.fn("PiHarnessStatus.readPiInventory")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  timeoutMs: number,
  cwd?: string,
) {
  const connection = yield* makePiDiscoveryConnection(piSettings, environment, launchArgs, cwd);
  const stateData = yield* connection.request({ type: "get_state" }, timeoutMs);
  const modelsData = yield* connection.request({ type: "get_available_models" }, timeoutMs);
  const commandsData = yield* connection
    .request({ type: "get_commands" }, timeoutMs)
    .pipe(Effect.orElseSucceed(() => undefined));
  return { stateData, modelsData, commandsData };
}, Effect.scoped);

// Text generation runs Pi with --no-extensions, so it cannot load models that an
// extension or package registers. Listing models with that launch tells them apart.
const discoverPiTextGenerationModelSlugs = Effect.fn(
  "PiHarnessStatus.discoverPiTextGenerationModelSlugs",
)(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const connection = yield* makePiDiscoveryConnection(
    piSettings,
    environment,
    launchArgs,
    cwd,
    true,
  );
  const modelsData = yield* connection.request({ type: "get_available_models" });
  const models = yield* Effect.fromResult(parseDiscoveredModels(modelsData, undefined));
  return new Set(models.map((model) => model.slug));
}, Effect.scoped);

const discoverPiViaRpc = Effect.fn("PiHarnessStatus.discoverPiViaRpc")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const timeoutMs = resolveHarnessProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment);
  // This optional probe must finish before the normal discovery deadline so
  // it cannot discard an otherwise usable catalog and authentication state.
  const textGenerationModelSlugsFiber = yield* discoverPiTextGenerationModelSlugs(
    piSettings,
    environment,
    launchArgs,
    cwd,
  ).pipe(
    // Pi exits before answering when launch args name a provider only an extension registers.
    Effect.catchIf(
      (error) =>
        error._tag === "PiRpcError" && (error.operation === "read" || error.operation === "exit"),
      () => Effect.succeed(new Set<string>()),
    ),
    Effect.orElseSucceed(() => undefined),
    Effect.timeoutOrElse({
      duration: PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS,
      orElse: () => Effect.void,
    }),
    Effect.forkScoped,
  );
  const { stateData, modelsData, commandsData } = yield* readPiInventory(
    piSettings,
    environment,
    launchArgs,
    timeoutMs,
    cwd,
  ).pipe(
    // Pi's RPC mode reads stdin only after session_start, so a startup dialog (an MCP adapter asking
    // to approve a project server) can never be answered and Pi exits. Retry declining project trust
    // unless the user chose a trust mode, so trusted projects keep their project-local models.
    Effect.catchIf(
      (error) =>
        error._tag === "PiRpcError" &&
        (error.operation === "read" || error.operation === "exit") &&
        !launchArgs.some((arg) => PI_PROJECT_TRUST_ARGUMENTS.has(arg)),
      () =>
        readPiInventory(piSettings, environment, [...launchArgs, "--no-approve"], timeoutMs, cwd),
    ),
  );
  const discoveredModels = yield* Effect.fromResult(parseDiscoveredModels(modelsData, stateData));
  const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
  const textGenerationModelSlugs = yield* Fiber.join(textGenerationModelSlugsFiber);
  // Pi lists only models of providers it holds credentials for, including extension, virtual and
  // --api-key ones. Turns need only the provider's credentials, so uncatalogued model ids still run.
  const activeModel = recordField(stateData, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  return {
    models:
      textGenerationModelSlugs === undefined
        ? discoveredModels
        : discoveredModels.map((model) =>
            textGenerationModelSlugs.has(model.slug)
              ? model
              : { ...model, supportsTextGeneration: false },
          ),
    defaultModelCapabilities:
      discoveredModels.find((model) => model.slug === `${activeProvider}/${activeModelId}`)
        ?.capabilities ?? PI_DEFAULT_MODEL.capabilities,
    slashCommands: withPiBuiltinSlashCommands(slashCommands),
    skills,
    authenticated: discoveredModels.length > 0,
    unavailableActiveModel:
      activeProvider !== undefined &&
      activeModelId !== undefined &&
      !discoveredModels.some((model) => model.provider === activeProvider)
        ? { provider: activeProvider, id: activeModelId }
        : undefined,
    textGenerationUnavailable: textGenerationModelSlugs?.size === 0,
  } satisfies PiDiscovery;
}, Effect.scoped);

export const discoverPiCommandsForCwd = Effect.fn("discoverPiCommandsForCwd")(
  function* (piSettings: PiSettings, environment: NodeJS.ProcessEnv, cwd: string) {
    const launchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
    if (!launchArgs.ok) {
      return yield* new PiRpcError({ operation: "launch", detail: launchArgs.message });
    }
    const connection = yield* makePiDiscoveryConnection(
      piSettings,
      harnessProbeEnvironment(environment),
      launchArgs.args,
      cwd,
    );
    // A failed read must not replace a previously usable workspace catalog with an empty one.
    const commandsData = yield* connection.request(
      { type: "get_commands" },
      resolveHarnessProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    );
    const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
    return { slashCommands: withPiBuiltinSlashCommands(slashCommands), skills };
  },
  Effect.scoped,
  (effect, _settings, environment) => {
    const timeoutMs = resolveHarnessProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment);
    return effect.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(new PiRpcTimeoutError({ operation: "discovery", timeoutMs })),
      }),
    );
  },
);

export const runPiVersionCommand = Effect.fn("PiHarnessStatus.runPiVersionCommand")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const command = piSettings.binaryPath || "pi";
  const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], {
    env: environment,
  });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

/**
 * Explains why Pi's active model cannot start a turn. Asks `pi auth check` whether credentials
 * are missing, without refreshing or printing them. That command cannot see
 * extension providers or a runtime --api-key, so it only refines Pi's own unavailable verdict,
 * and is skipped when launch args supply the key.
 */
const describeUnavailablePiModel = Effect.fn("PiHarnessStatus.describeUnavailablePiModel")(
  function* (
    piSettings: PiSettings,
    environment: NodeJS.ProcessEnv,
    launchArgs: ReadonlyArray<string>,
    model: { readonly provider: string; readonly id: string },
  ) {
    const label = `Pi default (${model.provider}/${model.id})`;
    const unavailable = `${label} uses ${model.provider}, which has no available models in Pi. Choose another model, or check that provider's setup and the Pi launch arguments.`;
    if (launchArgs.includes("--api-key")) {
      return unavailable;
    }
    const command = piSettings.binaryPath || "pi";
    const output = yield* resolveSpawnCommand(
      command,
      ["auth", "check", "--provider", model.provider, "--json", "--no-refresh"],
      { env: environment },
    ).pipe(
      Effect.flatMap((spawnCommand) =>
        spawnAndCollect(
          command,
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            env: environment,
            shell: spawnCommand.shell,
          }),
        ),
      ),
      Effect.timeout(resolveHarnessProbeTimeoutMs("pi", DEFAULT_TIMEOUT_MS, environment)),
      Effect.option,
    );
    const missingCredentials = Option.exists(
      Option.flatMap(output, (result) => decodePiAuthCheck(result.stdout)),
      (check) => check.reason === "credentials_not_configured",
    );
    return missingCredentials
      ? `${label} has no credentials configured for ${model.provider}. Choose another model, or run \`pi\` in a terminal and use /login or configure its API key.`
      : unavailable;
  },
);

export const buildInitialPiHarnessSnapshot = Effect.fn(
  "PiHarnessStatus.buildInitialPiHarnessSnapshot",
)(function* (piSettings: PiSettings): Effect.fn.Return<ServerHarnessDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = piModelsFromSettings(piSettings.customModels);
  if (!piSettings.enabled) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Pi is disabled in X Code settings.",
      },
    });
  }
  return buildServerHarness({
    presentation: PI_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Pi CLI availability...",
    },
  });
});

export const checkPiHarnessStatus = Effect.fn("checkPiHarnessStatus")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: HarnessCompatibilityLookup = noCompatibilityPolicy,
): Effect.fn.Return<ServerHarnessDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = piModelsFromSettings(piSettings.customModels);

  if (!piSettings.enabled) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Pi is disabled in X Code settings.",
      },
    });
  }

  const probeEnvironment = harnessProbeEnvironment(environment);
  const versionResult = yield* runPiVersionCommand(piSettings, probeEnvironment).pipe(
    Effect.timeoutOption(resolveHarnessProbeTimeoutMs("pi", VERSION_PROBE_TIMEOUT_MS, environment)),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Pi CLI health check failed.", { errorTag: error._tag });
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Pi CLI (`pi`) is not installed or not on PATH. Install with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`."
          : "Failed to execute Pi CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Pi CLI is installed but timed out while running `pi --version`.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "Pi CLI is installed but failed to run.",
      },
    });
  }

  if (version === null) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "X Code could not determine the Pi version. Update Pi, then refresh its status.",
      },
    });
  }

  // Stop before discovery: releases the policy rates broken persist background
  // set_thinking_level requests as the user's global default.
  const broken = brokenVersionDetail({
    name: "Pi",
    version,
    advisory: yield* compatibility(HarnessDriverKind.make("pi"), version),
  });
  if (broken !== undefined) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: broken,
      },
    });
  }

  const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedLaunchArgs.message,
      },
    });
  }

  const discoveryExit = yield* discoverPiViaRpc(
    piSettings,
    probeEnvironment,
    resolvedLaunchArgs.args,
    cwd,
  ).pipe(
    Effect.timeoutOption(
      resolveHarnessProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    ),
    Effect.exit,
  );
  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning("Pi RPC discovery failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) && PI_LOGGED_RPC_OPERATIONS.has(failure.value.operation)
        ? { operation: failure.value.operation }
        : {}),
    });
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message:
          "Pi is available, but X Code could not refresh its models and commands. The live session will retry startup.",
      },
    });
  }
  if (Option.isNone(discoveryExit.value)) {
    return buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message:
          "Pi is available, but model and command discovery needs interactive input. The live session will handle it.",
      },
    });
  }

  const discovery = discoveryExit.value.value;
  const models = piModelsFromSettings(
    piSettings.customModels,
    discovery.models,
    discovery.defaultModelCapabilities,
  );
  const message = !discovery.authenticated
    ? "Pi has no usable models. Run `pi` in a terminal and use /login, or configure an API key in ~/.pi/agent."
    : discovery.unavailableActiveModel === undefined
      ? undefined
      : yield* describeUnavailablePiModel(
          piSettings,
          probeEnvironment,
          resolvedLaunchArgs.args,
          discovery.unavailableActiveModel,
        );
  return {
    ...buildServerHarness({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models,
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
      probe: {
        installed: true,
        version,
        // Other Pi models still work when only the default is unavailable, so keep the picker usable.
        status: discovery.authenticated ? "ready" : "warning",
        auth: { status: discovery.authenticated ? "authenticated" : "unauthenticated", type: "pi" },
        ...(message === undefined ? {} : { message }),
      },
    }),
    ...(discovery.textGenerationUnavailable ? { supportsTextGeneration: false } : {}),
  };
});

export const enrichPiSnapshot = (input: {
  readonly snapshot: ServerHarness;
  readonly maintenanceCapabilities: HarnessMaintenanceCapabilities;
  readonly enableHarnessUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerHarness) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | HarnessLatestVersions.HarnessLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;
  return enrichHarnessSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableHarnessUpdateChecks: input.enableHarnessUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Pi version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
