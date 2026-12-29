import type { EnvironmentId, ProjectId, HarnessInstanceId, ThreadId } from "@xcode/contracts";
import * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "xcode-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "xcode-direct-tools";
export const CODEX_DIRECT_ONLY_XCODEAPP_TOOLS = ["xcode_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_XCODE_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_XCODEAPP_TOOLS,
);

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/**
 * What the user turned off for one thread, resolved from settings and the thread's overrides when
 * the session is prepared. Adapters leave it out where their provider can.
 */
export interface McpHarnessSessionTools {
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Changes whenever the rest does. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_HARNESS_SESSION_TOOLS: McpHarnessSessionTools = {
  disabledSkills: [],
  fingerprint: "",
};

export interface McpHarnessSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagent?: boolean;
  readonly harnessSessionId: string;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly endpoint: string;
  readonly catalogEndpoint?: string;
  readonly catalogRevision?: number;
  readonly appliesMcpCatalogOnTurn?: boolean;
  readonly nativeRuntimeId?: string;
  /** The folder the runtime works in, where catalog commands run by default. */
  readonly workspaceCwd?: string | undefined;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task, or a pull request watch the current goal asked for, will wake this thread. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The skills and agents' own servers to leave out; absent means none. */
  readonly tools?: McpHarnessSessionTools;
  readonly projectId?: ProjectId | undefined;
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpHarnessSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
