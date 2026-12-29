import type { HarnessInstallState } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { type M, mSource, msg, type Msg } from "gt-i18n";
import { harnessClients } from "./harnessClients.ts";
import { readCodexSetupMode } from "./harnessInstanceSettings.ts";
import { readHarnessConfigString } from "./harnessSettingsForm.ts";
import { isHarnessCheckPending } from "./state/harnessInstanceDisplay.ts";

export const isHarnessInstallActive = (
  installation: Pick<HarnessInstallState, "phase"> | null | undefined,
): boolean =>
  installation?.phase === "downloading" ||
  installation?.phase === "extracting" ||
  installation?.phase === "verifying";

const inMegabytes = (bytes: number, format: Intl.NumberFormat) => format.format(bytes / 1_000_000);

/** What a running install is doing, or null when none runs. */
function harnessInstallProgress(
  installation: HarnessInstallState | null,
  name: string,
  format: Intl.NumberFormat,
): Msg | string | null {
  switch (installation?.phase) {
    case "downloading":
      return installation.totalBytes === null
        ? msg`Downloading ${{ downloaded: inMegabytes(installation.downloadedBytes, format) }} MB.`
        : msg`Downloading ${{ downloaded: inMegabytes(installation.downloadedBytes, format) }} MB of ${{ total: inMegabytes(installation.totalBytes, format) }} MB.`;
    case "extracting":
      return msg`Extracting ${{ name }}.`;
    case "verifying":
      return msg`Checking ${{ name }}.`;
    default:
      return null;
  }
}

/** How much of a download is done, when its size is known. */
const downloadPercent = ({
  phase,
  downloadedBytes,
  totalBytes,
}: HarnessInstallState): number | null =>
  phase === "downloading" && totalBytes !== null && totalBytes > 0
    ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
    : null;

/** Whether signing in waits for the harness's program, which X Code can install there. */
export const harnessNeedsInstall = (
  harness: Pick<ServerHarness, "enabled" | "installed" | "setup">,
): boolean => harness.enabled && !harness.installed && harness.setup?.canInstall === true;

const VENDORS: Readonly<Record<string, string>> = {
  antigravity: "Google",
  claudeAgent: "Anthropic",
  codex: "OpenAI",
};

/**
 * Said before an install that runs the vendor's own script, which works outside X Code's folder.
 * Null where X Code downloads a copy of its own: Codex for a ChatGPT account, and an Antigravity
 * runtime that is already there or goes next to an installed CLI.
 */
export function vendorInstallerNote(
  harness: Pick<ServerHarness, "driver" | "installed" | "runtimePaths">,
  installation: Pick<HarnessInstallState, "canRemove"> | null,
): Msg | string | null {
  const vendor = VENDORS[harness.driver];
  return vendor === undefined ||
    harness.installed ||
    // Only a Codex that X Code manages names its folders.
    harness.runtimePaths !== undefined ||
    installation?.canRemove === true
    ? null
    : msg`Runs ${{ vendor }}'s installer, which may also change your shell profile.`;
}

export type HarnessInstallStep =
  | { readonly kind: "checking"; readonly status: string }
  | {
      readonly kind: "running";
      readonly status: string;
      readonly percent: number | null;
      readonly operationId: string | null;
    }
  | {
      readonly kind: "offer";
      readonly retry: boolean;
      /** One line said before it starts: whose installer runs, or where the download goes. */
      readonly note: string;
      readonly problem: string | null;
    };

/** The install a sign-in needs first, from what the environment reports. Null when it needs none. */
export function harnessInstallStep(
  harness: ServerHarness,
  installation: HarnessInstallState | null,
  environment: string,
  /** `checkedAt` of the harness while the install ran, or null if none was seen running. */
  checkedDuringInstall: string | null,
  format: Intl.NumberFormat,
  resolve: M = mSource,
): HarnessInstallStep | null {
  if (!harnessNeedsInstall(harness)) return null;
  const name = harnessClients.get(harness.driver)?.label ?? String(harness.driver);
  const progress = harnessInstallProgress(installation, name, format);
  if (installation !== null && progress !== null) {
    return {
      kind: "running",
      status: resolve(progress),
      percent: downloadPercent(installation),
      operationId: installation.operationId,
    };
  }
  // The environment looks at the harness again by itself once an install is done. If that finds
  // nothing, or the program was removed since, it is offered again.
  if (
    installation === null ||
    (installation.phase === "succeeded" && harness.checkedAt === checkedDuringInstall) ||
    isHarnessCheckPending(harness)
  ) {
    return { kind: "checking", status: resolve(msg`Checking ${{ name }}.`) };
  }
  const installerNote = vendorInstallerNote(harness, installation);
  return {
    kind: "offer",
    retry: installation.phase === "failed" || installation.phase === "cancelled",
    note: resolve(
      installerNote ??
        (installation.totalBytes === null
          ? msg`Installs on ${{ environment }}.`
          : msg`Downloads ${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB to ${{ environment }}.`),
    ),
    problem: installation.phase === "failed" ? installation.message : null,
  };
}

