import {
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  ServerHarnessUpdateError,
  type HarnessInstanceId,
  type ServerHarness,
  type ServerHarnessUpdatedPayload,
  type ServerHarnessUpdateState,
} from "@xcode/contracts";
import { resolveSpawnCommand } from "@xcode/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeUtil from "node:util";

import * as ModelManifest from "./ModelManifest.ts";
import * as HarnessInstallationGate from "./HarnessInstallationGate.ts";
import * as HarnessRegistry from "./HarnessRegistry.ts";
import { makeHarnessMaintenanceCommandCoordinator } from "./harnessMaintenanceCommandCoordinator.ts";
import {
  enrichHarnessSnapshotWithVersionAdvisory,
  invalidateLatestHarnessVersion,
  makeTargetedHarnessUpdateAction,
  resolveLatestHarnessUpdateAction,
  resolveLatestHarnessVersion,
  type HarnessMaintenanceCommandAction,
} from "@xcode/harness-core/server/maintenanceResolver";
import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import type { HarnessMaintenanceCapabilities } from "@xcode/harness-core/server/maintenanceResolver";
import { collectUint8StreamText } from "@xcode/harness-core/server/collectStreamText";
const isServerHarnessUpdateError = Schema.is(ServerHarnessUpdateError);

const UPDATE_OUTPUT_MAX_BYTES = 10_000;
// Sample installer output because every progress update resends the provider list to all clients.
const UPDATE_PROGRESS_INTERVAL = Duration.seconds(1);
const UPDATE_PROGRESS_MAX_LENGTH = 200;
// An installer may write for minutes without a line ending; only its tail matters.
const UPDATE_PARTIAL_LINE_MAX_LENGTH = 4_096;

export interface HarnessMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface HarnessMaintenanceRunnerShape {
  readonly updateHarness: (
    target:
      | HarnessDriverKind
      | {
          readonly harness: HarnessDriverKind;
          readonly instanceId?: HarnessInstanceId | undefined;
          readonly targetVersion?: string | undefined;
        },
  ) => Effect.Effect<ServerHarnessUpdatedPayload, ServerHarnessUpdateError>;
}

export class HarnessMaintenanceRunner extends Context.Service<
  HarnessMaintenanceRunner,
  HarnessMaintenanceRunnerShape
>()("xcode/harness/harnessMaintenanceRunner") {}

class HarnessMaintenanceCommandError extends Schema.TaggedError<HarnessMaintenanceCommandError>()(
  "HarnessMaintenanceCommandError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

interface VerifiedHarnessRefresh {
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly verifiedHarnesses: ReadonlyArray<ServerHarness>;
  readonly advisoryEnriched: boolean;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const OPENCODE_SERVER_RESTART_MESSAGE =
  "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.";

const needsOpenCodeServerRestart = (harnesses: ReadonlyArray<ServerHarness>) =>
  harnesses.some(
    (harness) =>
      harness.driver === HarnessDriverKind.make("opencode") &&
      harness.installedVersion != null &&
      harness.version != null &&
      harness.installedVersion !== harness.version,
  );

const runHarnessMaintenanceCommandWithSpawner = Effect.fn("HarnessMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly onProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const collectCommandResult = Effect.fn("HarnessMaintenanceRunner.collectCommandResult")(
      function* () {
        const env = input.env ? { env: input.env, extendEnv: true } : {};
        // Windows batch shims require shell dispatch through resolveSpawnCommand.
        const resolved = yield* resolveSpawnCommand(input.command, input.args, env);
        const child = yield* input.spawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              shell: resolved.shell,
              // Nothing answers an update command, so one that reads stdin must see EOF, not wait.
              stdin: "ignore",
              ...env,
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new HarnessMaintenanceCommandError({
                  message: `Failed to run update command ${input.command}: ${cause.message}`,
                  cause,
                }),
            ),
          );
        yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

        const pendingProgress = yield* Ref.make<string | null>(null);
        const onProgress = input.onProgress;
        if (onProgress) {
          yield* Ref.getAndSet(pendingProgress, null).pipe(
            Effect.flatMap((line) => (line === null ? Effect.void : onProgress(line))),
            Effect.repeat(Schedule.spaced(UPDATE_PROGRESS_INTERVAL)),
            Effect.forkScoped,
          );
        }
        const trackProgress = <E>(stream: Stream.Stream<Uint8Array, E>) => {
          if (!onProgress) {
            return stream;
          }
          const decoder = new TextDecoder();
          let partialLine = "";
          return stream.pipe(
            Stream.tap((chunk) => {
              const split = splitOutputLines(partialLine, decoder.decode(chunk, { stream: true }));
              partialLine = split.partialLine;
              const line =
                toProgressLine(split.partialLine) ??
                split.lines.map(toProgressLine).findLast((value) => value !== null);
              return line ? Ref.set(pendingProgress, line) : Effect.void;
            }),
          );
        };

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: trackProgress(child.stdout),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: trackProgress(child.stderr),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new HarnessMaintenanceCommandError({
                message: cause instanceof Error ? cause.message : "Update command failed to run.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies HarnessMaintenanceCommandResult;
      },
    );

    // No timeout: killing an installer mid-install leaves the provider half-replaced (npm has moved
    // the old package and its shims aside; `claude update` leaves a truncated binary), and an
    // installer still running must keep the update's locks until it exits.
    return yield* collectCommandResult().pipe(Effect.scoped);
  },
);

