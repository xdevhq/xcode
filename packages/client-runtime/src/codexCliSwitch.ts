import {
  type HarnessInstanceConfig,
  type HarnessInstanceId,
  isHarnessAvailable,
  isManagedSettingPath,
  type ManagedPolicySummary,
  type ServerHarness,
} from "@xcode/contracts";
import { type M, mSource, msg } from "gt-i18n";

import {
  harnessInstanceName,
  managedInstanceLocks,
  readCodexSetupMode,
  readHarnessConfigText,
} from "./harnessInstanceSettings.ts";

/**
 * Moving a Codex instance from its ChatGPT connection, where X Code runs its own Codex, to the
 * Codex CLI and that CLI's sign-in, and back.
 */

const configOf = (instance: HarnessInstanceConfig): Readonly<Record<string, unknown>> =>
  instance.config !== null && typeof instance.config === "object"
    ? (instance.config as Record<string, unknown>)
    : {};

const isChatGptConnection = (instance: HarnessInstanceConfig): boolean =>
  instance.driver === "codex" && readCodexSetupMode(instance.config) === "managed";

/**
 * The instance on the Codex CLI, in the folders it already uses. Null on an older server, which
 * doesn't report them: another account would then take over the sign-in of the default Codex and of
 * the user's terminal.
 */
function withCodexCli(
  instance: HarnessInstanceConfig,
  harness: ServerHarness,
): HarnessInstanceConfig | null {
  const config = configOf(instance);
  const paths = harness.runtimePaths;
  if (paths === undefined) return null;
  // The CLI follows CODEX_HOME where the ChatGPT connection does not, so both folders are written.
  const homePath = readHarnessConfigText(config, "homePath") ?? paths.homePath;
  const shadowHomePath = readHarnessConfigText(config, "shadowHomePath") ?? paths.shadowHomePath;
  return {
    ...instance,
    config: {
      ...config,
      setupMode: "existing",
      switchedFromChatGpt: true,
      homePath,
      ...(shadowHomePath === null ? {} : { shadowHomePath }),
    },
  };
}

function withChatGptConnection(instance: HarnessInstanceConfig): HarnessInstanceConfig {
  const { switchedFromChatGpt: _, ...config } = configOf(instance);
  return { ...instance, config: { ...config, setupMode: "managed" } };
}

interface SwitchInput {
  readonly instanceId: HarnessInstanceId;
  readonly instance: HarnessInstanceConfig;
  readonly harness: ServerHarness | undefined;
  readonly policy: ManagedPolicySummary | undefined;
}

const SWITCHED_FIELDS = ["setupMode", "homePath", "shadowHomePath"] as const;

function policyRefuses({ instanceId, instance, policy }: SwitchInput, next: HarnessInstanceConfig) {
  if (policy === undefined) return false;
  if (isManagedSettingPath(policy, `harnessInstances.${instanceId}`)) return true;
  const locked = managedInstanceLocks(policy, instance.driver)?.configKeys;
  return SWITCHED_FIELDS.some(
    (field) => locked?.has(field) && configOf(instance)[field] !== configOf(next)[field],
  );
}

/**
 * What a ChatGPT connection can do about the Codex CLI. Null for every other instance, and where
 * its status or a managed policy leaves the user nothing to do.
 */
export function codexCliSwitch(
  input: SwitchInput,
):
  | { readonly kind: "ready"; readonly next: HarnessInstanceConfig }
  | { readonly kind: "updateServer" }
  | null {
  const { instance, harness } = input;
  if (!isChatGptConnection(instance) || harness === undefined || !isHarnessAvailable(harness)) {
    return null;
  }
  const next = withCodexCli(instance, harness);
  if (next === null) return { kind: "updateServer" };
  return policyRefuses(input, next) ? null : { kind: "ready", next };
}

/** The way back for an instance that was switched. Null when it was not, or a policy holds it. */
export function chatGptSwitchBack(input: SwitchInput): HarnessInstanceConfig | null {
  const { instance } = input;
  if (configOf(instance).switchedFromChatGpt !== true || isChatGptConnection(instance)) return null;
  const next = withChatGptConnection(instance);
  return policyRefuses(input, next) ? null : next;
}

export interface CodexSwitchOffer {
  readonly title: string;
  readonly description: string;
  /** Null where the server has to be updated first. */
  readonly action: {
    readonly label: string;
    readonly next: HarnessInstanceConfig;
    readonly question: string;
    readonly consequence: string;
  } | null;
}

const THREADS_STOP = msg(
  "Threads running now stop. Thread history is kept, and Codex continues each thread from a summary.",
);

/** What a Codex instance's settings offer: the CLI for a ChatGPT connection, or the way back. */
export function describeCodexSwitch(
  input: SwitchInput,
  /** The label of the environment the instance is on. */
  environment: string,
  resolve: M = mSource,
): CodexSwitchOffer | null {
  const name = harnessInstanceName(input.instance);
  const back = chatGptSwitchBack(input);
  if (back !== null) {
    return {
      title: resolve(msg("ChatGPT connection")),
      description: resolve(
        msg("Switch back if the Codex CLI sign-in fails or uses the wrong account."),
      ),
      action: {
        label: resolve(msg("Switch back")),
        next: back,
        question: resolve(msg`Switch ${{ harness: name }} back to the ChatGPT connection?`),
        consequence: resolve(THREADS_STOP),
      },
    };
  }
  const offer = codexCliSwitch(input);
  if (offer === null) return null;
  const title = "Codex CLI";
  if (offer.kind === "updateServer") {
    return {
      title,
      description: resolve(msg("Update X Code on this environment to switch to the Codex CLI.")),
      action: null,
    };
  }
  const email = input.harness?.auth.email?.trim();
  return {
    title,
    description: resolve(
      msg(
        "Uses the CLI's own sign-in, with the same ChatGPT plan. Adds faster speeds, image generation and usage limits.",
      ),
    ),
    action: {
      label: resolve(msg({ context: "verb, changes how Codex signs in" })`Switch`),
      next: offer.next,
      question: resolve(msg`Switch ${{ harness: name }} to the Codex CLI?`),
      consequence: [
        resolve(THREADS_STOP),
        resolve(
          email
            ? msg`Codex will use the Codex CLI sign-in on ${{ environment }}, which may not be ${{ email }} or may be an API key. Check the account after switching.`
            : msg`Codex will use the Codex CLI sign-in on ${{ environment }}, which may be a different account or an API key. Check the account after switching.`,
        ),
        resolve(msg("You can switch back from this page.")),
      ].join("\n\n"),
    },
  };
}