/** The program a harness runs, apart from signing in. */
export interface HarnessRuntimeState {
  readonly status: string;
  readonly installed: boolean;
  /** Null while no install or update runs. */
  readonly running: {
    readonly percent: number | null;
    readonly operationId: string | null;
  } | null;
  /** What the environment says about the last attempt. */
  readonly message: string | null;
  readonly failed: boolean;
  /** Null when X Code can't install or replace it. `isUpdate` moves it to a newer version. */
  readonly install: { readonly label: string; readonly isUpdate: boolean } | null;
  readonly canRemove: boolean;
}

/** Where a harness runs a program X Code can install, such as Antigravity's own runtime. */
export function harnessRuntimeState(
  harness: ServerHarness,
  installation: HarnessInstallState | null,
  {
    name,
    enabled,
    customBinary,
    managedRuntime,
  }: {
    readonly name: string;
    readonly enabled: boolean;
    /** The instance names its own program, which X Code leaves alone. */
    readonly customBinary: boolean;
    /** X Code can download a runtime of its own, next to a CLI on PATH. */
    readonly managedRuntime: boolean;
  },
  format: Intl.NumberFormat,
  resolve: M = mSource,
): HarnessRuntimeState {
  const progress = harnessInstallProgress(installation, name, format);
  const installed = harness.installed || (!customBinary && installation?.installedVersion != null);
  const checking = !installed && isHarnessCheckPending(harness);
  const active = isHarnessInstallActive(installation);
  const isUpdate =
    installation?.installedVersion != null &&
    installation.version !== null &&
    installation.version !== installation.installedVersion;
  const status =
    installation === null || (progress === null && checking)
      ? msg`Checking ${{ name }}.`
      : progress !== null
        ? progress
        : installed
          ? isUpdate
            ? msg("Update available")
            : msg("Installed.")
          : customBinary
            ? enabled
              ? msg`The configured ${{ name }} binary is unavailable.`
              : msg`The configured ${{ name }} binary has not been checked.`
            : installation.totalBytes
              ? msg`${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB download.`
              : msg("Not installed.");
  // The vendor scripts (Claude Code, and Codex outside ChatGPT account mode) stop at an installed
  // CLI, so they cannot reinstall it.
  const canReplace =
    installation?.installedVersion != null &&
    harness.driver !== "claudeAgent" &&
    harness.driver !== "codex";
  const offered =
    !active &&
    !checking &&
    harness.setup?.canInstall === true &&
    !customBinary &&
    (managedRuntime || !installed || canReplace);
  return {
    status: resolve(status),
    installed,
    running:
      installation !== null && active
        ? { percent: downloadPercent(installation), operationId: installation.operationId }
        : null,
    message: active ? null : (installation?.message ?? null),
    failed: installation?.phase === "failed",
    install: !offered
      ? null
      : {
          isUpdate,
          label: resolve(
            installation?.installedVersion != null
              ? isUpdate
                ? msg`Update ${{ name }}`
                : msg`Reinstall ${{ name }}`
              : installation?.phase === "failed" || installation?.phase === "cancelled"
                ? msg("Retry installation")
                : installed
                  ? msg("Install managed runtime")
                  : msg`Install ${{ name }}`,
          ),
        },
    canRemove: installation?.canRemove === true && !active,
  };
}

/** Whether the Codex that X Code downloaded for ChatGPT accounts is behind the one it offers. */
export const managedCodexUpdateAvailable = (installation: HarnessInstallState | null): boolean =>
  installation?.installedVersion != null &&
  installation.source !== "local" &&
  installation.version !== null &&
  installation.version !== installation.installedVersion;