export function splitOutputLines(
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } {
  const parts = (partialLine + text).replace(/\x1b\[(?:0*1?G|999D)/g, "\r").split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-UPDATE_PARTIAL_LINE_MAX_LENGTH), lines: parts };
}

export function toProgressLine(line: string): string | null {
  if (/\x1b(?:\[[0-9]*)?$/.test(line)) {
    return null;
  }
  const text = NodeUtil.stripVTControlCharacters(line).replace(/\s+/g, " ").trim();
  if (text.length === 0) {
    return null;
  }
  return text.length <= UPDATE_PROGRESS_MAX_LENGTH
    ? text
    : `${text.slice(0, UPDATE_PROGRESS_MAX_LENGTH - 1)}…`;
}

function describeCommand(command: HarnessMaintenanceCommandAction): string {
  const executable = command.executable.split(/[\\/]/).pop() || command.executable;
  return [executable, ...command.args].join(" ");
}

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function commandOutput(result: HarnessMaintenanceCommandResult): string | null {
  const output = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

// Updaters report on stderr, but may follow their error with hints (`claude update`
// ends with "Try running claude doctor"), so prefer the last line naming an error.
function failureReason(result: HarnessMaintenanceCommandResult): string | null {
  const streams = [result.stderr, result.stdout].map((output) =>
    output
      .split(/\r\n|\r|\n/)
      .map(toProgressLine)
      .filter((line) => line !== null),
  );
  return (
    streams.map((lines) => lines.findLast((line) => /error|fail/i.test(line))).find(Boolean) ??
    streams.map((lines) => lines.at(-1)).find(Boolean) ??
    null
  );
}

function failureMessage(result: HarnessMaintenanceCommandResult): string {
  const summary =
    result.exitCode !== null && result.exitCode !== 0
      ? `Update command exited with code ${result.exitCode}`
      : "Update command failed";
  const reason = failureReason(result);
  return reason ? `${summary}: ${reason}` : `${summary}.`;
}

function isOutdatedHarness(harness: ServerHarness | undefined): boolean {
  return harness?.versionAdvisory?.status === "behind_latest";
}

function isStillInstalled(harness: ServerHarness): boolean {
  return harness.installed;
}

function makeUpdateState(input: {
  readonly status: ServerHarnessUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
}): ServerHarnessUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
  };
}

