// oxlint-disable effecttsgo/node-builtin-import -- a real MCP server whose open streams show whether a connection was closed
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  EnvironmentId,
  HarnessInstanceId,
  type ManagedPolicySummary,
  McpCatalogName,
  McpCatalogOverrideId,
  type McpCatalogWriteInput,
  McpServerId,
  McpServerName,
  OrchestratorMcpFailure,
  type OrchestrationV2McpCatalogSignIn,
  type Project,
  ProjectId,
  ProjectMcpHeaderName,
  SecretRef,
  ThreadId,
} from "@xcode/contracts";
import {
  layer as sessionsLayer,
  McpHarnessSessions,
} from "@xcode/harness-core/server/McpHarnessSessions";
import * as SecretResolver from "@xcode/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";

import { AssistantNativeResources } from "../assistants/AssistantNativeResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { PluginService } from "../plugins/PluginService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { AgentMcpServers } from "./AgentMcpServers.ts";
import * as McpCatalogAgentServers from "./McpCatalogAgentServers.ts";
import * as McpCatalogAliasStore from "./McpCatalogAliasStore.ts";
import * as McpCatalogApplicationService from "./McpCatalogApplicationService.ts";
import * as McpCatalogClientService from "./McpCatalogClientService.ts";
import * as McpCatalogGateway from "./McpCatalogGateway.ts";
import * as McpCatalogGatewayHttpServer from "./McpCatalogGatewayHttpServer.ts";
import * as McpCatalogService from "./McpCatalogService.ts";
import { approve, oauthServer } from "./McpClientOAuth.testkit.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpCredentialSources from "./McpCredentialSources.ts";
import { McpSignInNotices } from "./McpSignInNotices.ts";
import { type McpNativeRuntimeBinding, McpSessionRegistry } from "./McpSessionRegistry.ts";
import { McpToolsServersMove, layer as moveLayer } from "./McpToolsServersMove.ts";
import * as ProjectMcpOAuth from "./ProjectMcpOAuth.ts";
import * as ProjectMcpProxyRegistry from "./ProjectMcpProxyRegistry.ts";
import * as ProjectMcpSecretStore from "./ProjectMcpSecretStore.ts";

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");
const harnessInstanceId = HarnessInstanceId.make("codex");
const authSessionId = AuthSessionId.make("session");
const serverId = McpServerId.make("tickets");
const NOW = "2026-01-01T00:00:00.000Z";
const redirectOrigin = "http://127.0.0.1:4100";
const thread = (name: string) => ThreadId.make(name);

/** An MCP server that takes the mock issuer's tokens and says when a connection opens or closes. */
const mcpServer = (issuer: string, atPort = 0) =>
  Effect.gen(function* () {
    const streams = yield* Queue.unbounded<"opened" | "closed">();
    let refusing = false;
    const server = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const http = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const json = (status: number, value: unknown) => {
              response.writeHead(status, { "content-type": "application/json" });
              response.end(JSON.stringify(value));
            };
            const url = `http://${request.headers.host}/mcp`;
            if (request.url?.startsWith("/.well-known/oauth-protected-resource"))
              return json(200, { resource: url, authorization_servers: [issuer] });
            const isOpen = request.url === "/open" || request.url === "/open?team=blue";
            if (request.url !== "/mcp" && !isOpen) return json(404, {});
            if (!isOpen) {
              if (request.headers["x-key"] !== "typed-secret") return json(403, {});
              if (refusing || !request.headers.authorization) return json(401, {});
            } else if (request.method === "GET") return json(405, {});
            if (request.method === "GET") {
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.flushHeaders();
              Queue.offerUnsafe(streams, "opened");
              response.on("close", () => void Queue.offerUnsafe(streams, "closed"));
              return;
            }
            // Asking whether it takes a sign-in sends no message.
            if (body === "") return json(405, {});
            const message = JSON.parse(body) as { id?: number; method: string; params: any };
            if (message.id === undefined) return response.writeHead(202).end();
            json(200, {
              jsonrpc: "2.0",
              id: message.id,
              result:
                message.method === "initialize"
                  ? {
                      protocolVersion: message.params.protocolVersion,
                      capabilities: { tools: {} },
                      serverInfo: { name: "tickets", version: "1" },
                    }
                  : {
                      tools: [{ name: "count", inputSchema: { type: "object" } }],
                    },
            });
          });
        });
        http.listen(atPort, "127.0.0.1", () => resume(Effect.succeed(http)));
      }),
      (http) =>
        Effect.sync(() => {
          http.closeAllConnections();
          http.close();
        }),
    );
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return {
      url: `http://127.0.0.1:${port}/mcp`,
      /** Whether it turns every sign-in down, as after one is withdrawn on its side. */
      refuse: (value: boolean) => void (refusing = value),
      /** The next connections to open or close; fails soon when one stays as it was. */
      next: (count: number) => Queue.takeN(streams, count).pipe(Effect.timeout("3 seconds")),
    };
  });

