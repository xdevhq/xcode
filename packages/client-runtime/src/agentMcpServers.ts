import {
  mcpServerTransportSummary,
  type AgentMcpServer,
  type EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@xcode/contracts";
import { isAgentMcpServerOff, isXcodeMcpServer } from "@xcode/shared/agentTools";

import { writeAgentMcpServerOff } from "./state/server.ts";
import {
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  type McpServerFailure,
} from "./toolsSettings.ts";

/** One name in the agents' own configs, which is what gets switched off, and what went wrong. */
export interface AgentOwnMcpServer {
  readonly name: string;
  readonly icon: string | undefined;
  readonly command: boolean;
  /** Its addresses or commands: agents can use one name for different servers. */
  readonly addresses: ReadonlyArray<string>;
  /** The agents that load it, and in full with their files. */
  readonly from: string;
  readonly fromDetail: string;
  readonly on: boolean;
  readonly canSwitch: boolean;
  readonly failures: ReadonlyArray<McpServerFailure>;
}

/** Codex splits its settings' keys at dots, so there a name with one can't be switched. */
const canSwitchFor = (server: AgentMcpServer) =>
  server.sources.some(
    ({ driver }) => driver === "claudeAgent" || (driver === "codex" && !server.name.includes(".")),
  );

/**
 * The servers agents load by themselves, those with a problem first. One that is off or failed may
 * come from a place X Code doesn't read, such as a plugin.
 */
export function agentOwnMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  settings: ServerSettings,
  failures: ReadonlyArray<McpServerFailure>,
): ReadonlyArray<AgentOwnMcpServer> {
  const names = new Set([
    ...servers.map(({ name }) => name),
    ...settings.disabledAgentMcpServers.filter((name) => isAgentMcpServerOff(settings, name)),
    ...failures.map(({ name }) => name),
  ]);
  return [...names]
    .map((name) => {
      const copies = servers.filter((server) => server.name === name);
      const sources = copies.flatMap((copy) => copy.sources);
      const failed = failures.filter((failure) => failure.name === name);
      const on = !isAgentMcpServerOff(settings, name);
      return {
        name,
        icon: copies.find(({ icon }) => icon !== undefined)?.icon,
        command: copies.some(({ transport }) => transport?.type === "stdio"),
        addresses: [
          ...new Set(
            copies.flatMap(({ transport, legacySse }) =>
              transport !== undefined
                ? [mcpServerTransportSummary(transport)]
                : legacySse !== undefined
                  ? [legacySse.url]
                  : [],
            ),
          ),
        ],
        from: formatAgentSourcesCompact(sources),
        fromDetail: formatAgentSourcesDetail(sources),
        on,
        canSwitch:
          !on ||
          (!isXcodeMcpServer(settings, name) &&
            (copies.some(canSwitchFor) ||
              failed.some((failure) => failure.definedBy === "agent" && failure.canDisable))),
        failures: failed,
      };
    })
    .sort(
      (left, right) =>
        Number(right.failures.length > 0) - Number(left.failures.length > 0) ||
        left.name.localeCompare(right.name),
    );
}

/** Switches an agent's own server for every session on the environment; its config stays. */
export const switchAgentMcpServer = <A>(
  target: {
    readonly environmentId: EnvironmentId;
    readonly settings: ServerSettings;
    /** Older environments take only the whole list. */
    readonly oneAtATime: boolean;
  },
  name: string,
  on: boolean,
  save: (patch: ServerSettingsPatch) => Promise<A>,
): Promise<A> =>
  target.oneAtATime
    ? save({ setAgentMcpServerOff: { name, off: !on } })
    : writeAgentMcpServerOff(
        target.environmentId,
        target.settings.disabledAgentMcpServers,
        { server: name, off: !on },
        (disabledAgentMcpServers) => save({ disabledAgentMcpServers }),
      );
