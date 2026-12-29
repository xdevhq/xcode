import type {
  ServerHarness,
  ServerHarnessCompatibilityAdvisory,
  ServerHarnessVersionAdvisory,
} from "@xcode/contracts";
import { type M, mSource, msg } from "gt-i18n";
import { getHarnessVersionLabel } from "./harnessStatus.ts";

const COMPATIBILITY_TITLES = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
} as const;

export interface HarnessVersionAdvisory {
  readonly title: string;
  readonly detail: string | null;
  /** Updates it by hand, where X Code knows the command. */
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  /** The version X Code recommends when the latest isn't the one to install. */
  readonly targetVersion: string | null;
  /** It says the lookup failed, not that there is an update. */
  readonly checkFailed?: true;
}

/** The last lookup failed, and there is no usable update known from before to offer instead. */
export const harnessUpdateCheckFailed = (
  advisory: ServerHarnessVersionAdvisory | undefined,
  compatibility: ServerHarnessCompatibilityAdvisory | undefined,
): boolean =>
  advisory?.checkFailed === true &&
  (advisory.status !== "behind_latest" ||
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported");

export function getHarnessVersionAdvisoryPresentation(
  advisory: ServerHarnessVersionAdvisory | undefined,
  compatibility?: ServerHarnessCompatibilityAdvisory | undefined,
  showCompatibility = true,
  resolve: M = mSource,
): HarnessVersionAdvisory | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getHarnessVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    const isAlreadyLatest = advisory?.status === "current";
    return {
      title: resolve(COMPATIBILITY_TITLES[compatibility.status]),
      detail:
        compatibility.message ??
        (recommendation
          ? resolve(msg`Use ${{ version: recommendation }} for full support.`)
          : resolve(msg("Update for full support."))),
      updateCommand:
        targetVersion || latestIsIncompatible || isAlreadyLatest
          ? null
          : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (harnessUpdateCheckFailed(advisory, compatibility)) {
    return {
      title: resolve(msg("Could not check for updates")),
      detail: resolve(
        msg("This machine could not look up the latest version. A newer one may be out."),
      ),
      updateCommand: null,
      emphasis: "normal",
      targetVersion: null,
      checkFailed: true,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }
  const current = getHarnessVersionLabel(advisory.currentVersion);
  const latest = getHarnessVersionLabel(advisory.latestVersion);
  return {
    title: resolve(msg("Update available")),
    // The server's own text only says more where X Code can't run the update.
    detail:
      advisory.canUpdate === true && current && latest
        ? `${current} → ${latest}`
        : (advisory.message ?? latest),
    updateCommand: advisory.updateCommand,
    emphasis: "normal",
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

function getHarnessReinstallCommand(harness: ServerHarness): string | null {
  const advisory = harness.versionAdvisory;
  if (
    !harness.installed ||
    harness.status !== "error" ||
    harness.version ||
    !harness.message?.includes(MISSING_PLATFORM_PACKAGE) ||
    harness.compatibilityAdvisory?.latestVersionStatus === "broken" ||
    harness.compatibilityAdvisory?.latestVersionStatus === "unsupported" ||
    advisory?.canUpdate !== true ||
    !advisory.updateCommand
  ) {
    return null;
  }
  return advisory.updateCommand;
}

// Only OpenCode reports an installed CLI apart from a running external server.
export function getHarnessRestartNotice(
  harness: Pick<ServerHarness, "version" | "installedVersion" | "updateState">,
): string | null {
  return harness.updateState?.status === "succeeded" &&
    harness.installedVersion != null &&
    harness.version != null &&
    harness.installedVersion !== harness.version
    ? harness.updateState.message
    : null;
}

export function isHarnessUpdateActive(harness: Pick<ServerHarness, "updateState">): boolean {
  return harness.updateState?.status === "queued" || harness.updateState?.status === "running";
}

/** Whether X Code can move the harness to its latest version itself. */
export const canUpdateHarness = (harness: ServerHarness): boolean =>
  harness.enabled &&
  harness.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
  harness.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
  harness.versionAdvisory?.status === "behind_latest" &&
  harness.versionAdvisory.canUpdate === true;

export interface HarnessVersionState {
  /** Null while there is nothing to say about the installed version. */
  readonly advisory: HarnessVersionAdvisory | null;
  readonly isReinstall: boolean;
  readonly isUpdating: boolean;
  readonly progress: string | null;
  /** Why the last update did not finish. */
  readonly problem: string | null;
  /** Said after an update that a running server has not picked up. */
  readonly restartNotice: string | null;
  /** Null when X Code can't change this install itself; the command may still be known. */
  readonly run: { readonly label: string; readonly targetVersion?: string } | null;
}

export const hasHarnessCompatibilityWarning = (harness: ServerHarness | undefined): boolean => {
  const status = harness?.compatibilityAdvisory?.status;
  return status === "graceful" || status === "unsupported" || status === "broken";
};

/** What a harness's page says about its version, and what it can do about it. */
export function harnessVersionState(
  harness: ServerHarness | undefined,
  {
    enabled,
    dispatching,
  }: {
    /** On in the scope the page shows; a harness that is off isn't judged. */
    readonly enabled: boolean;
    /** This client asked for an update whose answer is still out. */
    readonly dispatching: boolean;
  },
  resolve: M = mSource,
): HarnessVersionState {
  const isUpdating = dispatching || (harness !== undefined && isHarnessUpdateActive(harness));
  const updateState = harness?.updateState;
  const update = getHarnessVersionAdvisoryPresentation(
    harness?.versionAdvisory,
    harness?.compatibilityAdvisory,
    enabled,
    resolve,
  );
  const reinstallCommand =
    enabled && update === null && harness !== undefined
      ? getHarnessReinstallCommand(harness)
      : null;
  const isReinstall = reinstallCommand !== null;
  const advisory: HarnessVersionAdvisory | null =
    update ??
    (isReinstall
      ? {
          title: resolve(msg("Reinstall needed")),
          detail: resolve(
            msg("This installation is missing files it needs to start. Reinstall it to fix it."),
          ),
          updateCommand: reinstallCommand,
          emphasis: "strong",
          targetVersion: null,
        }
      : null);
  const targetVersion = advisory?.targetVersion ?? null;
  const runnable =
    advisory !== null &&
    harness !== undefined &&
    (targetVersion !== null
      ? Boolean(harness.compatibilityAdvisory?.message) &&
        harness.versionAdvisory?.canInstallVersion === true
      : isReinstall || canUpdateHarness(harness));
  const progress = isUpdating
    ? ((updateState?.status === "queued" || updateState?.status === "running"
        ? updateState.message
        : null) ?? resolve(msg("Starting update")))
    : null;
  return {
    advisory,
    isReinstall,
    isUpdating,
    progress,
    problem:
      !isUpdating && (updateState?.status === "failed" || updateState?.status === "unchanged")
        ? updateState.message
        : null,
    restartNotice:
      enabled && !isUpdating && harness !== undefined ? getHarnessRestartNotice(harness) : null,
    run: !runnable
      ? null
      : targetVersion !== null
        ? {
            label: resolve(msg`Install ${{ version: getHarnessVersionLabel(targetVersion) }}`),
            targetVersion,
          }
        : { label: isReinstall ? resolve(msg("Reinstall")) : resolve(msg("Update now")) },
  };
}