const registryLayer = Layer.sync(McpSessionRegistry, () => {
  const bindings = new Map<string, McpNativeRuntimeBinding>();
  return McpSessionRegistry.of({
    bindNativeRuntime: (binding) =>
      Effect.sync(() => void bindings.set(binding.harnessSessionId, binding)),
    resolveNativeRuntime: (identity) => Effect.sync(() => bindings.get(identity)),
    onRevoke: () => Effect.succeed(() => {}),
    issue: () => Effect.die("no session is issued here"),
    // The credential is the session it belongs to.
    resolve: (token) =>
      Effect.sync(() => {
        const binding = bindings.get(token);
        return (
          binding && {
            environmentId,
            requestNamespace: token,
            thread: binding,
            client: undefined,
            capabilities: new Set(),
            issuedAt: 0,
          }
        );
      }),
    touch: () => Effect.void,
    revokeHarnessSession: (identity) => Effect.sync(() => void bindings.delete(identity)),
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  });
});

/** The one operation of a surrounding service that these flows reach. */
const only = <I, S extends object>(service: Context.Key<I, S>, reached: Partial<S>) =>
  Layer.succeed(service, reached as S);

const person = Layer.mergeAll(
  only(SecretRequests, { consume: () => Effect.succeed("typed-secret") }),
  only(ServerEnvironment, { getEnvironmentId: Effect.succeed(environmentId) }),
  only(ProjectService, {
    getById: (id) =>
      Effect.succeed(id === projectId ? Option.some({ id } as Project) : Option.none()),
  }),
  only(AgentMcpServers, {
    list: Effect.succeed({
      servers: [{ name: "tickets", valuesToEnter: [], dropped: [], sources: [] }],
    }),
  }),
);

/** The sign-ins asked for in chats, in order. */
class Asked extends Context.Service<
  Asked,
  Array<
    { readonly threadId: ThreadId; readonly refused: boolean } & OrchestrationV2McpCatalogSignIn
  >
>()("xcode/mcp/McpCatalogSessions.integration.test/Asked") {}
const askedLayer = Layer.effect(
  McpSignInNotices,
  Effect.map(Asked, (asked) =>
    McpSignInNotices.of({
      announceCatalog: (threadId, target, refused) =>
        Effect.sync(() => void asked.push({ threadId, refused, ...target })),
    }),
  ),
).pipe(Layer.provideMerge(Layer.sync(Asked, () => [])));

const surroundings = Layer.mergeAll(
  only(AssistantNativeResources, { tools: () => Effect.undefined }),
  only(PluginService, { agentCatalog: Effect.succeed([]) }),
  only(ProjectionStoreV2, { getThreadShell: () => Effect.succeed(null) }),
);

const gatewayLayer = Layer.effect(
  McpCatalogGateway.McpCatalogGateway,
  McpCatalogGateway.__testing.make,
).pipe(Layer.provide(McpCatalogAliasStore.layer), Layer.provide(surroundings));

const layerUnder = (policy?: ManagedPolicySummary) =>
  Layer.merge(McpCatalogAgentServers.layer, moveLayer).pipe(
    Layer.provideMerge(McpCatalogClientService.layer),
    Layer.provideMerge(McpCatalogApplicationService.layer),
    Layer.provideMerge(askedLayer),
    Layer.provideMerge(gatewayLayer),
    Layer.provideMerge(ProjectMcpProxyRegistry.layer),
    Layer.provideMerge(ProjectMcpOAuth.layer),
    Layer.provideMerge(McpCredentialSources.layer),
    Layer.provideMerge(ProjectMcpSecretStore.layer),
    Layer.provideMerge(McpCatalogService.layer),
    Layer.provideMerge(McpClientOAuth.layer),
    Layer.provideMerge(Layer.mergeAll(sessionsLayer, registryLayer, person)),
    Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
    Layer.provideMerge(ServerSettings.layerTest({}, policy)),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "xcode-mcp-removal-" })),
    Layer.provideMerge(AuthSessions.layer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
  );

const layer = layerUnder();

