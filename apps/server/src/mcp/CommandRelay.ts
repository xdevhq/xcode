// Starts X Code's command servers for agents that connect to them over HTTP, each on its first
// call. Claude's adapter prepares its own, since Claude's settings decide what they inherit.
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@xcode/contracts";
import type {
  McpCommandHost,
  McpHarnessSessionConfig,
} from "@xcode/harness-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as McpGateway from "./McpGateway.ts";
import { makeStartCommand } from "./McpCommandProcess.ts";
import { digest, lastingVariables, openCatalogRoute } from "./StdioCatalog.ts";
import { makeSharedStdioRoute } from "./StdioMcp.ts";

export class CommandRelay extends Context.Service<
  CommandRelay,
  {
    /** The session with its command servers pointed at Xcode, except those that start with every session. */
    readonly relay: (
      session: McpHarnessSessionConfig,
      host: McpCommandHost,
    ) => Effect.Effect<McpHarnessSessionConfig>;
  }
>()("xcode/mcp/CommandRelay") {}

const make = Effect.gen(function* () {
  const gateway = yield* McpGateway.McpGateway;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).stateDir, "mcp-catalogs");
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const start = yield* makeStartCommand;

  return CommandRelay.of({
    relay: Effect.fn("CommandRelay.relay")(function* (session, host) {
      const { tools } = session;
      const routes = yield* gateway.stdio(session.threadId, session.harnessSessionId);
      if (!tools || !routes) return session;
      const servers = yield* Effect.forEach(
        tools.servers,
        Effect.fnUntraced(function* ({ name, transport, eager }) {
          if (transport.type !== "stdio" || eager) return { name, transport };
          const server = { name, transport };
          const env = {
            ...host.environment,
            ...mcpServerVariableRecord(transport.env),
            [PortScanner.AGENT_THREAD_ENV]: session.threadId,
            [PortScanner.AGENT_MCP_SERVER_ENV]: "1",
          };
          const key = [session.harnessInstanceId, session.mcpProject?.id];
          // The same for equal settings: agents take a new address for a new server, and some are
          // given their servers again every turn.
          const id = `~${digest([key, host.cwd, lastingVariables(env), name, transport])}`;
          if (!routes.has(id)) {
            const open = openCatalogRoute({
              server,
              session,
              directory,
              environment: env,
              key,
              connect: (push) =>
                Effect.runPromiseWith(context)(
                  start(server, { ...host, threadId: session.threadId, env }, push),
                ),
            });
            routes.set(
              id,
              yield* makeSharedStdioRoute(server, open.pipe(Effect.provideContext(context))),
            );
          }
          return {
            name,
            transport: {
              type: "http",
              url: `${session.endpoint}/up/${id}`,
              headers: [
                { name: "Authorization", value: session.authorizationHeader, sensitive: true },
              ],
            },
          } satisfies ResolvedMcpServer;
        }),
      );
      return { ...session, tools: { ...tools, servers } };
    }),
  });
});

export const layer = Layer.effect(CommandRelay, make);
