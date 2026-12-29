import { graphemePrefixByCodePoints } from "@xcode/shared/graphemes";
import {
  McpServerName,
  OrchestratorMcpFailure,
  type ProjectId,
  type ServerSettings,
  isManagedSettingPath,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpCatalogAgentServers from "../../McpCatalogAgentServers.ts";
import type { McpServerInput } from "../../McpCatalogAgentServers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

function cutInstructions(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function preferences(settings: ServerSettings) {
  const {
    environmentName,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableHarnessUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    environmentName,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableHarnessUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
/** Servers settings.json still holds because they couldn't move to Resources; no agent gets them. */
const notMovedServers = (settings: ServerSettings, projectId: ProjectId | undefined) =>
  Object.fromEntries(
    Object.entries(
      projectId === undefined
        ? settings.mcpServers
        : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {}),
    ).flatMap(([name, { enabled, transport }]) =>
      transport === undefined
        ? []
        : [
            [
              name,
              {
                enabled,
                notMoved: true as const,
                ...(transport.type === "stdio"
                  ? { command: transport.command, args: transport.args }
                  : { url: transport.url }),
              },
            ],
          ],
    ),
  );

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Whether the fields belong together, wherever the server is kept. */
const checkShape = Effect.fn("EnvironmentToolkit.checkShape")(function* (
  server: McpServerInput,
  projectId: ProjectId | undefined,
) {
  if (server.command === undefined && server.url === undefined && projectId !== undefined) {
    if (
      server.args !== undefined ||
      server.env !== undefined ||
      server.headers !== undefined ||
      server.eager !== undefined
    )
      return yield* invalid(
        "Give `command` or `url`, or only `enabled` to switch the environment's.",
      );
    return;
  }
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (
    server.url !== undefined &&
    (server.args !== undefined || server.env !== undefined || server.eager !== undefined)
  ) {
    return yield* invalid("`args`, `env` and `eager` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
});

/** The servers in Resources, and those that still have to be moved there. */
const mcpServersEverywhere = Effect.fn("EnvironmentToolkit.mcpServersEverywhere")(function* (
  settings: ServerSettings,
  projectId: ProjectId | undefined,
) {
  const catalog = yield* McpCatalogAgentServers.McpCatalogAgentServers;
  const serversOf = (scope: ProjectId | undefined) =>
    catalog
      .list(scope)
      .pipe(Effect.map((listed) => ({ ...notMovedServers(settings, scope), ...listed })));
  const servers = yield* serversOf(projectId);
  if (projectId === undefined) return { servers };
  return {
    servers,
    inherited: Object.fromEntries(
      Object.entries(yield* serversOf(undefined)).flatMap(([name, { enabled }]) =>
        Object.hasOwn(servers, name) ? [] : [[name, { enabled }]],
      ),
    ),
  };
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  xcode_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        machine: yield* machine,
      };
    }),
  ),
  xcode_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  xcode_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId !== undefined) yield* requireProject(projectId);
      return yield* mcpServersEverywhere(current, projectId);
    }),
  ),
  xcode_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller } = yield* check;
        const { settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (
          server?.eager !== undefined &&
          isManagedSettingPath(settings.managedPolicy, "eagerMcpServers")
        )
          return yield* invalid("A policy sets which servers start with every session.");
        if (isManagedSettingPath(settings.managedPolicy, "mcpServers"))
          return yield* invalid("A policy sets this environment's MCP servers.");
        if (projectId !== undefined) yield* requireProject(projectId);
        if (server !== null) yield* checkShape(server, projectId);
        const waiting = Object.hasOwn(notMovedServers(current, projectId), name);
        if (server !== null || !waiting) {
          const secretRequests = yield* SecretRequests.SecretRequests;
          const saved = yield* (yield* McpCatalogAgentServers.McpCatalogAgentServers).save({
            projectId,
            name,
            server,
            check,
            readSecret: (ref) =>
              caller?.projectId === undefined
                ? invalid("A `secretRef` can only be used from the thread that asked for it.")
                : secretRequests
                    .consume({ ref, projectId: caller.projectId })
                    .pipe(Effect.mapError((error) => invalid(error.message))),
          });
          if (!saved)
            return yield* invalid("The environment has no server by that name to switch.");
        }
        if (!waiting) return yield* mcpServersEverywhere(current, projectId);
        // What was saved or removed stands for the one that couldn't move.
        const left = yield* (
          projectId === undefined
            ? settings.updateSettings({ mcpServers: { [name]: null } })
            : settings.updateProjectMcpServer(projectId, McpServerName.make(name), null)
        ).pipe(Effect.mapError(unavailable));
        return yield* mcpServersEverywhere(left, projectId);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