/** The Codex behind a ChatGPT account. */
export function managedCodexStatus(
  installation: HarnessInstallState | null,
  format: Intl.NumberFormat,
  resolve: M = mSource,
): string {
  switch (installation?.phase) {
    case "downloading": {
      const downloaded = inMegabytes(installation.downloadedBytes, format);
      return resolve(
        installation.totalBytes === null
          ? msg`Downloading ${{ downloaded }} MB.`
          : msg`Downloading ${{ downloaded }} of ${{ total: inMegabytes(installation.totalBytes, format) }} MB.`,
      );
    }
    case "extracting":
      return resolve(msg("Installing Codex."));
    case "verifying":
      return resolve(msg("Checking Codex."));
  }
  const version = installation?.installedVersion;
  if (version == null) {
    return installation?.message ?? resolve(msg("X Code downloads and manages Codex for you."));
  }
  return resolve(
    installation?.source === "local"
      ? msg`Using your installed Codex · v${{ version }}.`
      : msg`Managed by X Code · v${{ version }}.`,
  );
}

/** Whether a harness's page has anything to say about a program X Code downloads for it. */
export const hasManagedProgram = (
  harness: Pick<ServerHarness, "driver" | "setup"> | undefined,
  config: unknown,
): boolean =>
  harness?.setup !== undefined &&
  (harness.driver === "antigravity" ||
    (harness.driver === "codex" && readCodexSetupMode(config) === "managed"));

export interface HarnessProgram {
  readonly name: string;
  /** Null once it is installed and there is nothing to do about it. */
  readonly status: string | null;
  readonly running: HarnessRuntimeState["running"];
  readonly problem: string | null;
  readonly notes: ReadonlyArray<string>;
  /** Installs, replaces or updates it. */
  readonly action: string | null;
  readonly canRemove: boolean;
}

/**
 * The program section of a harness's page. Null while signing in offers the install, and what the
 * page already offers as a version update isn't offered a second time.
 */
export function harnessProgram(
  harness: ServerHarness,
  config: unknown,
  installation: HarnessInstallState | null,
  { enabled, updateOffered }: { readonly enabled: boolean; readonly updateOffered: boolean },
  format: Intl.NumberFormat,
  resolve: M = mSource,
): HarnessProgram | null {
  if (!hasManagedProgram(harness, config)) return null;
  const name = harnessClients.get(harness.driver)?.label ?? String(harness.driver);
  const signInInstalls = harnessNeedsInstall(harness);
  if (harness.driver === "codex") {
    if (!harness.installed) return null;
    const active = installation !== null && isHarnessInstallActive(installation);
    return {
      name,
      status:
        installation === null
          ? resolve(msg("Checking Codex."))
          : managedCodexStatus(
              // The environment reads a CLI of the user's own again when it checks the harness, but
              // not for its installation state.
              installation.source === "local" && harness.version
                ? { ...installation, installedVersion: harness.version }
                : installation,
              format,
              resolve,
            ),
      running: active
        ? { percent: downloadPercent(installation), operationId: installation.operationId }
        : null,
      problem: installation?.phase === "failed" ? installation.message : null,
      notes: [],
      action:
        !active && !updateOffered && managedCodexUpdateAvailable(installation)
          ? resolve(msg("Update Codex"))
          : null,
      canRemove: false,
    };
  }
  const customBinary = readHarnessConfigString(config, "binaryPath").trim() !== "";
  const runtime = harnessRuntimeState(
    harness,
    installation,
    { name, enabled, customBinary, managedRuntime: true },
    format,
    resolve,
  );
  const installerNote =
    runtime.install === null ? null : vendorInstallerNote(harness, installation);
  // A download that broke halfway can still be cleared away while signing in offers a new one.
  if (signInInstalls && !runtime.canRemove) return null;
  return {
    name,
    status:
      runtime.installed && runtime.running === null && !runtime.install?.isUpdate
        ? null
        : runtime.status,
    running: signInInstalls ? null : runtime.running,
    problem: runtime.failed && !signInInstalls ? runtime.message : null,
    notes: customBinary
      ? [resolve(msg("Uses the custom command below."))]
      : installerNote !== null && !signInInstalls
        ? [resolve(installerNote)]
        : !runtime.installed && harness.setup?.canInstall !== true
          ? [resolve(msg("X Code can't install it here."))]
          : [],
    action:
      runtime.install === null || signInInstalls || (runtime.install.isUpdate && updateOffered)
        ? null
        : runtime.install.label,
    canRemove: runtime.canRemove,
  };
}
