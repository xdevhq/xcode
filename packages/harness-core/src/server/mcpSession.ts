import type {
  EnvironmentId,
  OrchestrationV2AppThread,
  ProjectId,
  HarnessInstanceId,
  ResolvedMcpServer,
  ThreadId,
  ThreadToolOverrides,
} from "@xcode/contracts";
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
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `xcode` and hide
 * the skills where their provider can.
 */
export interface McpHarnessSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Changes whenever `servers` or `disabledSkills` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_HARNESS_SESSION_TOOLS: McpHarnessSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

/** Where an agent runs and what it would pass to a command server it starts itself. X Code adds the thread. */
export interface McpCommandHost {
  readonly agent: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}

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
  /** Recheck gateway routes before deciding whether a live process can serve this turn. */
  readonly refreshGatewayTools?: (
    thread: OrchestrationV2AppThread,
  ) => Effect.Effect<McpHarnessSessionConfig | undefined>;
  /** Set while X Code can start command servers itself; see `withCommandsOnFirstUse`. */
  readonly relayCommands?: (
    session: McpHarnessSessionConfig,
    host: McpCommandHost,
  ) => Effect.Effect<McpHarnessSessionConfig>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpHarnessSessionTools;
  readonly mcpProject?:
    | {
        readonly id: ProjectId;
        readonly servers: ReadonlySet<string>;
        readonly toolOverrides?: ThreadToolOverrides | undefined;
      }
    | undefined;
  /**
   * Labs MCP gateway: whether X Code must sign this routed server in again before it can serve it.
   * Only then should Settings offer sign-in for a failed startup.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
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

/**
 * The session to give an agent: its command servers become X Code addresses that start the command on
 * the first call. Read other things, such as which servers the user added, from the original.
 */
export const withCommandsOnFirstUse = (
  session: McpHarnessSessionConfig | undefined,
  host: McpCommandHost,
): Effect.Effect<McpHarnessSessionConfig | undefined> =>
  session?.relayCommands?.(session, host) ?? Effect.succeed(session);
