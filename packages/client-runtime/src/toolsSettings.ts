import {
  mcpAddressTakesSecrets,
  mcpServerTransportSummary,
  ProjectMcpUrl,
  type McpServersNotMoved,
  isSuggestedMcpServerName,
  type EnvironmentId,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerNotMovedReason,
  type McpServerConfig,
  type McpServerTransport,
  type McpStartupFailure,
  ProjectId,
  type HarnessInstanceId,
  type ServerHarness,
  type ServerSettings,
  type ServerSettingsPatch,
  type McpServerProjectOverride,
} from "@xcode/contracts";
import { isAgentMcpServerOff } from "@xcode/shared/agentTools";
import { fileDisplayName } from "@xcode/shared/path";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentPresentation } from "./connection/presentation.ts";

const isMcpServerUrl = Schema.is(ProjectMcpUrl);

/** What keeps a server of settings.json out of Resources. */
const NOT_MOVED_REASONS: Readonly<Record<McpServerNotMovedReason, string | Msg>> = {
  "needs-https": msg(
    "It sends headers or a sign-in over http:// to another machine. Resources needs an https:// address for that.",
  ),
  "not-supported": msg("Resources can't take one of its names or values. Check its settings."),
  "limit-reached": msg("Resources already has as many servers as an agent can get."),
  failed: msg("Moving it failed. X Code tries again when it next starts."),
};

/** A project's own servers. An entry without a transport only switches the environment's server. */
function projectMcpServerConfigs(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectId: ProjectId,
): Readonly<Record<string, McpServerConfig & Pick<McpServerProjectOverride, "eager">>> {
  return Object.fromEntries(
    Object.entries(settings?.projectSettingsOverrides[projectId]?.mcpServers ?? {}).flatMap(
      ([name, { transport, ...entry }]) =>
        transport === undefined ? [] : [[name, { ...entry, transport }]],
    ),
  );
}

/** Saves one server: a project's own, or the environment's without `projectId`. */
const saveMcpServerPatch = (
  name: string,
  server: McpServerConfig & Pick<McpServerProjectOverride, "eager">,
  projectId: ProjectId | undefined,
): ServerSettingsPatch =>
  projectId === undefined
    ? { mcpServers: { [name]: server } }
    : { setProjectMcpServer: { projectId, name, server } };

/** A server settings.json still holds because it couldn't move to Resources. */
export interface McpServerNotMoved {
  readonly key: string;
  readonly name: string;
  /** Set for one project's own server. */
  readonly projectId: ProjectId | undefined;
  readonly config: McpServerConfig;
  readonly address: string;
  readonly reason: string | Msg;
  /** An https:// address is all it takes to move it. */
  readonly needsAddress: boolean;
}

/** What to list where servers are kept: everything for the environment, or one project's own. */
export function mcpServersNotMoved(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides"> | null,
  reasons: McpServersNotMoved["reasons"] | undefined,
  projectId: ProjectId | null,
): ReadonlyArray<McpServerNotMoved> {
  if (settings === null || reasons === undefined) return [];
  const rows = (
    configs: Readonly<Record<string, McpServerConfig>>,
    owner: ProjectId | undefined,
  ): ReadonlyArray<McpServerNotMoved> =>
    Object.entries(configs).flatMap(([name, config]) => {
      const reason = Object.hasOwn(reasons, name) ? reasons[name] : undefined;
      return reason === undefined
        ? []
        : [
            {
              key: JSON.stringify([owner ?? null, name]),
              name,
              projectId: owner,
              config,
              address: mcpServerTransportSummary(config.transport),
              reason: NOT_MOVED_REASONS[reason],
              needsAddress: reason === "needs-https" && config.transport.type === "http",
            },
          ];
    });
  if (projectId !== null) return rows(projectMcpServerConfigs(settings, projectId), projectId);
  return [
    ...rows(settings.mcpServers, undefined),
    ...Object.keys(settings.projectSettingsOverrides).flatMap((text) => {
      const id = ProjectId.make(text);
      return rows(projectMcpServerConfigs(settings, id), id);
    }),
  ];
}

/** Gives the server another address, keeping its saved secrets, which then moves it. */
export const mcpServerAddressPatch = (
  { name, config, projectId }: McpServerNotMoved,
  text: string,
): ServerSettingsPatch | null => {
  const url = text.trim();
  return config.transport.type === "http" && isMcpServerUrl(url) && mcpAddressTakesSecrets(url)
    ? saveMcpServerPatch(name, { ...config, transport: { ...config.transport, url } }, projectId)
    : null;
};

export const removeNotMovedMcpServerPatch = ({
  name,
  projectId,
}: McpServerNotMoved): ServerSettingsPatch =>
  projectId === undefined
    ? { mcpServers: { [name]: null } }
    : { removeProjectMcpServer: { projectId, name } };