/** Threads that each ran with the server, which needs a typed secret and a sign-in. */
const setup = Effect.fn("McpCatalogSessions.setup")(function* (threads: ReadonlyArray<ThreadId>) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES(${projectId},'Project','/project','[]',${NOW},${NOW})`;
  yield* (yield* AuthSessions.AuthSessionRepository).create({
    sessionId: authSessionId,
    subject: "human",
    scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    method: "browser-session-cookie",
    client: {
      label: null,
      ipAddress: null,
      userAgent: null,
      deviceType: "unknown",
      os: null,
      browser: null,
    },
    issuedAt: DateTime.makeUnsafe(NOW),
    expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
  });

  const mock = yield* oauthServer();
  const upstream = yield* mcpServer(mock.base);
  const client = yield* McpCatalogClientService.McpCatalogClientService;
  const application = yield* McpCatalogApplicationService.McpCatalogApplicationService;
  const sessions = yield* McpHarnessSessions;
  const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
  const created = yield* client.write(
    {
      scope: "global",
      scopeId: environmentId,
      expectedRevision: 0,
      operation: {
        type: "create",
        logicalServerId: serverId,
        definition: {
          name: "Tickets",
          enabled: true,
          harnessInstanceIds: [harnessInstanceId],
          transport: {
            type: "streamable-http",
            url: upstream.url,
            headers: [
              {
                name: ProjectMcpHeaderName.make("X-Key"),
                credential: { name: "Key", secretRef: SecretRef.make("secret-ref") },
              },
            ],
            authorization: { type: "oauth", registration: { type: "automatic" } },
          },
        },
      },
    },
    authSessionId,
  );
  const target = {
    projectId,
    logicalServerId: serverId,
    transportDefinitionId: created.definitions[0]!.definitionId,
  };
  const open = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_harness,runtime_mode,interaction_mode,created_at,updated_at,payload_json) VALUES(${threadId},${projectId},'Thread',${harnessInstanceId},'full-access','default',${NOW},${NOW},'{}')`;
    yield* sessions.set({
      environmentId,
      threadId,
      harnessSessionId: `session:${threadId}`,
      harnessInstanceId,
      endpoint: "http://127.0.0.1/mcp",
      catalogEndpoint: `http://127.0.0.1/mcp/catalog/session:${threadId}`,
      authorizationHeader: `Bearer session:${threadId}`,
      browserToolsAvailable: false,
    });
    yield* application.prepareNativeRuntime({
      threadId,
      projectId,
      harnessInstanceId,
      runtimeId: `runtime:${threadId}`,
    });
  });
  yield* Effect.forEach(threads, open, { discard: true });
  const signIn = Effect.gen(function* () {
    const { authorizationUrl } = yield* client.oauthBegin(target, authSessionId, redirectOrigin);
    const response = yield* oauth.completeCallback(new Request(approve(authorizationUrl)));
    assert.strictEqual(response.status, 200);
  });
  return { client, target, upstream, signIn, sql };
});

/** Files of secrets that belong to servers, as they are on disk. */
const secretFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { secretsDir } = yield* ServerConfig.ServerConfig;
  const files = yield* fs.readDirectory(secretsDir);
  return files.filter((file) => file.startsWith("project-mcp-credential-")).length;
});

const failureIn = Effect.fnUntraced(function* (threadId: ThreadId) {
  const catalog = yield* McpCatalogService.McpCatalogService;
  const gateway = yield* McpCatalogGateway.McpCatalogGateway;
  const snapshot = yield* catalog.activeSessionForThread(threadId);
  const session = yield* gateway.resolveCatalogSession(snapshot!.catalogSessionId);
  return {
    wants: snapshot!.desired.map(({ name }) => name),
    serves: session?.entries.map(({ name }) => name),
    failures: session?.failures.map(({ reason }) => reason),
  };
});

