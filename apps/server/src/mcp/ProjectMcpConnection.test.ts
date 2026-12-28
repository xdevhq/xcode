import { expect, it } from "@effect/vitest";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { HarnessInstanceId, McpDefinitionId, McpServerId, ThreadId } from "@xcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import { connectProjectMcp, describeProjectMcpFailure } from "./ProjectMcpConnection.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectMcpOAuth from "./ProjectMcpOAuth.ts";
import * as ProjectMcpProxyRegistry from "./ProjectMcpProxyRegistry.ts";
import * as ProjectMcpSecretStore from "./ProjectMcpSecretStore.ts";

it.live("stdio runs on the host and closes the exact SDK-owned child", () =>
  Effect.gen(function* () {
    const source = `import {Server} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/index.js"))}; import {StdioServerTransport} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))}; import {ListToolsRequestSchema} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/types.js"))}; const server=new Server({name:'fixture',version:'1'},{capabilities:{tools:{}}});server.setRequestHandler(ListToolsRequestSchema,()=>({tools:[{name:'host_tool',inputSchema:{type:'object'}}]}));await server.connect(new StdioServerTransport());`;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--input-type=module", "-e", source],
      stderr: "ignore",
    });
    const client = yield* Effect.acquireRelease(
      Effect.promise(() => connectProjectMcp(transport)),
      (value) => Effect.promise(() => value.close()),
    );
    expect(transport.pid).toBeGreaterThan(0);
    const tools = yield* Effect.promise(() => client.listTools());
    expect(tools.tools.map((tool) => tool.name)).toEqual(["host_tool"]);
  }),
);
it.live("native HTTP transport handshakes and forwards tools without exposing headers", () =>
  Effect.gen(function* () {
    const servers: Server[] = [];
    let header: string | null = null;
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await Promise.all(servers.map((server) => server.close()));
      }),
    );
    const transport = new StreamableHTTPClientTransport(new URL("http://fixture.invalid/mcp"), {
      requestInit: { headers: { authorization: "Bearer fixture-private" } },
      fetch: async (url, init) => {
        const request = new Request(url, init);
        header = request.headers.get("authorization");
        const wire = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        const server = new Server(
          { name: "fixture", version: "1" },
          { capabilities: { tools: {} } },
        );
        server.setRequestHandler(ListToolsRequestSchema, () => ({
          tools: [{ name: "remote_tool", inputSchema: { type: "object" } }],
        }));
        servers.push(server);
        await server.connect(wire);
        return wire.handleRequest(request);
      },
    });
    const client = yield* Effect.acquireRelease(
      Effect.promise(() => connectProjectMcp(transport)),
      (value) => Effect.promise(() => value.close()),
    );
    const tools = yield* Effect.promise(() => client.listTools());
    expect(tools.tools.map((tool) => tool.name)).toEqual(["remote_tool"]);
    expect(header).toBe("Bearer fixture-private");
  }),
);
it.live("a command runs in the workspace unless it names its own folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceCwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const own = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const source = `import {Server} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/index.js"))}; import {StdioServerTransport} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))}; await new Server({name:process.cwd(),version:'1'},{capabilities:{}}).connect(new StdioServerTransport());`;
    const registry = ProjectMcpProxyRegistry.layer.pipe(
      Layer.provide(ProjectMcpOAuth.layer({ servers: [] })),
      Layer.provide(ProjectMcpSecretStore.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(ServerConfig.layerTest(workspaceCwd, { prefix: "xcode-mcp-cwd-" })),
    );
    const { connect } = Context.get(
      yield* Layer.build(registry),
      ProjectMcpProxyRegistry.ProjectMcpProxyRegistry,
    );
    for (const cwd of [undefined, own]) {
      const { client } = yield* connect(
        {
          logicalServerId: McpServerId.make("fixture"),
          transportDefinitionId: McpDefinitionId.make("fixture"),
          name: "Fixture",
          harnessInstanceId: HarnessInstanceId.make("codex"),
          scope: "global",
          scopeId: "environment",
          transport: {
            type: "stdio",
            command: process.execPath,
            args: ["--input-type=module", "-e", source],
            env: [],
            ...(cwd ? { cwd } : {}),
          },
        },
        { threadId: ThreadId.make("thread"), workspaceCwd },
      );
      expect(client.getServerVersion()?.name).toBe(cwd ?? workspaceCwd);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
it("leaves out failure text that could hold a token it does not know", () => {
  const transport = {
    type: "streamable-http" as const,
    url: "https://example.test/mcp",
    headers: [],
    authorization: { type: "none" as const },
  };
  const cause = new Error("refused Bearer private-token");
  expect(describeProjectMcpFailure(cause, transport)).toContain("private-token");
  expect(describeProjectMcpFailure(cause, transport, [], false)).toBe(
    "Couldn't connect to the MCP server.",
  );
});
