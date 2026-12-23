import type { OrchestrationV2HarnessCapabilities, RuntimeMode } from "@xcode/contracts";
import { AcpHarnessCapabilities } from "@xcode/harness-acp/server/capabilities";

/**
 * Kiro's agent session option. Kiro V3 offers its agents (the bundled ones,
 * `~/.kiro/agents`, and the workspace's `.kiro/agents`) as the choices of its
 * `mode` select, and the thread's choice is stored under the same id.
 */
export const KIRO_AGENT_CONFIG_ID = "mode";

/**
 * Kiro offers two permission postures, Supervised and Autopilot, which X's
 * Supervised and Full access select. Any other mode runs Supervised.
 */
export const KIRO_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export const KiroHarnessCapabilities = {
  ...AcpHarnessCapabilities,
  sessions: {
    ...AcpHarnessCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  // Kiro 2.27 and later fork at a turn's prompt (`_meta.kiro.messageId`); see kiroForkFromTurn.
  threads: {
    ...AcpHarnessCapabilities.threads,
    canForkThread: true,
    canForkFromTurn: true,
  },
  // `_session/steer` waits for the running tool, then Kiro reads the message at its next step.
  turns: {
    ...AcpHarnessCapabilities.turns,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    // `_session/steer` takes a string, so a message with images restarts the turn.
    activeSteeringAcceptsAttachments: false,
  },
  tools: {
    ...AcpHarnessCapabilities.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpHarnessCapabilities.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2HarnessCapabilities;