it.live("removing a server closes its connections and deletes its secrets everywhere", () =>
  Effect.gen(function* () {
    const running = [thread("one"), thread("two")];
    const { client, upstream, signIn, target } = yield* setup(running);
    yield* signIn;
    assert.deepStrictEqual(yield* upstream.next(2), ["opened", "opened"]);
    assert.deepStrictEqual(yield* failureIn(running[0]!), {
      wants: ["Tickets"],
      serves: ["Tickets"],
      failures: [],
    });
    assert.strictEqual(yield* secretFiles, 2);

    yield* client.write(
      {
        scope: "global",
        scopeId: environmentId,
        expectedRevision: 1,
        operation: { type: "remove", logicalServerId: serverId },
      },
      authSessionId,
    );

    assert.deepStrictEqual(yield* upstream.next(2), ["closed", "closed"]);
    for (const threadId of running)
      assert.deepStrictEqual(yield* failureIn(threadId), { wants: [], serves: [], failures: [] });
    assert.strictEqual(yield* secretFiles, 0);
    const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
    assert.deepStrictEqual(yield* secrets.listServerIds(), []);
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    assert.isUndefined(
      yield* oauth.accessToken({
        serverId: ProjectMcpSecretStore.credentialOwnerIdForDefinition(
          serverId,
          target.transportDefinitionId,
        ),
        name: "Tickets",
        resource: upstream.url,
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("signing out closes the server's connections and keeps its other secrets", () =>
  Effect.gen(function* () {
    const running = thread("one");
    const { client, upstream, signIn, target } = yield* setup([running]);
    yield* signIn;
    assert.deepStrictEqual(yield* upstream.next(1), ["opened"]);
    yield* client.oauthDisconnect(target, authSessionId);
    assert.deepStrictEqual(yield* upstream.next(1), ["closed"]);
    assert.strictEqual(yield* secretFiles, 1);
    const after = yield* failureIn(running);
    assert.deepStrictEqual(after.serves, ["Tickets"]);
    assert.include(after.failures?.[0], "Sign in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("a deleted thread neither blocks other threads nor keeps a removed server's secrets", () =>
  Effect.gen(function* () {
    const running = thread("running");
    const deleted = ["a", "b", "c", "d"].map(thread);
    const { client, upstream, signIn, sql } = yield* setup([...deleted, running]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${NOW} WHERE thread_id<>${running}`;
    yield* signIn;
    assert.deepStrictEqual(yield* upstream.next(1), ["opened"]);
    assert.deepStrictEqual((yield* failureIn(running)).failures, []);
    yield* client.write(
      {
        scope: "global",
        scopeId: environmentId,
        expectedRevision: 1,
        operation: { type: "remove", logicalServerId: serverId },
      },
      authSessionId,
    );
    assert.strictEqual(yield* secretFiles, 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** The agent's own MCP client, through the route it is given. */
const connectAgent = Effect.fn("McpCatalogSessions.connectAgent")(function* (running: ThreadId) {
  const sessions = yield* McpHarnessSessions;
  const services = yield* Effect.context<
    McpSessionRegistry | McpCatalogGateway.McpCatalogGateway | ServerSettings.ServerSettingsService
  >();
  const web = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        McpCatalogGatewayHttpServer.layer.pipe(Layer.provideMerge(Layer.succeedContext(services))),
        { disableLogger: true },
      ),
    ),
    (handler) => Effect.promise(() => handler.dispose()),
  );
  const { catalogEndpoint, authorizationHeader } = (yield* sessions.read(running))!;
  const agent = new Client({ name: "agent", version: "1" });
  const changes = yield* Queue.unbounded<void>();
  agent.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    Queue.offerUnsafe(changes, undefined);
  });
  yield* Effect.acquireRelease(
    Effect.promise(() =>
      agent.connect(
        new StreamableHTTPClientTransport(new URL(catalogEndpoint!), {
          requestInit: { headers: { authorization: authorizationHeader } },
          fetch: (url, init) => web.handler(new Request(url, init)),
        }) as Transport,
      ),
    ),
    () => Effect.promise(() => agent.close()),
  );
  return { agent, changes };
});

it.live("a running agent learns of an added server without a new session", () =>
  Effect.gen(function* () {
    const running = thread("one");
    const { client, upstream, signIn } = yield* setup([running]);
    yield* signIn;
    yield* upstream.next(1);
    const application = yield* McpCatalogApplicationService.McpCatalogApplicationService;
    const { agent, changes } = yield* connectAgent(running);
    const tools = Effect.promise(() => agent.listTools()).pipe(
      Effect.map((listed) => listed.tools.map(({ name }) => name)),
    );
    assert.deepStrictEqual(yield* tools, ["tickets__count"]);
    const needsRestart = application.requiresRestart({
      threadId: running,
      projectId,
      harnessInstanceId,
    });
    assert.isFalse(yield* needsRestart);

    const add = (name: string, url: string, expectedRevision: number, enabled: boolean) =>
      client.write(
        {
          scope: "project",
          scopeId: projectId,
          expectedRevision,
          operation: {
            type: "create",
            definition: {
              name,
              enabled,
              harnessInstanceIds: [harnessInstanceId],
              transport: {
                type: "streamable-http",
                url,
                headers: [],
                authorization: { type: "detect" },
              },
            },
          },
        },
        authSessionId,
      );
    const added = yield* add("Open", upstream.url.replace("/mcp", "/open"), 0, true);
    // Until the agent lists the tools again, only a new session would show them.
    assert.isTrue(yield* needsRestart);
    const catalog = yield* McpCatalogService.McpCatalogService;
    // It listens, so nobody is told to restart it.
    assert.isUndefined((yield* catalog.activeSessionForThread(running))?.application);
    yield* Queue.take(changes).pipe(Effect.timeout("3 seconds"));
    assert.deepStrictEqual((yield* tools).toSorted(), ["open__count", "tickets__count"]);
    yield* Effect.yieldNow;
    assert.isFalse(yield* needsRestart);

    // What is saved is what the server said about signing in.
    const { definitions } = yield* add("Desk", upstream.url, added.revision, false);
    assert.deepStrictEqual(
      definitions.map(({ name, transport }) => [
        name,
        transport.type === "stdio" ? undefined : transport.authorization,
      ]),
      [
        ["Open", { type: "none" }],
        ["Desk", { type: "oauth", registration: { type: "automatic" } }],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("a thread asks for the sign-in its agent goes without, and gets the server with it", () =>
  Effect.gen(function* () {
    const running = thread("one");
    const { client, upstream, target } = yield* setup([running]);
    const asked = yield* Asked;
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const application = yield* McpCatalogApplicationService.McpCatalogApplicationService;
    const sessions = yield* McpHarnessSessions;
    // An agent that only reads its tools when it starts.
    yield* sessions.acknowledgeCatalogEndpoint((yield* sessions.read(running))!);
    const needsRestart = application.requiresRestart({
      threadId: running,
      projectId,
      harnessInstanceId,
    });
    assert.isFalse(yield* needsRestart);
    asked.length = 0;

    yield* application.announceSignIns(running);
    assert.deepStrictEqual(asked, [
      { threadId: running, refused: false, server: "Tickets", ...target },
    ]);
    const signIn = Effect.gen(function* () {
      const { server: _server, threadId: _thread, refused: _refused, ...card } = asked.pop()!;
      const { authorizationUrl } = yield* client.oauthBegin(card, authSessionId, redirectOrigin);
      yield* oauth.completeCallback(new Request(approve(authorizationUrl)));
    });
    yield* signIn;
    assert.deepStrictEqual((yield* failureIn(running)).failures, []);
    assert.isTrue(yield* needsRestart);
    yield* application.announceSignIns(running);
    assert.lengthOf(asked, 0);

    // The server withdraws the sign-in while the agent works.
    const { agent } = yield* connectAgent(running);
    upstream.refuse(true);
    const refused = yield* Effect.promise(() =>
      agent.callTool({ name: "tickets__count" }).then(
        () => "answered",
        (cause: Error) => cause.message,
      ),
    );
    assert.include(refused, "Sign in to Tickets in X Code");
    assert.deepStrictEqual(
      asked.map((ask) => ask.refused),
      [true],
    );
    // X Code still holds a sign-in here, which is no use while the server turns it down.
    const { status } = yield* client.oauthStatus(target, authSessionId);
    assert.strictEqual(status, "not-connected");
    upstream.refuse(false);
    yield* signIn;
    assert.deepStrictEqual((yield* failureIn(running)).failures, []);
    yield* Effect.promise(() => agent.callTool({ name: "tickets__count" }));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("an agent adds, changes, switches and removes servers in Resources", () =>
  Effect.gen(function* () {
    const running = thread("one");
    const { client, upstream, signIn, target } = yield* setup([running]);
    const agents = yield* McpCatalogAgentServers.McpCatalogAgentServers;
    const asked = yield* Asked;
    const secrets = yield* Queue.unbounded<string>();
    const save = (
      name: string,
      server: McpCatalogAgentServers.McpServerInput | null,
      options: {
        readonly project?: boolean;
        readonly check?: Effect.Effect<void, OrchestratorMcpFailure>;
      } = {},
    ) =>
      agents.save({
        projectId: options.project ? projectId : undefined,
        name,
        server,
        check: options.check ?? Effect.void,
        readSecret: (ref) =>
          Effect.sync(() => {
            Queue.offerUnsafe(secrets, ref);
            return "typed-secret";
          }),
      });
    const key = { secretRef: SecretRef.make("key") };
    const tickets = { enabled: true, url: upstream.url, headers: { "X-Key": { stored: true } } };
    assert.deepStrictEqual(yield* agents.list(undefined), {
      Tickets: { ...tickets, needsUserSignIn: true },
    });

    // The server says it takes a sign-in, which the agent's thread then asks for.
    yield* signIn;
    asked.length = 0;
    // Resources fills in the variables, in the address too.
    const deskUrl = upstream.url.replace(/:(\d+)/, ":${DESK_PORT:-$1}");
    assert.isTrue(
      yield* save("desk", {
        url: deskUrl,
        headers: { "X-Key": key, "X-Team": "team ${TEAM:-blue}" },
      }),
    );
    assert.deepStrictEqual(
      asked.map(({ server }) => server),
      ["desk"],
    );
    const open = {
      url: `${upstream.url.replace("/mcp", "/open")}?team=\${TEAM:-blue}`,
      headers: {},
    };
    yield* save("open", open);
    assert.deepStrictEqual((yield* failureIn(running)).serves, ["Tickets", "desk", "open"]);
    assert.lengthOf((yield* failureIn(running)).failures!, 1);
    assert.deepStrictEqual(yield* agents.list(undefined), {
      Tickets: tickets,
      desk: {
        ...tickets,
        url: deskUrl,
        headers: { "X-Key": { stored: true }, "X-Team": "team ${TEAM:-blue}" },
        needsUserSignIn: true,
      },
      open: { enabled: true, ...open },
    });

    // Keeping what is stored keeps the sign-in too.
    yield* save("tickets", { url: upstream.url, headers: { "X-Key": { stored: true } } });
    const { status } = yield* client.oauthStatus(target, authSessionId);
    assert.strictEqual(status, "connected");
    const refused = yield* save("tickets", {
      url: upstream.url,
      headers: { "X-Other": { stored: true } },
    }).pipe(Effect.flip);
    assert.include(refused.message, "No secret is stored for X-Other");

    // Resources can't hold this one, so no one-use secret is read for it.
    yield* Queue.clear(secrets);
    const plain = { url: "http://nas.example/mcp", headers: { "X-Key": key } };
    for (const name of ["plain", "open"])
      assert.include((yield* save(name, plain).pipe(Effect.flip)).message, "an https:// `url`");
    assert.lengthOf(yield* Queue.clear(secrets), 0);
    yield* save("plain", { url: plain.url });
    yield* save("plain", null);

    // Authority that ends while the save waits stops it.
    const ended = new OrchestratorMcpFailure({ code: "capability_denied", message: "ended" });
    assert.strictEqual(
      yield* save("open", null, { check: Effect.fail(ended) }).pipe(Effect.flip),
      ended,
    );

    yield* save("open", { enabled: false }, { project: true });
    yield* save("own", { command: "own-tool", eager: true }, { project: true });
    assert.deepStrictEqual(yield* agents.list(projectId), {
      open: { enabled: false },
      own: { enabled: true, command: "own-tool", args: [], eager: true, env: {} },
    });
    assert.isFalse(yield* save("nothing", { enabled: false }, { project: true }));
    yield* save("open", null, { project: true });
    yield* save("own", null, { project: true });
    assert.deepStrictEqual(yield* agents.list(projectId), {});
    for (const name of ["open", "desk", "Tickets"]) yield* save(name, null);
    assert.deepStrictEqual(yield* agents.list(undefined), {});
    assert.strictEqual(yield* secretFiles, 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("moves the servers of settings.json with their secrets, sign-ins and switches", () =>
  Effect.gen(function* () {
    const { client, upstream, sql } = yield* setup([thread("before")]);
    const move = yield* McpToolsServersMove;
    const settings = yield* ServerSettings.ServerSettingsService;
    const engine = yield* McpClientOAuth.McpClientOAuth;
    const agents = yield* McpCatalogAgentServers.McpCatalogAgentServers;
    const catalog = yield* McpCatalogService.McpCatalogService;
    yield* client.write(
      {
        scope: "global",
        scopeId: environmentId,
        expectedRevision: 1,
        operation: { type: "remove", logicalServerId: serverId },
      },
      authSessionId,
    );

    const key = (value: string) => ({ name: "X-Key", value, sensitive: true });
    const http = (path: string, headers: ReadonlyArray<ReturnType<typeof key>> = []) => ({
      type: "http" as const,
      url: upstream.url.replace("/mcp", path),
      headers,
    });
    const tickets = {
      name: McpServerName.make("tickets"),
      transport: http("/mcp", [key("typed-secret")]),
    };
    const { authorizationUrl } = yield* engine.start(tickets);
    yield* engine.complete(tickets, approve(authorizationUrl).toString());
    // Down for now, at an address where it answers later.
    const late = yield* mcpServer("https://unused.example").pipe(Effect.scoped);
    const watcher = {
      type: "stdio" as const,
      command: "watch",
      args: ["-v"],
      env: [{ ...key("s3cret"), name: "WATCH_KEY" }],
    };
    const before = yield* settings.updateSettings({
      mcpServers: {
        tickets: { enabled: true, transport: tickets.transport },
        watcher: { enabled: false, transport: watcher },
        open: { enabled: true, transport: http("/open") },
        nas: {
          enabled: true,
          transport: { type: "http", url: "http://nas.example/mcp", headers: [key("x")] },
        },
        gone: {
          enabled: true,
          transport: { type: "http", url: late.url, headers: [] },
        },
      },
      eagerMcpServers: ["watcher"],
      dismissedMcpSignIns: ["open"],
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            tickets: { enabled: false },
            watcher: { enabled: true, transport: { ...watcher, command: "own-watch" } },
            local: { enabled: true, transport: http("/open") },
          },
        },
        [ProjectId.make("deleted")]: { mcpServers: { tickets: { enabled: false } } },
      },
    });
    // The thread had its own switches, by name.
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${'{"toolOverrides":{"mcpServers":{"open":false,"tickets":true}}}'}`;

    yield* move.run;

    const left = yield* settings.getSettings;
    assert.deepStrictEqual(Object.keys(left.mcpServers), ["nas"]);
    assert.deepStrictEqual(left.projectSettingsOverrides[projectId]?.mcpServers, {});
    assert.deepStrictEqual(left.eagerMcpServers, []);
    // The agents' own server of this name stays hidden, as it was.
    assert.deepStrictEqual(left.disabledAgentMcpServers, ["tickets"]);
    assert.deepStrictEqual(
      new Map(yield* move.notMoved),
      new Map([["nas", "needs-https" as const]]),
    );
    const stored = { stored: true };
    // The sign-in came along, so none is asked for.
    assert.deepStrictEqual(yield* agents.list(undefined), {
      tickets: { enabled: true, url: upstream.url, headers: { "X-Key": stored } },
      watcher: {
        enabled: false,
        command: "watch",
        args: ["-v"],
        eager: true,
        env: { WATCH_KEY: stored },
      },
      gone: { enabled: true, url: late.url, headers: {} },
      open: { enabled: true, url: http("/open").url, headers: {} },
    });
    assert.isFalse(yield* engine.holdsToken(tickets));
    assert.deepStrictEqual(yield* agents.list(projectId), {
      tickets: { enabled: false },
      watcher: {
        enabled: true,
        command: "own-watch",
        args: ["-v"],
        eager: true,
        env: { WATCH_KEY: stored },
      },
      local: { enabled: true, url: http("/open").url, headers: {} },
    });
    const snapshot = yield* catalog.activeSessionForThread(thread("before"));
    assert.deepStrictEqual(
      Object.fromEntries(snapshot!.desired.map(({ name, enabled }) => [name, enabled])),
      { tickets: true, watcher: true, open: false, gone: true, local: true },
    );
    const open = snapshot!.desired.find(({ name }) => name === "open")!;
    assert.deepStrictEqual(left.dismissedMcpSignIns, [open.logicalServerId]);

    // As after a stop between the copy and the removal: the same servers count as moved.
    const revisions = Effect.map(
      catalog.read(
        { scope: "global", scopeId: environmentId },
        { environmentId, scopes: [AuthOrchestrationReadScope] },
      ),
      ({ revision }) => revision,
    );
    const revision = yield* revisions;
    const again = {
      tickets: before.mcpServers[tickets.name]!,
      open: before.mcpServers[McpServerName.make("open")]!,
    };
    yield* settings.updateSettings({ mcpServers: again });
    yield* move.run;
    assert.strictEqual(yield* revisions, revision);
    assert.deepStrictEqual(Object.keys((yield* settings.getSettings).mcpServers), ["nas"]);
    // Another secret makes it another server, which goes in beside the first.
    yield* settings.updateSettings({
      mcpServers: { tickets: { enabled: true, transport: http("/mcp", [key("other")]) } },
    });
    yield* move.run;
    assert.deepStrictEqual(Object.keys((yield* settings.getSettings).mcpServers), ["nas"]);
    const both = yield* agents.list(undefined);
    assert.deepStrictEqual(both["tickets"], {
      enabled: true,
      url: upstream.url,
      headers: { "X-Key": stored },
    });
    assert.isDefined(both["tickets-2"]);

    // Once it answers, it turns out to take a sign-in, which the thread then asks for.
    const asked = yield* Asked;
    asked.length = 0;
    yield* move.settle;
    assert.notInclude((yield* agents.list(undefined))["gone"], { needsUserSignIn: true });
    const issuer = yield* oauthServer();
    yield* mcpServer(issuer.base, Number(new URL(late.url).port));
    yield* move.settle;
    assert.include((yield* agents.list(undefined))["gone"], { needsUserSignIn: true });
    assert.include(
      asked.map(({ server }) => server),
      "gone",
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("gives threads a policy's server, which nobody can change or stand in for", () =>
  Effect.gen(function* () {
    const running = thread("one");
    const { client, upstream, sql } = yield* setup([running]);
    const move = yield* McpToolsServersMove;
    const settings = yield* ServerSettings.ServerSettingsService;
    const catalog = yield* McpCatalogService.McpCatalogService;
    const desk = McpServerName.make("desk");
    const url = upstream.url.replace("/mcp", "/open");
    // The user had a server of this name before the policy came.
    yield* sql`UPDATE xcode_workflow_v2_mcp_catalog_scopes SET definitions_json=replace(definitions_json,'"Tickets"','"Desk"')`;
    const names = Effect.map(catalog.activeSessionForThread(running), (snapshot) =>
      snapshot!.desired.map(({ name, managed, enabled }) => [name, managed === true, enabled]),
    );
    assert.deepStrictEqual(yield* names, []);

    yield* settings.updateSettings({
      mcpServers: { [desk]: { enabled: true, transport: { type: "http", url, headers: [] } } },
    });
    yield* move.run;
    assert.deepStrictEqual(yield* names, [["desk", true, true]]);
    assert.deepStrictEqual([...(yield* move.fromPolicy)], ["desk"]);
    // It stays in the policy, and another pass finds nothing to do.
    assert.isDefined((yield* settings.getSettings).mcpServers[desk]);
    const read = (scope: "global" | "project", scopeId: string) =>
      client.read({ scope, scopeId }, authSessionId);
    const before = yield* read("global", environmentId);
    yield* move.run;
    assert.strictEqual((yield* read("global", environmentId)).revision, before.revision);

    const managed = before.definitions.find((definition) => definition.managed)!;
    const definition = {
      name: managed.name,
      enabled: true,
      harnessInstanceIds: [],
      allHarnesses: true,
      transport: { type: "stdio" as const, command: "own", args: [], env: [] },
    };
    const refused = Effect.fnUntraced(function* (
      scope: "global" | "project",
      operation: McpCatalogWriteInput["operation"],
    ) {
      const scopeId = scope === "global" ? environmentId : projectId;
      const { revision: expectedRevision } = yield* read(scope, scopeId);
      const error = yield* client
        .write({ scope, scopeId, expectedRevision, operation }, authSessionId)
        .pipe(Effect.flip);
      assert.include(error.message, "Managed by Example Corp");
    });
    const { logicalServerId } = managed;
    yield* refused("global", { type: "update", logicalServerId, definition });
    yield* refused("global", { type: "remove", logicalServerId });
    yield* refused("project", { type: "create", definition });
    yield* refused("project", {
      type: "put-override",
      override: {
        id: McpCatalogOverrideId.make("off"),
        scope: "project",
        scopeId: projectId,
        targetId: logicalServerId,
        enabled: false,
      },
    });
    // Other servers stay the user's own.
    yield* client.write(
      {
        scope: "project",
        scopeId: projectId,
        expectedRevision: 0,
        operation: {
          type: "create",
          definition: { ...definition, name: McpCatalogName.make("own") },
        },
      },
      authSessionId,
    );
    assert.deepStrictEqual(yield* names, [
      ["desk", true, true],
      ["own", false, true],
    ]);

    yield* settings.updateSettings({ mcpServers: { [desk]: null } });
    yield* move.run;
    assert.deepStrictEqual(yield* names, [["own", false, true]]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerUnder({ organization: "Example Corp", lockedSettings: ["mcpServers.desk"] }),
    ),
  ),
);

it.live("a policy that locks the whole list leaves only its own servers", () =>
  Effect.gen(function* () {
    const running = thread("one");
    // The policy refuses the server this would add.
    const refused = yield* setup([running]).pipe(Effect.flip);
    assert.include(refused.message, "Managed by Example Corp");
  }).pipe(
    Effect.scoped,
    Effect.provide(layerUnder({ organization: "Example Corp", lockedSettings: ["mcpServers"] })),
  ),
);
