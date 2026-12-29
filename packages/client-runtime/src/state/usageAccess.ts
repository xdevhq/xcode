import {
  AuthDiagnosticsReadScope,
  sessionGrantsScope,
  type ServerConfig,
  type SessionGrantInput,
  type UsageAccessRequest,
  type UsageSummary,
  type EnvironmentId,
  type HarnessDriverKind,
  type HarnessInstanceConfig,
  type HarnessInstanceId,
  withHarnessUsageAccess,
  type ServerHarness,
} from "@xcode/contracts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { resolveHarnessInstanceDisplayName } from "./harnessInstanceDisplay.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

export function resolveUsageAccess(
  input: {
    readonly connectionPhase: EnvironmentConnectionPhase;
    readonly session: SessionGrantInput | null;
    readonly hasSessionError: boolean;
  },
  resolve: M = mSource,
) {
  if (input.hasSessionError) {
    return {
      canReadDiagnostics: false,
      isPending: false,
      error: resolve(msg("Could not check this connection's access to diagnostics and usage.")),
    };
  }
  if (input.session === null) {
    // An unprepared offline connection cannot finish its session check. Keep
    // it out of pending totals until the connection starts another attempt.
    const isPending =
      input.connectionPhase === "connected" ||
      input.connectionPhase === "connecting" ||
      input.connectionPhase === "reconnecting";
    return {
      canReadDiagnostics: false,
      isPending,
      error: isPending ? null : resolve(msg("This environment is not connected.")),
    };
  }
  const canReadDiagnostics = sessionGrantsScope(input.session, AuthDiagnosticsReadScope);
  return {
    canReadDiagnostics,
    isPending: false,
    error: canReadDiagnostics
      ? null
      : resolve(msg("This connection does not have access to diagnostics and usage.")),
  };
}

/**
 * The agents a session can still answer for. A summary lists who was unanswered when its scan
 * began, and a first scan can run long, so it is checked against the live settings.
 */
export function unansweredUsageAccessRequests(input: {
  readonly canAnswer: boolean;
  readonly summary: Pick<UsageSummary, "accessRequests"> | null;
  /** Null until the environment's settings and provider list have loaded. */
  readonly config: Pick<ServerConfig, "settings" | "harnesses"> | null;
}): readonly UsageAccessRequest[] {
  const { config } = input;
  // An answer is saved by rewriting the instance from live settings, so nothing is asked before they load.
  if (!input.canAnswer || config === null) return [];
  return (input.summary?.accessRequests ?? []).filter(
    (request) =>
      config.settings.harnessInstances[request.instanceId]?.usageAccess === undefined &&
      // An agent removed or turned off since the scan must not be saved back into settings.
      config.harnesses.some(
        (harness) => harness.instanceId === request.instanceId && harness.enabled,
      ),
  );
}

/** What usage access lets X Code read for an agent, as the short note beside its switch. */
export function usageAccessReadsLabel(driver: string, resolve: M = mSource): string {
  switch (driver) {
    case "claudeAgent":
    case "grok":
    case "antigravity":
      return resolve(msg("Session history and sign-in"));
    case "opencode":
      return resolve(msg("Usage database and Go key"));
    case "cursor":
      return resolve(msg("Account usage from Grok Build"));
    default:
      return resolve(msg("Session history"));
  }
}

/** What showing an agent in Usage does, for its settings. Null for an agent whose usage it can't read. */
export function usageAccessReadsSentence(driver: string, resolve: M = mSource): string | null {
  switch (driver) {
    case "claudeAgent":
    case "grok":
    case "antigravity":
      return resolve(msg("Counts its session history, and uses its sign-in to check limits."));
    case "opencode":
      return resolve(msg("Counts its usage history, and uses its Go key to check limits."));
    case "cursor":
      return resolve(msg("Gets your usage and limits from Grok Build."));
    case "codex":
    case "pi":
    case "muse":
    case "omp":
      return resolve(msg("Counts its session history on your Usage page."));
    default:
      return null;
  }
}

/** One agent, on one environment, that waits for an answer. */
export interface UsageAccessPrompt {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
}

export const usageAccessPromptKey = ({ environmentId, instanceId }: UsageAccessPrompt): string =>
  `${environmentId}\0${instanceId}`;

/** One agent to ask about once, for every environment that waits for its answer. */
export interface UsageAccessAgent {
  readonly key: string;
  readonly driver: HarnessDriverKind;
  readonly name: string;
  readonly iconUrl: string | undefined;
  readonly prompts: readonly UsageAccessPrompt[];
}

export function usageAccessAgents(
  prompts: readonly UsageAccessPrompt[],
  harnessesByEnvironment: ReadonlyMap<EnvironmentId, readonly ServerHarness[]>,
): readonly UsageAccessAgent[] {
  const agents = new Map<string, UsageAccessAgent>();
  for (const prompt of prompts) {
    const { driver, environmentId, instanceId } = prompt;
    const harness = harnessesByEnvironment
      .get(environmentId)
      ?.find((candidate) => candidate.instanceId === instanceId);
    const name = resolveHarnessInstanceDisplayName(harness ?? { driver, instanceId });
    const key = `${driver}\0${name}`;
    const agent = agents.get(key);
    agents.set(key, {
      key,
      driver,
      name,
      iconUrl: agent?.iconUrl ?? harness?.iconUrl,
      prompts: [...(agent?.prompts ?? []), prompt],
    });
  }
  return [...agents.values()];
}

/**
 * What a declined agent is remembered by. Its instances keep it declined through a rename, and its
 * row keeps it declined when an environment joins or leaves while the question is open.
 */
export const usageAccessAgentKeys = ({ key, prompts }: UsageAccessAgent): readonly string[] => [
  key,
  ...prompts.map(usageAccessPromptKey),
];

/** Saves the answer for every agent asked about. Null once all are saved. */
export async function saveUsageAccess(
  prompts: readonly UsageAccessPrompt[],
  isAllowed: (prompt: UsageAccessPrompt) => boolean,
  readConfig: (environmentId: EnvironmentId) => Pick<ServerConfig, "settings"> | null,
  mutate: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly patch: Record<string, never>;
      readonly harnessInstanceMutation: {
        readonly operation: "upsert";
        readonly instanceId: HarnessInstanceId;
        readonly instance: HarnessInstanceConfig;
      };
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<{ readonly cause: unknown } | null> {
  const answers = prompts.map((prompt) => ({ prompt, config: readConfig(prompt.environmentId) }));
  // A save rewrites the instance from its saved settings, so it waits until they have loaded.
  if (answers.some(({ config }) => config === null)) return { cause: null };
  const results = await Promise.all(
    answers.map(({ prompt, config }) =>
      mutate({
        environmentId: prompt.environmentId,
        input: {
          patch: {},
          harnessInstanceMutation: {
            operation: "upsert",
            instanceId: prompt.instanceId,
            instance: withHarnessUsageAccess(
              config?.settings.harnessInstances[prompt.instanceId],
              prompt.driver,
              isAllowed(prompt) ? "allowed" : "denied",
            ),
          },
        },
      }),
    ),
  );
  for (const result of results) {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      return { cause: squashAtomCommandFailure(result) };
    }
  }
  return null;
}
