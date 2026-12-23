import {
  isHarnessAvailable,
  type HarnessInstanceConfig,
  HarnessDriverKind,
  HarnessInstanceId,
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
// Dev servers register this free agent (see HarnessInstanceRegistryHydration.ts). It is always
// ready, so it would tell a new machine it is set up; it waits under More agents instead.
const DEV_REPLAY_INSTANCE_ID = HarnessInstanceId.make("devReplay");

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

/** Claude Code, Codex, and Antigravity head the Welcome page in this order, whatever their state. */
const FIRST_CLASS_AGENT_DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;
export type FirstClassAgentDriver = (typeof FIRST_CLASS_AGENT_DRIVERS)[number];
export const isFirstClassAgentDriver = (driver: string): driver is FirstClassAgentDriver =>
  (FIRST_CLASS_AGENT_DRIVERS as ReadonlyArray<string>).includes(driver);

const firstClassAgents = (allowed: ReadonlyArray<ServerHarness>) =>
  FIRST_CLASS_AGENT_DRIVERS.flatMap((driver) => {
    const pick =
      allowed.find((harness) => harness.instanceId === driver && harness.driver === driver) ??
      allowed.find((harness) => harness.driver === driver);
    return pick === undefined ? [] : [pick];
  });

/**
 * Whether the Welcome page guides this instance's setup. It guides only the first-class rows, so
 * a second account of the same agent, such as `codex-work`, is set up in Settings instead.
 */
export const welcomeGuidesInstance = (
  allowed: ReadonlyArray<ServerHarness>,
  instanceId: HarnessInstanceId,
) => firstClassAgents(allowed).some((harness) => harness.instanceId === instanceId);

/**
 * Splits allowed harnesses into first-class agents (each driver's default instance, else its
 * first), other agents already on the computer, and agents to add. Other groups sort by state,
 * then name. Agents still being checked go with the ones to add, so a slow check drops none.
 * `readyCount` leaves out the dev-only replay agent, which goes with the ones to add.
 */
export function groupWelcomeAgents(
  harnesses: ReadonlyArray<ServerHarness> | null | undefined,
  settings: ComputerSettings | null | undefined,
  nameOf: (harness: ServerHarness) => string,
  isAllowed: (harness: ServerHarness) => boolean,
) {
  const found: Array<{ readonly harness: ServerHarness; readonly state: FoundState }> = [];
  const available: ServerHarness[] = [];
  const allowed = (harnesses ?? []).filter(isAllowed);
  const firstClass = firstClassAgents(allowed);
  let checking = harnesses == null;
  let readyCount = 0;
  for (const harness of allowed) {
    const state = welcomeAgentState(harness, settings);
    const devReplay = harness.instanceId === DEV_REPLAY_INSTANCE_ID;
    if (state === "ready" && !devReplay) readyCount += 1;
    if (state === "checking") checking = true;
    if (firstClass.includes(harness)) continue;
    if (isFoundState(state) && !devReplay) found.push({ harness, state });
    else available.push(harness);
  }
  const byName = (a: ServerHarness, b: ServerHarness) => nameOf(a).localeCompare(nameOf(b));
  found.sort((a, b) => FOUND_ORDER[a.state] - FOUND_ORDER[b.state] || byName(a.harness, b.harness));
  available.sort(byName);
  return {
    checking,
    readyCount,
    firstClass,
    found: found.map((entry) => entry.harness),
    available,
  };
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
