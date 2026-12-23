import { ServerHarnessModel } from "@xcode/contracts";
import { MuseSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@xcode/shared/shell";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import { createMuseSdkHost, makeMuseEnvironment } from "./sdk.ts";
import { parseMuseVersion } from "./maintenance.ts";
import {
  discoverMuseModels,
  museModelCapabilities,
  resolveMuseProbeTimeoutMs,
  resolveMuseStartupTimeoutMs,
} from "./modelCatalog.ts";
import {
  buildServerHarness,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  harnessModelsFromSettings,
  harnessProbeEnvironment,
  spawnAndCollect,
  type HarnessProbeResult,
} from "@xcode/harness-core/server/snapshotProbe";

const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  // Muse has no accept-edits mode.
  supportedRuntimeModes: ["approval-required", "auto", "full-access"],
} as const;

const FALLBACK_CAPABILITIES = museModelCapabilities();

export const makePendingMuseHarness = Effect.fn("makePendingMuseHarness")(function* (
  settings: MuseSettings,
) {
  return buildServerHarness({
    presentation: MUSE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: harnessModelsFromSettings([], settings.customModels, FALLBACK_CAPABILITIES, "meta"),
    slashCommands: settings.enabled ? [COMPACT_SLASH_COMMAND] : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Muse Code CLI availability..."
        : "Muse Code is disabled in X Code settings.",
    },
  });
});

export const checkMuseHarnessStatus = Effect.fn("checkMuseHarnessStatus")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
) {
  if (!settings.enabled) return yield* makePendingMuseHarness(settings);
  const platform = yield* HostProcess.Platform;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const museEnvironment = harnessProbeEnvironment(environment ?? makeMuseEnvironment());
  const snapshot = (probe: HarnessProbeResult, models: ReadonlyArray<ServerHarnessModel> = []) =>
    buildServerHarness({
      presentation: MUSE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: harnessModelsFromSettings(
        models,
        settings.customModels,
        FALLBACK_CAPABILITIES,
        "meta",
      ),
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe,
    });
  const versionResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
      env: museEnvironment,
    });
    return yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: museEnvironment,
        shell: spawnCommand.shell,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }).pipe(
    Effect.timeoutOption(resolveMuseProbeTimeoutMs(DEFAULT_TIMEOUT_MS, platform, museEnvironment)),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return snapshot({
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Muse Code CLI (`muse`) was not found. Install Muse Code and run `muse login` on this X Code server host."
        : "Failed to execute Muse Code CLI. Check its binary path on this X Code server host.",
    });
  }
  if (Option.isNone(versionResult.success)) {
    return snapshot({
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Muse Code CLI version check timed out.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput, parseMuseVersion);
  if (versionOutput.code !== 0) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      // X Code runs Muse with MUSE_NO_AUTO_UPDATE=1, so a launcher whose runtime was never fetched
      // (common after a mise upgrade) refuses to install it; a manual run completes setup.
      message: versionOutput.stderr.includes("installed binary is missing")
        ? "Muse Code has not finished installing. Run `muse --version` on this X Code server host, then refresh its status."
        : "Muse Code CLI is installed but failed to run.",
    });
  }

  const catalog = yield* discoverMuseModels(settings, museEnvironment, cwd, createHost).pipe(
    Effect.scoped,
    // Startup shares the override, so the catalog keeps its 4 seconds on top of it.
    Effect.timeoutOption(resolveMuseStartupTimeoutMs(platform, museEnvironment) + 4_000),
    Effect.result,
  );
  if (Result.isFailure(catalog) || Option.isNone(catalog.success)) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message:
        "Muse Code SDK could not read the model catalog. Check your Muse installation and run `muse login` on this X Code server host.",
    });
  }
  const models = catalog.success.value;
  // MSP has no auth signal and serves cached models while logged out; failures surface on first turn.
  return snapshot(
    {
      installed: true,
      version,
      auth: { status: "unknown" },
      ...(models.length > 0
        ? { status: "ready" }
        : {
            status: "warning",
            message:
              "Muse Code returned no models. Run `muse login` on this X Code server host and refresh its status.",
          }),
    },
    models,
  );
});
