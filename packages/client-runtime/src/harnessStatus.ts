import { isHarnessAvailable, type ServerHarness } from "@xcode/contracts";
import { mSource, msg, type M } from "gt-i18n";
import { isHarnessCheckPending } from "./state/harnessInstanceDisplay.ts";
import { harnessClients } from "./harnessClients.ts";

export type HarnessStatusKey = "disabled" | "error" | "neutral" | "ready" | "warning";

/** The server names a custom endpoint in English; other auth labels are product or plan names. */
function harnessAuthLabel(
  { auth, driver }: Pick<ServerHarness, "auth" | "driver">,
  resolve: M = mSource,
): string | undefined {
  if (auth.type === "customEndpoint") return resolve(msg("Custom API endpoint"));
  // "Grok Build account" says no more than that it is signed in.
  if (auth.label === `${harnessClients.get(driver)?.label} account`) return undefined;
  // "ChatGPT Pro 200 Subscription" names a plan without its last word; "Claude Subscription" doesn't.
  if (auth.label) return auth.label.replace(/^(\S+ \S.*) Subscription$/, "$1");
  // Some harnesses only repeat their own name, such as "pi".
  return auth.type === driver ? undefined : auth.type;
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
  if (harness && !isHarnessAvailable(harness)) return "error";
  if (harness && isAntigravitySignInUnchecked(harness)) return "neutral";
  return harness?.status ?? "warning";
}

/** The color of an instance's status dot under its effective switch. */
export function harnessStatusTone(
  harness: ServerHarness | undefined,
  enabled: boolean,
): "success" | "warning" | "danger" | "muted" {
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  if (
    !enabled ||
    harness === undefined ||
    (harness.driver !== "acpRegistry" && isHarnessCheckPending(harness))
  ) {
    return "muted";
  }
  switch (getHarnessStatusKey({ ...harness, enabled })) {
    case "ready":
      return "success";
    case "warning":
      return "warning";
    case "error":
      // Not set up yet is a step to take, not a failure.
      return !harness.installed || harness.auth.status === "unauthenticated" ? "warning" : "danger";
    case "disabled":
    case "neutral":
      return "muted";
  }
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
  if (harness.enabled && !isHarnessAvailable(harness)) {
    return {
      headline: resolve(msg({ context: "harness status" })`Unavailable`),
      detail: harness.unavailableReason ?? harness.message ?? null,
    };
  }
  // Off on the device, but on for the selected project: nothing has checked it.
  if (harness.enabled && harness.status === "disabled") {
    return { headline: resolve(msg("Not checked yet")), detail: null };
  }
  if (!harness.enabled) {
    return {
      headline: resolve(msg({ context: "setting state" })`Off`),
      detail: harness.message ?? resolve(msg("Turn this harness on to use it in new threads.")),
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
      headline: resolve(msg("Not installed")),
      detail: harness.message ?? resolve(msg("This harness's command-line tool wasn't found.")),
    };
  }
  if (harness.auth.status === "unauthenticated") {
    const authLabel = harnessAuthLabel(harness, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Not signed in · ${{ method: authLabel }}`)
        : resolve(msg("Not signed in")),
      detail: harness.message ?? null,
    };
  }
  if (isAntigravitySignInUnchecked(harness)) {
    return {
      headline: resolve(msg("Sign-in not checked")),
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
    const authLabel = harnessAuthLabel(harness, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Signed in · ${{ method: authLabel }}`)
        : resolve(msg("Signed in")),
      detail: harness.message ?? null,
      account: authLabel,
    };
  }
  return {
    headline: resolve(msg({ context: "a harness that can be used" })`Ready`),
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
    : { headline: resolve(msg({ context: "setting state" })`Off`), detail: null };
}

/** The version a harness runs. One not installed may still name the version X Code would install. */
export const installedHarnessVersion = (harness: ServerHarness | undefined) =>
  harness?.installed === true ? getHarnessVersionLabel(harness.version) : null;

export function getHarnessVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}
