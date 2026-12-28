import { isHarnessAvailable, type ServerHarness } from "@xcode/contracts";
import { mSource, msg, type M } from "gt-i18n";

import { isHarnessCheckPending } from "./state/harnessInstanceDisplay.ts";

export type HarnessStatusKey = "disabled" | "error" | "neutral" | "ready" | "warning";

/** The server names a custom endpoint in English; other auth labels are product or plan names. */
export function harnessAuthLabel(
  auth: Pick<ServerHarness["auth"], "label" | "type">,
  resolve: M = mSource,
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

export function getHarnessSummary(harness: ServerHarness | undefined, resolve: M = mSource) {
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
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  if (
    isHarnessAvailable(harness) &&
    harness.driver !== "acpRegistry" &&
    isHarnessCheckPending(harness)
  ) {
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

/** An instance's status under its effective switch, which a project override can move off the snapshot's. */
export function getHarnessInstanceSummary(
  harness: ServerHarness | undefined,
  enabled: boolean,
  resolve: M = mSource,
) {
  return enabled
    ? getHarnessSummary(harness && { ...harness, enabled }, resolve)
    : { headline: resolve(msg({ context: "harness status" })`Disabled`), detail: null };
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
