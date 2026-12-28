import { expect, it } from "@effect/vitest";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  HarnessInstanceId,
  McpDefinitionId,
  McpServerId,
  ProjectMcpCredentialId,
  ProjectMcpHeaderName,
  ThreadId,
} from "@xcode/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Real origins, since fetch decides what a redirect carries.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecretResolver from "@xcode/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import { connectProjectMcp, describeProjectMcpFailure } from "./ProjectMcpConnection.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { makeServerFetch } from "./mcpCredentialFetch.ts";
import * as McpCredentialSources from "./McpCredentialSources.ts";
import * as ProjectMcpOAuth from "./ProjectMcpOAuth.ts";
import * as ProjectMcpProxyRegistry from "./ProjectMcpProxyRegistry.ts";
import * as ProjectMcpSecretStore from "./ProjectMcpSecretStore.ts";
import { makeProjectMcpTransport } from "./ProjectMcpTransport.ts";

const KEY_ID = ProjectMcpCredentialId.make("018f6d7a-8b9c-7def-8123-456789abcdef");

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
      Layer.provide(ProjectMcpOAuth.layer.pipe(Layer.provide(FetchHttpClient.layer))),
      Layer.provide(ProjectMcpSecretStore.layer),
      Layer.provide(
        McpCredentialSources.layer.pipe(
          Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
        ),
      ),
      Layer.provide(ServerSettings.layerTest()),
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
it.live(
  "sends a secret header only to the server's own address, through redirects and sign-in",
  () =>
    Effect.gen(function* () {
      const received: Array<{
        readonly host: string;
        readonly path: string;
        readonly key: unknown;
      }> = [];
      const listen = (redirect: (path: string) => string | undefined) =>
        Effect.acquireRelease(
          Effect.callback<{ readonly server: NodeHttp.Server; readonly origin: string }>(
            (resume) => {
              const server = NodeHttp.createServer((request, response) => {
                const path = request.url ?? "";
                const host = request.headers.host ?? "";
                received.push({ host, path, key: request.headers["x-api-key"] });
                const location = redirect(path);
                if (location) response.writeHead(307, { location }).end();
                else response.writeHead(404).end();
              });
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                const port = typeof address === "object" && address ? address.port : 0;
                resume(Effect.succeed({ server, origin: `http://127.0.0.1:${port}` }));
              });
            },
          ),
          ({ server }) => Effect.sync(() => server.close()),
        );
      const other = yield* listen(() => undefined);
      const own = yield* listen((path) =>
        path === "/moved" ? "/mcp" : path === "/away" ? `${other.origin}/mcp` : undefined,
      );
      const connect = (path: string) =>
        Effect.promise(async () => {
          const transport = {
            type: "streamable-http" as const,
            url: own.origin + path,
            headers: [
              {
                name: ProjectMcpHeaderName.make("X-Api-Key"),
                credential: { id: KEY_ID, name: "key" },
              },
            ],
            authorization: { type: "none" as const },
          };
          const failure = await connectProjectMcp(
            makeProjectMcpTransport({
              serverId: McpServerId.make("fixture"),
              transport,
              resolveSecret: () => "secret-key",
            }),
          ).catch((cause: unknown) => cause);
          return describeProjectMcpFailure(failure, transport);
        });
      expect(yield* connect("/moved")).toContain("HTTP 404");
      expect(yield* connect("/away")).toContain(`redirects to ${other.origin}`);

      const serverFetch = makeServerFetch({
        url: `${own.origin}/mcp`,
        headers: { "X-Api-Key": "secret-key" },
        signIn: undefined,
      });
      yield* Effect.promise(async () => {
        await serverFetch(`${other.origin}/token`, { method: "POST", body: new URLSearchParams() });
      });

      const host = new URL(own.origin).host;
      expect(received.filter((request) => request.key !== undefined)).toEqual(
        ["/moved", "/mcp", "/away"].map((path) => ({ host, path, key: "secret-key" })),
      );
      expect(received.filter((request) => request.host !== host)).toEqual([
        { host: new URL(other.origin).host, path: "/token", key: undefined },
      ]);
    }).pipe(Effect.scoped),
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
it.live("a refused token is refreshed once, and a refusal for more access asks for it", () =>
  Effect.gen(function* () {
    const received: Array<string | undefined> = [];
    const url = yield* Effect.acquireRelease(
      Effect.callback<{ readonly server: NodeHttp.Server; readonly url: string }>((resume) => {
        const server = NodeHttp.createServer((request, response) => {
          const token = request.headers.authorization;
          received.push(token);
          if (token === "Bearer fresh")
            response
              .writeHead(403, {
                "www-authenticate": 'Bearer error="insufficient_scope", scope="files:write"',
              })
              .end();
          else response.writeHead(401).end();
        });
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address ? address.port : 0;
          resume(Effect.succeed({ server, url: `http://127.0.0.1:${port}/mcp` }));
        });
      }),
      ({ server }) => Effect.sync(() => server.close()),
    ).pipe(Effect.map((listening) => listening.url));
    const transport = {
      type: "streamable-http" as const,
      url,
      headers: [],
      authorization: { type: "oauth" as const, registration: { type: "automatic" as const } },
    };
    const wanted: string[] = [];
    const connect = (tokens: ReadonlyArray<string | undefined>) =>
      Effect.promise(async () => {
        const left = [...tokens];
        const failure = await connectProjectMcp(
          makeProjectMcpTransport({
            serverId: McpServerId.make("fixture"),
            transport,
            resolveSecret: () => undefined,
            signIn: {
              accessToken: () => Promise.resolve(left.shift()),
              needsScope: (scope) => void wanted.push(scope),
              answered: () => {},
            },
          }),
        ).catch((cause: unknown) => cause);
        return describeProjectMcpFailure(failure, transport);
      });

    expect(yield* connect([undefined])).toContain("Sign in to this server");
    expect(received).toEqual([]);
    expect(yield* connect(["stale", undefined])).toContain("Sign in to this server");
    expect(yield* connect(["stale", "fresh"])).toContain("refused this sign-in");
    expect(received).toEqual(["Bearer stale", "Bearer stale", "Bearer fresh"]);
    expect(wanted).toEqual(["files:write"]);
  }).pipe(Effect.scoped),
);
