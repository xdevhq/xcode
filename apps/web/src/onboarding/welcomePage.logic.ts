import {
  isHarnessAvailable,
  type HarnessInstanceConfig,
  HarnessDriverKind,
  type HarnessInstanceId,
  resolveProjectHarnessInstanceEnabled,
  type ServerHarness,
  type ServerSettings,
} from "@xcode/contracts";

import { getOnboardingHarnessState } from "./harnessReadiness.logic";

type ComputerSettings = Pick<ServerSettings, "harnessInstances" | "projectSettingsOverrides">;

// Ready agents first, then ones that need a sign-in or a look. Never ranked by vendor.
const FOUND_ORDER = { ready: 0, signIn: 1, attention: 2 } as const;
type FoundState = keyof typeof FOUND_ORDER;

const isFoundState = (state: string): state is FoundState => state in FOUND_ORDER;

const ACP_REGISTRY_DRIVER = HarnessDriverKind.make("acpRegistry");

/**
 * An agent's state for new threads on this computer. The server also lists agents that only some
 * projects turn on, lists an agent it could not load as off, which Turn on cannot fix, and can pass
 * a CLI whose version it knows is broken.
 */
export function welcomeAgentState(
  harness: ServerHarness,
  settings: ComputerSettings | null | undefined,
) {
  if (!isHarnessAvailable(harness)) return "attention";
  if (settings && !resolveProjectHarnessInstanceEnabled(settings, null, harness.instanceId)) {
    return "disabled";
  }
  const state = getOnboardingHarnessState(harness);
  if (state === "ready" && harness.compatibilityAdvisory?.status === "broken") return "attention";
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  return state === "checking" && harness.driver === ACP_REGISTRY_DRIVER ? "attention" : state;
}

/**
 * Splits a computer's allowed providers into agents already on it and agents the user can add.
 * Order inside each group is by state, then by the name the user sees. Agents still being
 * checked are listed with the ones to add, so a slow check never drops an agent.
 */
export function groupWelcomeAgents(
  harnesses: ReadonlyArray<ServerHarness> | null | undefined,
  settings: ComputerSettings | null | undefined,
  nameOf: (harness: ServerHarness) => string,
  isAllowed: (harness: ServerHarness) => boolean,
) {
  const found: Array<{ readonly harness: ServerHarness; readonly state: FoundState }> = [];
  const available: ServerHarness[] = [];
  let checking = harnesses == null;
  let readyCount = 0;
  for (const harness of harnesses ?? []) {
    if (!isAllowed(harness)) continue;
    const state = welcomeAgentState(harness, settings);
    if (state === "ready") readyCount += 1;
    if (state === "checking") checking = true;
    if (isFoundState(state)) found.push({ harness, state });
    else available.push(harness);
  }
  const byName = (a: ServerHarness, b: ServerHarness) => nameOf(a).localeCompare(nameOf(b));
  found.sort((a, b) => FOUND_ORDER[a.state] - FOUND_ORDER[b.state] || byName(a.harness, b.harness));
  available.sort(byName);
  return { checking, readyCount, found: found.map((entry) => entry.harness), available };
}

/** Older settings can also keep `enabled: false` inside `config`, which still turns the agent off. */
export function turnedOnInstance(instance: HarnessInstanceConfig): HarnessInstanceConfig {
  const { config } = instance;
  const configOff =
    typeof config === "object" &&
    config !== null &&
    "enabled" in config &&
    config.enabled === false;
  return {
    ...instance,
    enabled: true,
    ...(configOff ? { config: { ...config, enabled: true } } : {}),
  };
}

/** A CLI the server knows is too old or otherwise broken for X Code; Settings updates it. */
export function isBrokenVersion(harness: ServerHarness) {
  return harness.installed && harness.compatibilityAdvisory?.status === "broken";
}

/**
 * What "Use existing CLI" does next for Codex: wait for the CLI's own check, open its terminal,
 * or stop. Only the ChatGPT sign-in runtime reports `setup.canAuthenticate`.
 */
export function cliTerminalStep(
  harness: ServerHarness,
  settings: ComputerSettings | null | undefined,
) {
  if (harness.setup?.canAuthenticate === true) return "wait";
  const state = welcomeAgentState(harness, settings);
  if (state === "checking") return "wait";
  // A broken version is updated from its row, and an installed, signed-in CLI needs no terminal.
  if (isBrokenVersion(harness)) return "done";
  if (harness.installed && harness.auth.status === "authenticated") return "done";
  // The terminal shows the command first, so it also helps a CLI whose check failed.
  const fixable =
    state === "install" ||
    state === "signIn" ||
    (state === "attention" && isHarnessAvailable(harness));
  return fixable ? "open" : "done";
}

/**
 * Whether Codex's row opens its setup card, which offers ChatGPT sign-in or the CLI. A signed-in
 * or broken Codex gets its plain row action instead, since the card has nothing left for it.
 */
export function codexNeedsSetup(
  harness: ServerHarness,
  settings: ComputerSettings | null | undefined,
) {
  if (
    harness.driver !== "codex" ||
    harness.auth.status === "authenticated" ||
    isBrokenVersion(harness)
  ) {
    return false;
  }
  const state = welcomeAgentState(harness, settings);
  return (
    state === "install" ||
    state === "signIn" ||
    (state === "attention" && isHarnessAvailable(harness))
  );
}

/**
 * The Codex instance the setup card shows, or null when the card is closed. A rebuild briefly
 * drops an instance from the list, so the card keeps its last status meanwhile instead of
 * unmounting and losing a sign-in in progress.
 */
export function codexCardHarness(input: {
  readonly harnesses: ReadonlyArray<ServerHarness> | null | undefined;
  readonly instanceId: HarnessInstanceId | null;
  readonly last: ServerHarness | null;
  readonly settings: ComputerSettings | null | undefined;
}) {
  if (input.instanceId === null) return null;
  const harness =
    input.harnesses?.find((candidate) => candidate.instanceId === input.instanceId) ??
    (input.last?.instanceId === input.instanceId ? input.last : undefined);
  if (harness === undefined) return null;
  const open =
    codexNeedsSetup(harness, input.settings) ||
    welcomeAgentState(harness, input.settings) === "checking";
  return open ? harness : null;
}