/** An MCP server an agent couldn't start in a thread, and the provider that reported it. */
export interface McpServerFailure extends McpStartupFailure {
  readonly instanceId: HarnessInstanceId;
  readonly harness: string;
}

/** What the environment's enabled agents couldn't start, without the servers turned off since. */
function mcpServerFailures(
  settings: ServerSettings,
  harnesses: ReadonlyArray<ServerHarness>,
): ReadonlyArray<McpServerFailure> {
  return harnesses.flatMap((provider) =>
    !provider.enabled
      ? []
      : (provider.mcpStartupFailures ?? [])
          .filter(({ name }) => !isAgentMcpServerOff(settings, name))
          .map((failure) => ({
            ...failure,
            instanceId: provider.instanceId,
            harness: provider.displayName ?? provider.driver,
          })),
  );
}

export interface EnvironmentMcpFailures {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly failures: ReadonlyArray<McpServerFailure>;
}

/** The connected environments with servers that need attention. */
export function createMcpFailuresAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly harnessesByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerHarness>>
  >;
}): Atom.Atom<ReadonlyArray<EnvironmentMcpFailures>> {
  return Atom.make((get) => {
    const presentations = get(input.presentationsAtom);
    return [...get(input.harnessesByEnvironmentAtom)].flatMap(([environmentId, harnesses]) => {
      const environment = presentations.get(environmentId);
      const settings = environment?.serverConfig?.settings;
      if (environment?.connection.phase !== "connected" || !settings) return [];
      const failures = mcpServerFailures(settings, harnesses);
      return failures.length === 0
        ? []
        : [{ environmentId, label: environment.entry.target.label, failures }];
    });
  }).pipe(Atom.withLabel("environment-mcp-failures"));
}

/**
 * One environment's failures. With projects selected, only theirs and those of servers every
 * project gets.
 */
export function mcpFailuresInScope(
  environments: ReadonlyArray<EnvironmentMcpFailures>,
  environmentId: EnvironmentId,
  projectIds: ReadonlyArray<ProjectId> | null,
): ReadonlyArray<McpServerFailure> {
  const failures =
    environments.find((entry) => entry.environmentId === environmentId)?.failures ?? [];
  return projectIds === null
    ? failures
    : failures.filter(({ projectId }) => projectId === null || projectIds.includes(projectId));
}

export const mcpFailureKey = ({ instanceId, name, definedBy, projectId }: McpServerFailure) =>
  JSON.stringify([instanceId, name, definedBy, projectId]);

/**
 * The environment's checkouts by project id. A project with several there is named by folder, since
 * its name doesn't tell them apart.
 */
export function projectCheckouts(
  environmentId: EnvironmentId,
  groups: ReadonlyArray<{
    readonly label: string;
    readonly projects: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: ProjectId;
      readonly workspaceRoot: string;
    }>;
  }>,
): ReadonlyMap<ProjectId, { readonly label: string; readonly workspaceRoot: string }> {
  return new Map(
    groups.flatMap(({ label, projects }) => {
      const local = projects.filter((project) => project.environmentId === environmentId);
      return local.map(
        ({ id, workspaceRoot }) =>
          [id, { label: local.length > 1 ? workspaceRoot : label, workspaceRoot }] as const,
      );
    }),
  );
}

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers pair up one to one by name (HTTP header names ignore case), and `${NAME}`
// references by value too; a written value is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const theirs = variablesOf(found);
  const remaining = [...variablesOf(saved)];
  if (remaining.length !== theirs.length) return false;
  const key = (name: string) => (found.type === "http" ? name.toLowerCase() : name);
  // Pair exact values first so a sensitive entry, which matches any value, can't take their partner.
  const ordered = [
    ...theirs.filter((variable) => !variable.sensitive),
    ...theirs.filter((variable) => variable.sensitive),
  ];
  return ordered.every((variable) => {
    const match = remaining.findIndex(
      (own) =>
        key(own.name) === key(variable.name) &&
        (variable.sensitive || own.value === variable.value),
    );
    if (match === -1) return false;
    remaining.splice(match, 1);
    return true;
  });
}

/**
 * Added when X has the server at the same address and variables under the agent's name, or the
 * `-<n>` name an import picks when that one is taken; a different server sharing the name is still
 * offered.
 */
export function isAgentMcpServerInXcode(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  return Object.entries(configs).some(
    ([name, config]) =>
      isSuggestedMcpServerName(server.name, name) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport),
  );
}

/** The agents that load a server, using project folder names instead of full paths. */
export function formatAgentSourcesCompact(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const label =
      source.project === undefined
        ? source.agent
        : `${source.agent} · ${fileDisplayName(source.project)}`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(", ");
}

/** Full origin details for hover/focus tooltips, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}