/** @public */
export const make = Effect.fn("HarnessMaintenanceRunner.make")(function* () {
  const harnessRegistry = yield* HarnessRegistry.HarnessRegistry;
  const manifestService = yield* ModelManifest.ModelManifest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const latestVersions = yield* HarnessLatestVersions.HarnessLatestVersions;
  const serviceScope = yield* Effect.scope;
  const installationGate = yield* HarnessInstallationGate.HarnessInstallationGate;
  const runMaintenanceCommand = (
    update: HarnessMaintenanceCommandAction,
    onProgress: (line: string) => Effect.Effect<void>,
  ) =>
    runHarnessMaintenanceCommandWithSpawner({
      spawner,
      command: update.executable,
      args: update.args,
      onProgress,
      ...(update.env ? { env: update.env } : {}),
    });
  // Instances with other homes or accounts can still run the binary this update replaces. The
  // lock key names the package manager location, so other drivers there keep their own package.
  const instancesSharingInstallation = Effect.fn(
    "HarnessMaintenanceRunner.instancesSharingInstallation",
  )(function* (instanceId: HarnessInstanceId, harness: HarnessDriverKind, lockKey: string) {
    const harnesses = yield* harnessRegistry.getHarnesses;
    const shared = yield* Effect.forEach(
      harnesses.filter(
        (candidate) => candidate.instanceId !== instanceId && candidate.driver === harness,
      ),
      (candidate) =>
        harnessRegistry
          .getHarnessMaintenanceCapabilitiesForInstance(candidate.instanceId, candidate.driver)
          .pipe(
            Effect.map((capabilities) =>
              capabilities.update?.lockKey === lockKey ? [candidate.instanceId] : [],
            ),
          ),
      { concurrency: "unbounded" },
    );
    return [instanceId, ...shared.flat()];
  });
  const commandCoordinator = yield* makeHarnessMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerHarnessUpdateError({
        harness: HarnessDriverKind.make("unknown"),
        reason: "An update is already running for this provider.",
      }),
  });

  const verifyFromRefresh = (
    refresh: Effect.Effect<ReadonlyArray<ServerHarness>>,
    harness: HarnessDriverKind,
    maintenanceCapabilities: HarnessMaintenanceCapabilities,
    instanceId: HarnessInstanceId,
    phase: "pre-update" | "post-update",
  ): Effect.Effect<VerifiedHarnessRefresh> =>
    refresh.pipe(
      Effect.flatMap((harnesses) => {
        const refreshedHarnesses = harnesses.filter(
          (candidate) => candidate.driver === harness && candidate.instanceId === instanceId,
        );
        if (refreshedHarnesses.length === 0) {
          return Effect.succeed<VerifiedHarnessRefresh>({
            harnesses,
            verifiedHarnesses: [],
            advisoryEnriched: true,
          });
        }
        return Effect.forEach(
          refreshedHarnesses,
          (refreshedHarness) =>
            enrichHarnessSnapshotWithVersionAdvisory(
              refreshedHarness,
              maintenanceCapabilities,
            ).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
            ),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map((verifiedHarnesses): VerifiedHarnessRefresh => ({
            harnesses,
            verifiedHarnesses,
            advisoryEnriched: true,
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Provider version verification failed", {
              harness,
              phase,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.as<VerifiedHarnessRefresh>({
                harnesses,
                verifiedHarnesses: refreshedHarnesses,
                advisoryEnriched: false,
              }),
            ),
          ),
        );
      }),
    );

  const updateHarness: HarnessMaintenanceRunnerShape["updateHarness"] = Effect.fn(
    "HarnessMaintenanceRunner.updateHarness",
  )(function* (target) {
    const harness = typeof target === "string" ? target : target.harness;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(harness)
        : (target.instanceId ?? defaultInstanceIdForDriver(harness));
    const targetVersion = typeof target === "string" ? undefined : target.targetVersion;
    const targetKey = `instance:${instanceId}`;
    const capabilities = yield* harnessRegistry.getHarnessMaintenanceCapabilitiesForInstance(
      instanceId,
      harness,
    );
    const update = capabilities.update;
    if (!update) {
      return yield* new ServerHarnessUpdateError({
        harness,
        reason: "This provider does not support one-click updates.",
      });
    }

    const startedAtRef = yield* Ref.make<string | null>(null);
    const settled = yield* Ref.make(false);
    const setUpdateState = (state: ServerHarnessUpdateState | null) =>
      harnessRegistry.setHarnessMaintenanceActionState({
        instanceId,
        action: "update",
        state,
        targetVersion,
      });
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another provider update to finish.",
      }),
    ).pipe(Effect.asVoid);

    const runHarnessUpdate = Effect.fn("HarnessMaintenanceRunner.runHarnessUpdate")(function* () {
      // Uninterruptible, so a dropped request cannot leave settled set without the state.
      const finish = (state: ServerHarnessUpdateState) =>
        Ref.set(settled, true).pipe(
          Effect.andThen(setUpdateState(state)),
          Effect.map((harnesses) => ({ harnesses })),
          Effect.uninterruptible,
        );

      const runCommandAndVerify = Effect.fn("HarnessMaintenanceRunner.runCommandAndVerify")(
        function* () {
          const startedAt = yield* nowIso;
          yield* Ref.set(startedAtRef, startedAt);
          const setRunningMessage = (message: string) =>
            setUpdateState(
              makeUpdateState({
                status: "running",
                startedAt,
                finishedAt: null,
                message,
              }),
            ).pipe(Effect.asVoid);
          yield* setRunningMessage("Checking for the latest version");

          // Recheck ownership after acquiring the cached lock in case the executable changed.
          const fresh = yield* harnessRegistry.getHarnessMaintenanceCapabilitiesForInstance(
            instanceId,
            harness,
            { fresh: true },
          );
          if (!fresh.update || fresh.update.lockKey !== update.lockKey) {
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message: "Provider installation changed. Refresh and try again.",
              }),
            );
          }

          const manifest = yield* manifestService.current;
          // Check compatibility against what an unpinned command would install now.
          const candidateVersion =
            targetVersion ??
            (yield* invalidateLatestHarnessVersion(fresh).pipe(
              Effect.andThen(resolveLatestHarnessVersion(fresh)),
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
            ));
          const advisory = ModelManifest.harnessCompatibility(manifest, harness, candidateVersion);
          const command =
            targetVersion !== undefined
              ? makeTargetedHarnessUpdateAction(fresh, targetVersion)
              : resolveLatestHarnessUpdateAction(fresh, candidateVersion);
          const rejected =
            targetVersion !== undefined
              ? !command ||
                advisory?.recommendedVersion !== targetVersion ||
                advisory.status !== "supported"
              : advisory?.status === "broken" || advisory?.status === "unsupported";
          if (rejected || !command) {
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message:
                  targetVersion !== undefined
                    ? "This version is no longer recommended or this installer cannot install a specific version. Refresh provider settings."
                    : "The latest provider version is incompatible with this X Code release. Review provider settings.",
              }),
            );
          }

          if (targetVersion === undefined) {
            const prior = (yield* harnessRegistry.getHarnesses).find(
              (candidate) => candidate.instanceId === instanceId,
            );
            const precheck = yield* verifyFromRefresh(
              harnessRegistry.refreshInstance(instanceId),
              harness,
              fresh,
              instanceId,
              "pre-update",
            );
            const alreadyCurrent =
              precheck.advisoryEnriched &&
              prior !== undefined &&
              precheck.verifiedHarnesses.length > 0 &&
              precheck.verifiedHarnesses.every(
                (verified) =>
                  verified.checkedAt !== prior.checkedAt &&
                  verified.installed &&
                  verified.status !== "error" &&
                  verified.versionAdvisory?.status === "current",
              );
            if (alreadyCurrent) {
              return yield* finish(
                makeUpdateState({
                  status: "succeeded",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: needsOpenCodeServerRestart(precheck.verifiedHarnesses)
                    ? OPENCODE_SERVER_RESTART_MESSAGE
                    : "Already up to date.",
                }),
              );
            }
          }

          const sharingInstances = yield* instancesSharingInstallation(
            instanceId,
            harness,
            update.lockKey,
          );
          yield* setRunningMessage("Waiting for running provider work to finish.");
          const result = yield* installationGate.update(
            sharingInstances,
            setRunningMessage(`Running ${describeCommand(command)}`).pipe(
              Effect.andThen(runMaintenanceCommand(command, setRunningMessage)),
            ),
          );
          const finishedAt = yield* nowIso;
          if (result.exitCode !== 0) {
            yield* Effect.logWarning("Provider update command failed", {
              harness,
              command: describeCommand(command),
              exitCode: result.exitCode,
              output: commandOutput(result),
            });
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt,
                message: failureMessage(result),
                output: commandOutput(result),
              }),
            );
          }

          yield* setRunningMessage("Verifying the installed version");
          const verified = yield* harnessRegistry.getHarnessMaintenanceCapabilitiesForInstance(
            instanceId,
            harness,
            { fresh: true },
          );
          yield* invalidateLatestHarnessVersion(verified).pipe(
            Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
          );
          const { verifiedHarnesses } = yield* verifyFromRefresh(
            harnessRegistry.refreshAfterUpdate(harness, instanceId),
            harness,
            verified,
            instanceId,
            "post-update",
          );
          // Cursor about probes can fail transiently; missing versions alone do not imply failure.
          const couldNotVerify =
            verifiedHarnesses.length === 0 ||
            verifiedHarnesses.some((verifiedHarness) => {
              const installedVersion =
                verifiedHarness.installedVersion !== undefined
                  ? verifiedHarness.installedVersion
                  : verifiedHarness.version;
              return (
                !isStillInstalled(verifiedHarness) ||
                (verifiedHarness.status === "error" &&
                  (verifiedHarness.auth.status !== "unauthenticated" ||
                    !verifiedHarness.version)) ||
                (targetVersion !== undefined &&
                  installedVersion?.replace(/^v/, "") !== targetVersion)
              );
            });
          const startupFailure = verifiedHarnesses.find(
            (verifiedHarness) =>
              verifiedHarness.status === "error" && verifiedHarness.message?.trim(),
          )?.message;
          const stillOutdated =
            targetVersion === undefined &&
            verifiedHarnesses.some((verifiedHarness) => isOutdatedHarness(verifiedHarness));
          return yield* finish(
            makeUpdateState({
              status: couldNotVerify || stillOutdated ? "unchanged" : "succeeded",
              startedAt,
              finishedAt,
              message: couldNotVerify
                ? startupFailure
                  ? `Update command completed, but the provider cannot start: ${startupFailure.trim()}`
                  : "Update command completed, but X Code could not verify the provider version."
                : stillOutdated
                  ? "Update command completed, but X Code still detects an outdated provider version."
                  : needsOpenCodeServerRestart(verifiedHarnesses)
                    ? OPENCODE_SERVER_RESTART_MESSAGE
                    : "Provider updated.",
              output: commandOutput(result),
            }),
          );
        },
      );

      const recordFailedUpdate = Effect.fn("HarnessMaintenanceRunner.recordFailedUpdate")(
        function* (cause: Cause.Cause<unknown>) {
          const failure = Cause.squash(cause);
          const startedAt = yield* Ref.get(startedAtRef);
          return yield* finish(
            makeUpdateState({
              status: "failed",
              startedAt,
              finishedAt: yield* nowIso,
              message: failure instanceof Error ? failure.message : "Update command failed.",
              output: null,
            }),
          );
        },
      );

      return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
    });

    // Installers cannot be safely killed mid-install, so the update outlives a disconnecting caller.
    const updateFiber = yield* commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey: update.lockKey,
        onQueued: setQueuedState,
        run: runHarnessUpdate(),
      })
      .pipe(
        // Server shutdown interrupts the update; a "running" state would spin until restart.
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            // A finished state stays, even if shutdown lands while it is being written.
            if (yield* Ref.get(settled)) return;
            yield* setUpdateState(
              makeUpdateState({
                status: "failed",
                startedAt: yield* Ref.get(startedAtRef),
                finishedAt: yield* nowIso,
                message: "Update stopped before it finished.",
              }),
            );
          }).pipe(Effect.ignore),
        ),
        Effect.forkIn(serviceScope),
      );
    return yield* Fiber.join(updateFiber).pipe(
      Effect.mapError((error) =>
        isServerHarnessUpdateError(error)
          ? new ServerHarnessUpdateError({
              harness,
              reason: error.reason,
            })
          : error,
      ),
    );
  });

  return HarnessMaintenanceRunner.of({
    updateHarness,
  });
});

export const layer = Layer.effect(HarnessMaintenanceRunner, make());
