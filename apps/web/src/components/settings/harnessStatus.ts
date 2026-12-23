import type {
  ServerHarness,
  ServerHarnessVersionAdvisory,
  ServerHarnessCompatibilityAdvisory,
} from "@xcode/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { welcomeAgentState } from "../../onboarding/welcomePage.logic";

export const HARNESS_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/50",
  },
  error: {
    dot: "bg-destructive",
  },
  neutral: {
    dot: "bg-muted-foreground",
  },
  ready: {
    dot: "bg-success",
  },
  warning: {
    dot: "bg-warning",
  },
} as const;

export type HarnessStatusKey = keyof typeof HARNESS_STATUS_STYLES;

/** The server names a custom endpoint in English; other auth labels are product or plan names. */
export function harnessAuthLabel(
  auth: Pick<ServerHarness["auth"], "label" | "type">,
  resolve: MessageResolver = mSource,
): string | undefined {
  if (auth.type === "customEndpoint") return resolve(msg("Custom API endpoint"));
  return auth.label ?? auth.type;
}

// Antigravity's local health check verifies installation, not Google sign-in.
// API-key and Agent Platform warnings still need attention.
function isAntigravitySignInUnchecked(harness: ServerHarness): boolean {
  return (
    harness.driver === "antigravity" &&
    harness.installed &&
    harness.status === "warning" &&
    harness.auth.status === "unknown" &&
    (harness.auth.type === undefined ||
      harness.auth.type === "oauth-personal" ||
      harness.auth.type === "oauth-business")
  );
}

export function getHarnessStatusKey(harness: ServerHarness | undefined): HarnessStatusKey {
  if (harness && !harness.enabled) return "disabled";
  if (harness && isAntigravitySignInUnchecked(harness)) return "neutral";
  return harness?.status ?? "warning";
}

export function getHarnessSummary(
  harness: ServerHarness | undefined,
  resolve: MessageResolver = mSource,
) {
  if (!harness) {
    return {
      headline: resolve(msg("Checking harness status")),
      detail: resolve(
        msg("Waiting for the server to report installation and authentication details."),
      ),
    };
  }
  if (!harness.enabled || harness.status === "disabled") {
    return {
      headline: resolve(msg({ context: "harness status" })`Disabled`),
      detail:
        harness.message ??
        resolve(msg("This harness is installed but disabled for new sessions in X Code.")),
    };
  }
  if (welcomeAgentState(harness, null) === "checking") {
    return {
      headline: resolve(msg("Checking harness status")),
      detail: harness.message ?? null,
    };
  }
  if (!harness.installed) {
    return {
      headline: resolve(msg({ context: "harness status, CLI is missing" })`Not found`),
      detail: harness.message ?? resolve(msg("CLI not detected on PATH.")),
    };
  }
  if (harness.auth.status === "unauthenticated") {
    const authLabel = harnessAuthLabel(harness.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Not authenticated · ${{ method: authLabel }}`)
        : resolve(msg("Not authenticated")),
      detail: harness.message ?? null,
    };
  }
  if (isAntigravitySignInUnchecked(harness)) {
    return {
      headline: resolve(msg("Installed · Sign-in not checked")),
      detail: harness.message ?? null,
    };
  }
  if (harness.status === "warning") {
    return {
      headline: resolve(msg("Needs attention")),
      detail:
        harness.message ??
        resolve(msg("The harness is installed, but the server could not fully verify it.")),
    };
  }
  if (harness.status === "error") {
    return {
      headline: resolve(msg({ context: "harness status" })`Unavailable`),
      detail: harness.message ?? resolve(msg("The harness failed its startup checks.")),
    };
  }
  if (harness.auth.status === "authenticated") {
    const authLabel = harnessAuthLabel(harness.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Authenticated · ${{ method: authLabel }}`)
        : resolve(msg("Authenticated")),
      detail: harness.message ?? null,
    };
  }
  return {
    headline: resolve(msg({ context: "harness status" })`Available`),
    detail: harness.message ?? null,
  };
}

export function getHarnessVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}

const COMPATIBILITY_TITLES = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
} as const;

export function getHarnessVersionAdvisoryPresentation(
  advisory: ServerHarnessVersionAdvisory | undefined,
  compatibility?: ServerHarnessCompatibilityAdvisory | undefined,
  showCompatibility = true,
  resolve: MessageResolver = mSource,
): {
  readonly title: string;
  readonly detail: string;
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  readonly targetVersion: string | null;
} | null {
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
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }

  const version = advisory.latestVersion;
  const versionLabel = getHarnessVersionLabel(version);

  return {
    title: resolve(msg("Update available")),
    detail:
      advisory.message ??
      (versionLabel
        ? resolve(msg`Update available: install ${{ version: versionLabel }}.`)
        : resolve(msg("Update available: install the latest harness version."))),
    updateCommand: advisory.updateCommand,
    emphasis: "normal" as const,
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

export function getHarnessReinstallCommand(harness: ServerHarness | undefined) {
  const advisory = harness?.versionAdvisory;
  if (
    !harness?.installed ||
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
