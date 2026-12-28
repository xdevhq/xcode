import type { ProjectId, ResolvedMcpCatalogEntry, ThreadId } from "@xcode/contracts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { makeStartCommand } from "./McpCommandProcess.ts";
import { makeCommandTransport } from "./McpCommandTransport.ts";
import { makeProjectMcpTransport } from "./ProjectMcpTransport.ts";
import {
  connectProjectMcp,
  describeProjectMcpFailure,
  needsProjectMcpSignIn,
  PROJECT_MCP_HANDSHAKE_TIMEOUT_MS,
} from "./ProjectMcpConnection.ts";
import * as Sources from "./McpCredentialSources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Secrets from "./ProjectMcpSecretStore.ts";
import * as OAuth from "./ProjectMcpOAuth.ts";

export class ProjectMcpConnectionError extends Schema.TaggedError<ProjectMcpConnectionError>()(
  "ProjectMcpConnectionError",
  /** Safe to show: known secrets are removed. */
  { reason: Schema.String, signIn: Schema.optionalKey(Schema.Literal(true)) },
) {
  override get message(): string {
    return "MCP upstream connection failed.";
  }
}

const isConnectionError = Schema.is(ProjectMcpConnectionError);

export interface ProjectMcpConnection {
  readonly entry: ResolvedMcpCatalogEntry;
  readonly client: Client;
  /** Command servers only: why the last start failed. Undefined while the server is usable. */
  readonly startFailure?: () => string | undefined;
}
export interface ProjectMcpConnectionSession {
  readonly threadId: ThreadId;
  /** Threads of one project share the tool lists their command servers saved. */
  readonly projectId?: ProjectId | undefined;
  /** Where a command without a folder of its own runs. */
  readonly workspaceCwd?: string | undefined;
}
export class ProjectMcpProxyRegistry extends Context.Service<
  ProjectMcpProxyRegistry,
  {
    readonly connect: (
      entry: ResolvedMcpCatalogEntry,
      session: ProjectMcpConnectionSession,
    ) => Effect.Effect<ProjectMcpConnection, ProjectMcpConnectionError, Scope.Scope>;
  }
>()("xcode/mcp/ProjectMcpProxyRegistry") {}
/** Harnesses whose adapters show MCP apps. */
const APP_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

const make = Effect.gen(function* () {
  const secrets = yield* Secrets.ProjectMcpSecretStore;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const sources = yield* Sources.McpCredentialSources;
  const settings = yield* ServerSettings.ServerSettingsService;
  const bindServer = yield* OAuth.makeServerBinding;
  const signInTo = yield* OAuth.makeServerSignIn;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).stateDir, "mcp-catalogs");
  const start = yield* makeStartCommand;
  const openCommand = Effect.fn("ProjectMcpProxyRegistry.openCommand")(function* (
    entry: ResolvedMcpCatalogEntry,
    transport: Extract<ResolvedMcpCatalogEntry["transport"], { readonly type: "stdio" }>,
    session: ProjectMcpConnectionSession,
    secretOf: (ref: string) => string,
  ) {
    const variables = transport.env.map(({ name, credential }) => ({
      name,
      value: secretOf(credential.id),
      sensitive: true,
    }));
    const environment: NodeJS.ProcessEnv = {
      ...getDefaultEnvironment(),
      ...Object.fromEntries(variables.map(({ name, value }) => [name, value])),
      [PortScanner.AGENT_THREAD_ENV]: session.threadId,
      [PortScanner.AGENT_MCP_SERVER_ENV]: "1",
    };
    const cwd = transport.cwd ?? session.workspaceCwd ?? process.cwd();
    const server = {
      name: entry.name,
      transport: {
        type: "stdio" as const,
        command: transport.command,
        args: transport.args,
        env: variables,
      },
    };
    return yield* makeCommandTransport({
      server,
      cwd,
      environment,
      start: (push) =>
        start(
          server,
          { threadId: session.threadId, agent: entry.name, cwd, env: environment },
          push,
        ),
      startupMs: PROJECT_MCP_HANDSHAKE_TIMEOUT_MS,
      startWithSession: transport.startWithSession === true,
      directory,
      key: [
        entry.logicalServerId,
        entry.transportDefinitionId,
        entry.harnessInstanceId,
        session.projectId,
        transport.cwd,
      ],
    });
  }, Effect.provideContext(context));
  return ProjectMcpProxyRegistry.of({
    connect: Effect.fn("ProjectMcpProxyRegistry.connect")(
      function* (entry, session) {
        const owner = Secrets.credentialOwnerIdForDefinition(
          entry.logicalServerId,
          entry.transportDefinitionId,
        );
        const lease = yield* secrets.acquireLease(
          owner,
          Secrets.credentialIdsForTransport(entry.transport),
        );
        const credentials = Secrets.connectionCredentials(entry.transport);
        const sourced = yield* sources
          .read(credentials)
          .pipe(Effect.mapError(({ detail }) => new ProjectMcpConnectionError({ reason: detail })));
        const resolved = new Map(sourced.values);
        for (const { id, source } of credentials)
          if (source === undefined) resolved.set(id, yield* lease.resolve(id));
        const { transport, secrets: filledIn } = yield* sources
          .connection(entry.transport)
          .pipe(Effect.mapError(({ detail }) => new ProjectMcpConnectionError({ reason: detail })));
        const binding = bindServer({ id: owner, name: entry.name, transport });
        const describe = (cause: unknown) =>
          describeProjectMcpFailure(
            cause,
            entry.transport,
            [...resolved.values(), ...sourced.secrets, ...filledIn],
            binding === undefined,
          );
        const command =
          transport.type === "stdio"
            ? yield* openCommand(entry, transport, session, (ref) => resolved.get(ref)!)
            : undefined;
        const instances = (yield* settings.getSettings).harnessInstances;
        const showsApps = APP_DRIVERS.has(
          // A default instance id is its driver.
          instances[entry.harnessInstanceId]?.driver ?? entry.harnessInstanceId,
        );
        const client = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              connectProjectMcp(
                command?.transport ??
                  makeProjectMcpTransport({
                    serverId: owner,
                    transport,
                    resolveSecret: (ref) => resolved.get(ref),
                    signIn: binding && signInTo(binding),
                  }),
                showsApps,
              ),
            catch: (cause) =>
              new ProjectMcpConnectionError({
                reason: describe(cause),
                ...(needsProjectMcpSignIn(cause, entry.transport) ? { signIn: true } : {}),
              }),
          }),
          (value) =>
            Effect.promise(() => value.close().catch(() => undefined)).pipe(
              Effect.interruptible,
              Effect.timeoutOption("5 seconds"),
            ),
        );
        if (command === undefined) return { entry, client };
        return {
          entry,
          client,
          startFailure: () => {
            const cause = command.startFailure();
            return cause === undefined ? undefined : describe(cause);
          },
        };
      },
      Effect.mapError((error) =>
        isConnectionError(error)
          ? error
          : new ProjectMcpConnectionError({
              reason: "A stored secret or sign-in for this server is unavailable. Set it up again.",
            }),
      ),
    ),
  });
});
export const layer = Layer.effect(ProjectMcpProxyRegistry, make);
