import {
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  ServerHarnessUpdateError,
  type HarnessInstanceId,
  type ServerHarness,
  type ServerHarnessUpdatedPayload,
  type ServerHarnessUpdateState,
} from "@xcode/contracts";
import { stripAppImageRuntimeEnv } from "@xcode/shared/appImageRuntimeEnv";
import * as HostProcess from "@xcode/shared/HostProcess";
import { resolveSpawnCommand } from "@xcode/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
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
  HOMEBREW_UPDATE_LOCK_KEY,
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
const UPDATE_DRAIN_TIMEOUT = Duration.seconds(5);
const UPDATE_BUSY_MESSAGE =
  "Active turns or a running server are using this harness. Finish or stop them, then try updating again.";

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
          /**
           * Read once the update holds its lock, with the version it would install; false drops it
           * without installing and puts back the update state it replaced.
           */
          readonly canStart?:
            | ((candidateVersion: string | null) => Effect.Effect<boolean>)
            | undefined;
          readonly dropIfBusy?: boolean | undefined;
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
    readonly fileSystem: FileSystem.FileSystem;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly homebrew: boolean;
    readonly onProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const collectCommandResult = Effect.fn("HarnessMaintenanceRunner.collectCommandResult")(
      function* () {
        // Native updaters pass no env or a single variable, so the server's AppImage runtime is
        // removed here rather than trusted to the caller.
        const environment = {
          ...stripAppImageRuntimeEnv(yield* HostProcess.Environment),
          ...input.env,
        };
        if (input.homebrew && environment.HOMEBREW_CURLRC === undefined) {
          // Let curl fail a stalled fetch while Homebrew still owns the install and its locks.
          environment.HOMEBREW_CURLRC = yield* Effect.gen(function* () {
            const path = yield* input.fileSystem.makeTempFileScoped({
              prefix: "xcode-homebrew-curl-",
            });
            yield* input.fileSystem.writeFileString(
              path,
              "connect-timeout = 30\nspeed-limit = 1\nspeed-time = 120\n",
            );
            return path;
          }).pipe(
            Effect.mapError(
              (cause) =>
                new HarnessMaintenanceCommandError({
                  message: "Could not configure Homebrew download timeouts.",
                  cause,
                }),
            ),
          );
        }
        const env = { env: environment, extendEnv: true };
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

function splitOutputLines(
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } {
  const parts = (partialLine + text).replace(/\x1b\[(?:0*1?G|999D)/g, "\r").split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-UPDATE_PARTIAL_LINE_MAX_LENGTH), lines: parts };
}

function toProgressLine(line: string): string | null {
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

function updateLockKey(capabilities: HarnessMaintenanceCapabilities): string | null {
  return capabilities.update?.lockKey ?? capabilities.managedUpdate?.lockKey ?? null;
}

export function installationTargetKey(
  harness: HarnessDriverKind,
  capabilities: HarnessMaintenanceCapabilities,
): string | null {
  const lockKey = updateLockKey(capabilities);
  if (lockKey === null) {
    return null;
  }
  const update = capabilities.update;
  return update !== null
    ? ["installation", harness, lockKey, update.executable, ...update.args].join("\0")
    : ["installation", harness, lockKey].join("\0");
}

const MANAGED_UPDATE_SUCCEEDED: HarnessMaintenanceCommandResult = {
  stdout: "",
  stderr: "",
  exitCode: 0,
  stdoutTruncated: false,
  stderrTruncated: false,
};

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

const NPM_ERROR_DETAIL =
  /^npm (?:error|ERR!)(?: (?:code|syscall|path|dest|errno|file) | A complete log of this run|$)/;

// Updaters report on stderr, but may follow their error with hints (`claude update`
// ends with "Try running claude doctor"), so prefer the last line naming an error.
// npm instead opens with `code E…` and its syscall/path details, then the error, then
// hints and "npm error A complete log of this run can be found in …".
function failureReason(result: HarnessMaintenanceCommandResult): string | null {
  const stderrLines = result.stderr.split(/\r\n|\r|\n/).map(toProgressLine);
  const stdoutLines = result.stdout.split(/\r\n|\r|\n/).map(toProgressLine);
  const stderr = stderrLines.filter((line) => line !== null);
  const streams = [stderr, stdoutLines.filter((line) => line !== null)];
  const npmCodeLine = stderr.findIndex((line) => /^npm (?:error|ERR!) code E/.test(line));
  const npmError =
    npmCodeLine === -1
      ? undefined
      : stderr.slice(npmCodeLine + 1).find((line) => !NPM_ERROR_DETAIL.test(line));
  const lastMatching = (matches: (line: string) => boolean) =>
    streams.map((lines) => lines.findLast(matches)).find(Boolean);
  const reason =
    npmError ??
    lastMatching((line) => /\bE(?!RROR\b)[A-Z]{2,}: /.test(line)) ??
    lastMatching(
      (line) => /error|fail/i.test(line) && !/A complete log of this run can be found/.test(line),
    ) ??
    streams.map((lines) => lines.at(-1)).find(Boolean) ??
    null;
  if (!reason?.endsWith(":")) {
    return reason;
  }
  // Homebrew prints what the colon announces right below it, or on stdout for an error on stderr
  // ("Not upgrading 1 pinned package:"). A blank line ends it; unrelated notes can follow.
  const lines = stderrLines.includes(reason) ? stderrLines : stdoutLines;
  const below = lines.slice(lines.lastIndexOf(reason) + 1);
  const end = below.indexOf(null);
  const details =
    toProgressLine((end === -1 ? below : below.slice(0, end)).join(" ")) ??
    (lines === stderrLines ? stdoutLines.findLast((line) => line !== null) : null);
  return details ? `${reason} ${details}` : reason;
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
  const fileSystem = yield* FileSystem.FileSystem;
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
      fileSystem,
      command: update.executable,
      args: update.args,
      homebrew: update.lockKey === HOMEBREW_UPDATE_LOCK_KEY,
      onProgress,
      ...(update.env ? { env: update.env } : {}),
    });
  const siblingInstances = Effect.fn("HarnessMaintenanceRunner.siblingInstances")(function* (
    instanceId: HarnessInstanceId,
    harness: HarnessDriverKind,
    matches: (capabilities: HarnessMaintenanceCapabilities) => boolean,
    options?: { readonly enabledOnly?: boolean },
  ) {
    const harnesses = yield* harnessRegistry.getHarnesses;
    const shared = yield* Effect.forEach(
      harnesses.filter(
        (candidate) =>
          candidate.instanceId !== instanceId &&
          candidate.driver === harness &&
          (options?.enabledOnly !== true || candidate.enabled),
      ),
      (candidate) =>
        harnessRegistry
          .getHarnessMaintenanceCapabilitiesForInstance(candidate.instanceId, candidate.driver)
          .pipe(
            Effect.map((capabilities) => (matches(capabilities) ? [candidate.instanceId] : [])),
          ),
      { concurrency: "unbounded" },
    );
    return [instanceId, ...shared.flat()];
  });
  // Instances with other homes or accounts can still run the binary this update replaces. The
  // lock key names the package manager location, so other drivers there keep their own package.
  const instancesSharingInstallation = (
    instanceId: HarnessInstanceId,
    harness: HarnessDriverKind,
    lockKey: string,
    installPath: string | undefined,
  ) =>
    siblingInstances(
      instanceId,
      harness,
      (capabilities) =>
        capabilities.update?.lockKey === lockKey ||
        (installPath !== undefined && capabilities.installPath === installPath),
    );
  const commandCoordinator = yield* makeHarnessMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerHarnessUpdateError({
        harness: HarnessDriverKind.make("unknown"),
        reason: "An update is already running for this harness.",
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
              // Pre/post-update verification must not treat a stale cached version as live proof.
              { fallbackToStale: false },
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
            Effect.logWarning("Harness version verification failed", {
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
    const canStart = typeof target === "string" ? undefined : target.canStart;
    const dropIfBusy = typeof target === "string" ? false : target.dropIfBusy === true;
    const capabilities = yield* harnessRegistry.getHarnessMaintenanceCapabilitiesForInstance(
      instanceId,
      harness,
    );
    const lockKey = updateLockKey(capabilities);
    const targetKey = installationTargetKey(harness, capabilities);
    if (lockKey === null || targetKey === null) {
      return yield* new ServerHarnessUpdateError({
        harness,
        reason: "This harness does not support one-click updates.",
      });
    }
    // Enabled siblings on the same installation show this update's progress; disabled ones are
    // not refreshed afterwards, so a mirrored state there would never clear.
    const siblingsOnInstallation = (key: string) =>
      siblingInstances(
        instanceId,
        harness,
        (sibling) => installationTargetKey(harness, sibling) === key,
        { enabledOnly: true },
      );
    const stateRecipientsRef = yield* Ref.make(yield* siblingsOnInstallation(targetKey));
    const previousUpdateState =
      (yield* harnessRegistry.getHarnesses).find((candidate) => candidate.instanceId === instanceId)
        ?.updateState ?? null;

    const startedAtRef = yield* Ref.make<string | null>(null);
    const settled = yield* Ref.make(false);
    const setUpdateState = (state: ServerHarnessUpdateState | null) =>
      Ref.get(stateRecipientsRef).pipe(
        Effect.flatMap((instanceIds) =>
          harnessRegistry.setHarnessMaintenanceActionState({
            instanceIds,
            action: "update",
            state,
            targetVersion,
          }),
        ),
      );
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another harness update to finish.",
      }),
    ).pipe(Effect.asVoid);

    const runHarnessUpdate = Effect.fn("HarnessMaintenanceRunner.runHarnessUpdate")(function* () {
      // Uninterruptible, so a dropped request cannot leave settled set without the state.
      const finish = (state: ServerHarnessUpdateState | null) =>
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
          if (updateLockKey(fresh) !== lockKey) {
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message: "Harness installation changed. Refresh and try again.",
              }),
            );
          }

          // A fresh resolution can name another executable under the same lock, so the
          // progress follows the installation the command will actually update.
          const freshTargetKey = installationTargetKey(harness, fresh);
          if (freshTargetKey !== null && freshTargetKey !== targetKey) {
            const previous = yield* Ref.get(stateRecipientsRef);
            const next = yield* siblingsOnInstallation(freshTargetKey);
            yield* harnessRegistry.setHarnessMaintenanceActionState({
              instanceIds: previous.filter((id) => !next.includes(id)),
              action: "update",
              state: null,
            });
            yield* Ref.set(stateRecipientsRef, next);
            yield* setRunningMessage("Checking for the latest version");
          }

          const resolveCandidate = Effect.gen(function* () {
            // Check compatibility against what an unpinned command would install now.
            const candidateVersion =
              targetVersion ??
              (yield* invalidateLatestHarnessVersion(fresh).pipe(
                Effect.andThen(resolveLatestHarnessVersion(fresh)),
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
              ));
            const manifest = yield* manifestService.current;
            const advisory = ModelManifest.harnessCompatibility(
              manifest,
              harness,
              candidateVersion,
            );
            const unverifiedLatest =
              targetVersion === undefined &&
              fresh.requireVerifiedLatestVersion === true &&
              candidateVersion === null;
            return { candidateVersion, advisory, unverifiedLatest };
          });

          const { candidateVersion, advisory, unverifiedLatest } = yield* resolveCandidate;
          const command =
            targetVersion !== undefined
              ? makeTargetedHarnessUpdateAction(fresh, targetVersion)
              : resolveLatestHarnessUpdateAction(fresh, candidateVersion);
          const managedUpdate = targetVersion === undefined ? fresh.managedUpdate : undefined;
          const rejected =
            targetVersion !== undefined
              ? !command ||
                advisory?.recommendedVersion !== targetVersion ||
                advisory.status !== "supported"
              : unverifiedLatest ||
                advisory?.status === "broken" ||
                advisory?.status === "unsupported";
          if (rejected || (!command && !managedUpdate)) {
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message:
                  targetVersion !== undefined
                    ? "This version is no longer recommended or this installer cannot install a specific version. Refresh harness settings."
                    : unverifiedLatest
                      ? "Could not verify the latest harness version. Check the network connection and try again."
                      : "The latest harness version is incompatible with this X Code release. Review harness settings.",
              }),
            );
          }
          // The wait for another installer can outlast the reason an automatic update was
          // started, and a newer release can land after it was chosen.
          if (canStart && !(yield* canStart(candidateVersion))) {
            return yield* finish(previousUpdateState);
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

          let postDrainFailure: string | null = null;
          // The drain can also outlast the reason an automatic update was started.
          let drainedOut = false;
          const result = yield* command
            ? setRunningMessage("Waiting for running harness work to finish.").pipe(
                Effect.andThen(
                  instancesSharingInstallation(instanceId, harness, lockKey, fresh.installPath),
                ),
                Effect.flatMap((sharingInstances) =>
                  installationGate.update(
                    sharingInstances,
                    Effect.gen(function* () {
                      // The drain can take minutes; recheck ownership before running the command.
                      const current =
                        yield* harnessRegistry.getHarnessMaintenanceCapabilitiesForInstance(
                          instanceId,
                          harness,
                          { fresh: true },
                        );
                      if (
                        updateLockKey(current) !== lockKey ||
                        installationTargetKey(harness, current) !==
                          installationTargetKey(harness, fresh)
                      ) {
                        postDrainFailure = "Provider installation changed. Refresh and try again.";
                        return MANAGED_UPDATE_SUCCEEDED;
                      }
                      if (
                        targetVersion === undefined &&
                        fresh.requireVerifiedLatestVersion === true
                      ) {
                        yield* setRunningMessage("Checking for the latest version");
                        const rechecked = yield* resolveCandidate;
                        if (rechecked.unverifiedLatest) {
                          postDrainFailure =
                            "Could not verify the latest harness version. Check the network connection and try again.";
                          return MANAGED_UPDATE_SUCCEEDED;
                        }
                        if (
                          rechecked.advisory?.status === "broken" ||
                          rechecked.advisory?.status === "unsupported"
                        ) {
                          postDrainFailure =
                            "The latest harness version is incompatible with this X Code release. Review harness settings.";
                          return MANAGED_UPDATE_SUCCEEDED;
                        }
                      }
                      // The latest release can change while the drain runs.
                      if (
                        canStart &&
                        !(yield* canStart((yield* resolveCandidate).candidateVersion))
                      ) {
                        drainedOut = true;
                        return MANAGED_UPDATE_SUCCEEDED;
                      }
                      yield* harnessRegistry.prepareUpdate(sharingInstances);
                      yield* setRunningMessage(`Running ${describeCommand(command)}`);
                      return yield* runMaintenanceCommand(command, setRunningMessage);
                    }),
                    HarnessInstallationGate.installingIdentity(fresh),
                    {
                      drainTimeout: UPDATE_DRAIN_TIMEOUT,
                      onTimeout: Effect.sync(() => {
                        if (dropIfBusy) drainedOut = true;
                        else postDrainFailure = UPDATE_BUSY_MESSAGE;
                        return MANAGED_UPDATE_SUCCEEDED;
                      }),
                    },
                  ),
                ),
              )
            : // A managed install lands beside the runtime that open sessions hold, so nothing drains.
              setRunningMessage("Installing the latest version").pipe(
                Effect.andThen(managedUpdate!.run(setRunningMessage)),
                Effect.as(MANAGED_UPDATE_SUCCEEDED),
              );
          if (drainedOut) return yield* finish(previousUpdateState);
          const finishedAt = yield* nowIso;
          if (postDrainFailure !== null) {
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt,
                message: postDrainFailure,
              }),
            );
          }
          if (result.exitCode !== 0) {
            yield* Effect.logWarning("Harness update command failed", {
              harness,
              command: command && describeCommand(command),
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
                  ? `Update command completed, but the harness cannot start: ${startupFailure.trim()}`
                  : "Update command completed, but X Code could not verify the harness version."
                : stillOutdated
                  ? "Update command completed, but X Code still detects an outdated harness version."
                  : needsOpenCodeServerRestart(verifiedHarnesses)
                    ? OPENCODE_SERVER_RESTART_MESSAGE
                    : "Harness updated.",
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
        lockKey,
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
