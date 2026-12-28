import * as AssistantResources from "../assistants/AssistantNativeResources.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PluginService from "../plugins/PluginService.ts";
import {
  EMPTY_PLUGIN_CALL_CONTEXT,
  PLUGIN_LIMITS,
  PluginRequestError,
  type McpCatalogServerFailure,
  type McpCatalogSessionId,
  type McpServerId,
  type PluginId,
  type HarnessInstanceId,
  type ResolvedMcpCatalogEntry,
  type ThreadId,
} from "@xcode/contracts";
import {
  parsePluginResourceUri,
  parsePluginToolName,
  pluginAgentTools,
  pluginResourceUri,
  pluginToolPolicyKey,
} from "@xcode/shared/pluginManifest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  CancelledNotificationSchema,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as AliasStore from "./McpCatalogAliasStore.ts";
import * as Registry from "./McpSessionRegistry.ts";
import {
  describeProjectMcpFailure,
  needsProjectMcpSignIn,
  PROJECT_MCP_HANDSHAKE_TIMEOUT_MS,
} from "./ProjectMcpConnection.ts";
import * as Proxy from "./ProjectMcpProxyRegistry.ts";
import {
  type CatalogAliases,
  catalogAliases,
  namespaceName,
  namespaceResourceUri,
  namespaceResourceTemplate,
  denamespaceResourceUri,
  namespaceContentUris,
  namespaceTool,
  splitNamespacedName,
} from "./ProjectMcpBroker.ts";

export interface RegisterCatalogSessionInput {
  readonly catalogSessionId: McpCatalogSessionId;
  readonly threadId: ThreadId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly harnessSessionId: string;
  readonly runtimeId: string;
  readonly revision: number;
  readonly entries: ReadonlyArray<ResolvedMcpCatalogEntry>;
  /** The thread's folder, where commands without a folder of their own run. */
  readonly workspaceCwd?: string | undefined;
}
export interface McpCatalogGatewaySession extends RegisterCatalogSessionInput {
  readonly failures: ReadonlyArray<McpCatalogServerFailure>;
}
export class McpCatalogGatewayError extends Schema.TaggedError<McpCatalogGatewayError>()(
  "McpCatalogGatewayError",
  {},
) {
  override get message(): string {
    return "MCP catalog apply failed.";
  }
}
export interface McpCatalogGatewayShape {
  readonly registerCatalogSession: (
    input: RegisterCatalogSessionInput,
  ) => Effect.Effect<McpCatalogGatewaySession, McpCatalogGatewayError>;
  readonly applyCatalogRevision: (
    input: RegisterCatalogSessionInput,
  ) => Effect.Effect<McpCatalogGatewaySession, McpCatalogGatewayError>;
  readonly resolveCatalogSession: (
    id: McpCatalogSessionId,
  ) => Effect.Effect<McpCatalogGatewaySession | undefined>;
  readonly resolveHarnessSession: (
    identity: string,
    id?: McpCatalogSessionId,
  ) => Effect.Effect<McpCatalogGatewaySession | undefined>;
  readonly handle: (
    identity: string,
    pathIdentity: string,
    request: Request,
  ) => Effect.Effect<Response>;
  /** Notices for an agent's open connection, until its credential is revoked. */
  readonly notices: (identity: string) => Stream.Stream<CatalogNotice>;
  /** Whether an agent hears of changes itself, so it needs no new session for them. */
  readonly isListening: (identity: string) => boolean;
  /** Tells an agent that listens to list its tools again. */
  readonly announceTools: (identity: string) => Effect.Effect<void>;
  /** Hears of calls a server refused for want of a sign-in. Returns the unsubscribe. */
  readonly onSignInRefused: (
    listener: (session: McpCatalogGatewaySession, id: McpServerId) => Effect.Effect<void>,
  ) => () => void;
  /** Hears which revision's tools an agent has listed. Returns the unsubscribe. */
  readonly onToolsListed: (
    listener: (session: RegisterCatalogSessionInput) => Effect.Effect<void>,
  ) => () => void;
  readonly revokeRuntime: (identity: string) => Effect.Effect<void>;
  readonly disposeCatalogSession: (id: McpCatalogSessionId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
  /** Hears when a server of an applied catalog stops or starts working. Returns the unsubscribe. */
  readonly onFailuresChanged: (listener: (threadId: ThreadId) => Effect.Effect<void>) => () => void;
}
export class McpCatalogGateway extends Context.Service<McpCatalogGateway, McpCatalogGatewayShape>()(
  "xcode/mcp/McpCatalogGateway",
) {}
const LIST_NOTICES = [
  "notifications/tools/list_changed",
  "notifications/prompts/list_changed",
  "notifications/resources/list_changed",
] as const;
export interface CatalogNotice {
  readonly jsonrpc: "2.0";
  readonly method: (typeof LIST_NOTICES)[number];
}
const noticeOf = (method: CatalogNotice["method"]): CatalogNotice => ({ jsonrpc: "2.0", method });
/** What a connection was made from: a call on it can go on while this stays the same. */
const entryKey = ({ logicalServerId, transportDefinitionId, transport }: ResolvedMcpCatalogEntry) =>
  JSON.stringify([logicalServerId, transportDefinitionId, transport]);
type ServerFailure = Omit<McpCatalogServerFailure, "logicalServerId">;
interface Generation {
  readonly session: RegisterCatalogSessionInput;
  /** Servers agents do without, and why. The rest of the generation still serves. */
  readonly failures: Map<McpServerId, ServerFailure>;
  readonly scope: Scope.Closeable;
  readonly connections: ReadonlyArray<
    Proxy.ProjectMcpConnection & { readonly scope: Scope.Closeable }
  >;
  readonly aliases: CatalogAliases;
  active: number;
  retired: boolean;
  drained: Array<() => void>;
}
export const PLUGIN_MUTATION_REFUSED_MESSAGE =
  "This tool changes state; the thread needs full access.";
const TOOLS_FAILED_REASON = "The server connected but didn't list its tools.";
/** The agent's own limit decides, and a call it gives up on is cancelled; this only frees a stuck one. */
const TOOL_TIMEOUT_MS = 65 * 60_000;
const DISCOVERY_OPTIONS = { timeout: PROJECT_MCP_HANDSHAKE_TIMEOUT_MS };
const UNKNOWN_ITEM_MESSAGE = "Unknown MCP catalog item.";
const UNKNOWN_RESOURCE_MESSAGE = "Unknown MCP catalog resource.";
const ASSISTANT_TOOL_REFUSED_MESSAGE = "This tool is not selected in the assistant configuration.";
const ASSISTANT_RESOURCE_REFUSED_MESSAGE =
  "Assistant resource access requires a configured selection.";
class McpCatalogPluginRefusal extends Schema.TaggedError<McpCatalogPluginRefusal>()(
  "McpCatalogPluginRefusal",
  { message: Schema.String },
) {}
interface PluginSource {
  readonly catalog: () => Promise<ReadonlyArray<PluginService.PluginAgentCatalogEntry>>;
  /** Resolves to the operation's JSON result text; rejects with the refusal the agent sees. */
  readonly call: (
    request: {
      readonly pluginId: PluginId;
      readonly target:
        | { readonly kind: "tool"; readonly operation: string; readonly input: unknown }
        | { readonly kind: "resource"; readonly name: string };
    },
    signal: AbortSignal,
  ) => Promise<string>;
}
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// A resource reads through an agent operation, so a panel-only operation is never exposed.
const readableResources = (entry: PluginService.PluginAgentCatalogEntry) =>
  entry.resources.filter((item) =>
    entry.operations.some((operation) => operation.name === item.operation && operation.agent),
  );
const unauthorized = () =>
  new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
const MAX_DISCOVERY_PAGES = 100;
const MAX_DISCOVERY_ITEMS = 10_000;
const collectCatalogPages = async <A>(
  load: (
    cursor?: string,
  ) => Promise<{ readonly items: ReadonlyArray<A>; readonly nextCursor?: string | undefined }>,
): Promise<ReadonlyArray<A>> => {
  const items: A[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let pageCount = 0; pageCount < MAX_DISCOVERY_PAGES; pageCount += 1) {
    const page = await load(cursor).catch(() => {
      throw new Error("MCP upstream request failed.");
    });
    items.push(...page.items);
    if (items.length > MAX_DISCOVERY_ITEMS)
      throw new Error("MCP upstream discovery limit exceeded.");
    cursor = page.nextCursor;
    if (!cursor) return items;
    if (cursors.has(cursor)) throw new Error("MCP upstream repeated a cursor.");
    cursors.add(cursor);
  }
  throw new Error("MCP upstream discovery limit exceeded.");
};
const sessionOf = ({ session, failures }: Generation): McpCatalogGatewaySession => ({
  ...session,
  failures: [...failures].map(([logicalServerId, failure]) => ({ logicalServerId, ...failure })),
});
const decodeProgressCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.Literal("tools/call"),
      params: Schema.Struct({
        _meta: Schema.Struct({ progressToken: Schema.Union([Schema.String, Schema.Number]) }),
      }),
    }),
  ),
);
/** The response, with `done` run once its body was read to the end or given up on. */
const whenRead = (response: Response, ended: () => void): Response => {
  // Giving up settles a read that is still open, which ends it a second time.
  let open = true;
  const done = () => {
    if (open) ended();
    open = false;
  };
  if (response.body === null) {
    done();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const chunk = await reader.read();
        if (!chunk.done) return controller.enqueue(chunk.value);
        controller.close();
      } catch (cause) {
        controller.error(cause);
      }
      done();
    },
    cancel: async (reason) => {
      done();
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, headers: response.headers });
};
const makeServer = (
  generation: Generation,
  policy: () => Promise<ReadonlyArray<string> | undefined>,
  plugins: PluginSource,
  inflight: Map<RequestId, AbortController>,
  failuresChanged: () => void,
  signInRefused: (id: McpServerId) => void,
  toolsListed: () => void,
) => {
  const setFailure = (id: McpServerId, failure: ServerFailure | undefined) => {
    if (generation.failures.get(id)?.reason === failure?.reason) return;
    if (failure === undefined) generation.failures.delete(id);
    else generation.failures.set(id, failure);
    failuresChanged();
  };
  const startFailureOf = (connection: Proxy.ProjectMcpConnection): ServerFailure | undefined => {
    const reason = connection.startFailure?.();
    return reason === undefined ? undefined : { reason };
  };
  const signInFailureOf = (
    { entry }: Proxy.ProjectMcpConnection,
    cause: unknown,
  ): ServerFailure | undefined =>
    needsProjectMcpSignIn(cause, entry.transport)
      ? { reason: describeProjectMcpFailure(cause, entry.transport), signIn: true }
      : undefined;
  /** Runs a request on one server. The agent and the user hear why its server is of no use now. */
  const upstream = async <A>(connection: Proxy.ProjectMcpConnection, run: () => Promise<A>) => {
    const { logicalServerId, name } = connection.entry;
    try {
      const result = await run();
      if (connection.startFailure || generation.failures.get(logicalServerId)?.signIn)
        setFailure(logicalServerId, undefined);
      return result;
    } catch (cause) {
      const signIn = signInFailureOf(connection, cause);
      const failure = signIn ?? startFailureOf(connection);
      if (failure === undefined) throw new Error("MCP upstream request failed.", { cause });
      setFailure(logicalServerId, failure);
      if (signIn !== undefined) {
        signInRefused(logicalServerId);
        throw new Error(`Sign in to ${name} in X Code, then try again.`, { cause });
      }
      throw new Error(`${name} is not connected: ${failure.reason}`, { cause });
    }
  };
  const server = new Server(
    { name: "xcode-catalog", version: "1" },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    },
  );
  // Each HTTP request gets its own Server, so a cancel notification arrives on a different
  // instance than the call it names; the session-wide map lets it reach that call.
  server.setNotificationHandler(CancelledNotificationSchema, (notification) => {
    const { requestId, reason } = notification.params;
    if (requestId !== undefined) inflight.get(requestId)?.abort(reason);
  });
  const cancellable = async <A>(
    extra: { readonly requestId: RequestId; readonly signal: AbortSignal },
    run: (signal: AbortSignal) => Promise<A>,
  ) => {
    const controller = new AbortController();
    // Closing the answered request aborts `extra`, which must not cancel a call that is over.
    const abort = () => controller.abort(extra.signal.reason);
    if (extra.signal.aborted) abort();
    extra.signal.addEventListener("abort", abort);
    inflight.set(extra.requestId, controller);
    try {
      return await run(controller.signal);
    } finally {
      extra.signal.removeEventListener("abort", abort);
      if (inflight.get(extra.requestId) === controller) inflight.delete(extra.requestId);
    }
  };
  const alias = (entry: ResolvedMcpCatalogEntry) =>
    generation.aliases.byServer.get(entry.logicalServerId)!.alias;
  const byAlias = new Map(
    generation.connections.map((connection) => [alias(connection.entry), connection]),
  );
  // One server that hangs or refuses a list must not take the others' items with it.
  const discover = async <A>(
    kind: "tools" | "resources" | "prompts",
    list: (connection: Proxy.ProjectMcpConnection) => Promise<ReadonlyArray<A>>,
  ) => {
    const found = await Promise.all(
      generation.connections
        .filter(({ client }) => client.getServerCapabilities()?.[kind])
        .map(async (connection) => {
          const { logicalServerId } = connection.entry;
          try {
            const items = await list(connection);
            if (kind === "tools") setFailure(logicalServerId, startFailureOf(connection));
            return items;
          } catch (cause) {
            // Servers may leave out optional lists, but one without its tools is of no use.
            if (kind === "tools")
              setFailure(
                logicalServerId,
                signInFailureOf(connection, cause) ??
                  startFailureOf(connection) ?? { reason: TOOLS_FAILED_REASON },
              );
            return [];
          }
        }),
    );
    const items = found.flat();
    if (items.length > MAX_DISCOVERY_ITEMS)
      throw new Error("MCP upstream discovery limit exceeded.");
    return items;
  };
  const named = (name: string) => {
    const parts = splitNamespacedName(name);
    const connection = parts && byAlias.get(parts.alias);
    const missing = generation.session.entries.find(
      (entry) =>
        connection === undefined &&
        generation.failures.has(entry.logicalServerId) &&
        alias(entry) === parts?.alias,
    );
    if (missing)
      throw new Error(
        `${missing.name} is not connected: ${generation.failures.get(missing.logicalServerId)?.reason}`,
      );
    if (parts === undefined || connection === undefined)
      throw new Error("Unknown MCP catalog item.");
    return { ...connection, name: parts.name };
  };
  const resource = (uri: string) => {
    for (const connection of generation.connections) {
      const upstream = denamespaceResourceUri(connection.entry.logicalServerId, uri);
      if (upstream !== undefined) return { ...connection, uri: upstream };
    }
    throw new Error("Unknown MCP catalog resource.");
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const allowed = await policy();
    const upstreamTools = await discover("tools", async ({ entry, client }) => {
      const upstream = await collectCatalogPages(async (cursor) => {
        const page = await client.listTools(cursor ? { cursor } : {}, DISCOVERY_OPTIONS);
        return { items: page.tools, nextCursor: page.nextCursor };
      });
      return upstream
        .filter(
          (tool) =>
            allowed === undefined ||
            allowed.includes(`${entry.transportDefinitionId}:${tool.name}`),
        )
        .map((tool) => namespaceTool(entry.logicalServerId, alias(entry), tool));
    });
    const pluginTools = [];
    for (const entry of await plugins.catalog())
      pluginTools.push(
        ...pluginAgentTools({
          id: entry.pluginId,
          backend: {
            operations: entry.operations.filter(
              (operation) =>
                allowed === undefined ||
                allowed.includes(pluginToolPolicyKey(entry.pluginId, operation.name)),
            ),
          },
        }),
      );
    toolsListed();
    return { tools: [...upstreamTools, ...pluginTools] };
  });
  server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    cancellable(extra, async (signal) => {
      const plugin = parsePluginToolName(request.params.name);
      if (plugin !== undefined) {
        const allowed = await policy();
        if (
          allowed !== undefined &&
          !allowed.includes(pluginToolPolicyKey(plugin.pluginId, plugin.operation))
        )
          throw new Error(ASSISTANT_TOOL_REFUSED_MESSAGE);
        const text = await plugins.call(
          {
            pluginId: plugin.pluginId,
            target: {
              kind: "tool",
              operation: plugin.operation,
              input: request.params.arguments ?? {},
            },
          },
          signal,
        );
        return { content: [{ type: "text" as const, text }] };
      }
      const target = named(request.params.name);
      const allowed = await policy();
      if (
        allowed !== undefined &&
        !allowed.includes(`${target.entry.transportDefinitionId}:${target.name}`)
      )
        throw new Error(ASSISTANT_TOOL_REFUSED_MESSAGE);
      const progressToken = request.params._meta?.progressToken;
      const result = await upstream(target, () =>
        target.client.callTool({ ...request.params, name: target.name }, undefined, {
          signal,
          timeout: TOOL_TIMEOUT_MS,
          ...(progressToken === undefined
            ? {}
            : {
                onprogress: (progress) =>
                  void extra
                    .sendNotification({
                      method: "notifications/progress",
                      params: { ...progress, progressToken },
                    })
                    // The agent may have left; the call ends by itself then.
                    .catch(() => undefined),
              }),
        }),
      );
      return namespaceContentUris(target.entry.logicalServerId, result) as typeof result;
    }),
  );
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    if ((await policy()) !== undefined) return { resources: [] };
    const resources = await discover("resources", async ({ entry, client }) => {
      const upstream = await collectCatalogPages(async (cursor) => {
        const page = await client.listResources(cursor ? { cursor } : {}, DISCOVERY_OPTIONS);
        return { items: page.resources, nextCursor: page.nextCursor };
      });
      return upstream.map((item) => ({
        ...item,
        uri: namespaceResourceUri(entry.logicalServerId, item.uri),
        name: namespaceName(alias(entry), item.name),
      }));
    });
    for (const entry of await plugins.catalog())
      resources.push(
        ...readableResources(entry).map((item) => ({
          uri: pluginResourceUri(entry.pluginId, item.name),
          name: item.name,
          title: item.title,
          mimeType: "application/json",
        })),
      );
    return { resources };
  });
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    if ((await policy()) !== undefined) return { resourceTemplates: [] };
    const resourceTemplates = await discover("resources", async ({ entry, client }) => {
      const upstream = await collectCatalogPages(async (cursor) => {
        const page = await client.listResourceTemplates(
          cursor ? { cursor } : {},
          DISCOVERY_OPTIONS,
        );
        return { items: page.resourceTemplates, nextCursor: page.nextCursor };
      });
      return upstream.map((item) => ({
        ...item,
        uriTemplate: namespaceResourceTemplate(entry.logicalServerId, item.uriTemplate),
        name: namespaceName(alias(entry), item.name),
      }));
    });
    return { resourceTemplates };
  });
  server.setRequestHandler(ReadResourceRequestSchema, (request, extra) =>
    cancellable(extra, async (signal) => {
      if ((await policy()) !== undefined) throw new Error(ASSISTANT_RESOURCE_REFUSED_MESSAGE);
      const plugin = parsePluginResourceUri(request.params.uri);
      if (plugin !== undefined) {
        const text = await plugins.call(
          { pluginId: plugin.pluginId, target: { kind: "resource", name: plugin.name } },
          signal,
        );
        return { contents: [{ uri: request.params.uri, mimeType: "application/json", text }] };
      }
      const target = resource(request.params.uri);
      const result = await upstream(target, () =>
        target.client.readResource({ uri: target.uri }, { signal }),
      );
      return namespaceContentUris(target.entry.logicalServerId, result) as typeof result;
    }),
  );
  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    if ((await policy()) !== undefined) return { prompts: [] };
    const prompts = await discover("prompts", async ({ entry, client }) => {
      const upstream = await collectCatalogPages(async (cursor) => {
        const page = await client.listPrompts(cursor ? { cursor } : {}, DISCOVERY_OPTIONS);
        return { items: page.prompts, nextCursor: page.nextCursor };
      });
      return upstream.map((item) => ({ ...item, name: namespaceName(alias(entry), item.name) }));
    });
    return { prompts };
  });
  server.setRequestHandler(GetPromptRequestSchema, (request, extra) =>
    cancellable(extra, async (signal) => {
      if ((await policy()) !== undefined)
        throw new Error("Assistant prompt access requires a configured selection.");
      const target = named(request.params.name);
      const result = await upstream(target, () =>
        target.client.getPrompt({ ...request.params, name: target.name }, { signal }),
      );
      return namespaceContentUris(target.entry.logicalServerId, result) as typeof result;
    }),
  );
  return server;
};

const make = Effect.gen(function* () {
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const resourcePolicy = yield* AssistantResources.AssistantNativeResources;
  const proxy = yield* Proxy.ProjectMcpProxyRegistry;
  const registry = yield* Registry.McpSessionRegistry;
  const plugins = yield* PluginService.PluginService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const aliasStore = yield* AliasStore.McpCatalogAliasStore;
  const unavailablePlugin = (pluginId: PluginId, missing: string) =>
    Effect.flatMap(plugins.list, (snapshot) => {
      const record = snapshot.installed.find((candidate) => candidate.pluginId === pluginId);
      return Effect.fail(
        new McpCatalogPluginRefusal({
          message:
            record !== undefined && !record.enabled
              ? `Plugin "${record.name}" is disabled.`
              : missing,
        }),
      );
    });
  const callPlugin = Effect.fn("McpCatalogGateway.callPlugin")(function* (
    threadId: ThreadId,
    request: Parameters<PluginSource["call"]>[0],
  ) {
    const { pluginId, target } = request;
    yield* Effect.annotateCurrentSpan({ pluginId, kind: target.kind });
    const missing = target.kind === "tool" ? UNKNOWN_ITEM_MESSAGE : UNKNOWN_RESOURCE_MESSAGE;
    const entry = (yield* plugins.agentCatalog).find(
      (candidate) => candidate.pluginId === pluginId,
    );
    if (entry === undefined) return yield* unavailablePlugin(pluginId, missing);
    const operationName =
      target.kind === "tool"
        ? target.operation
        : readableResources(entry).find((item) => item.name === target.name)?.operation;
    if (operationName === undefined)
      return yield* new McpCatalogPluginRefusal({ message: missing });
    const declared = entry.operations.find(
      (operation) => operation.name === operationName && operation.agent,
    );
    if (declared === undefined)
      return yield* new PluginRequestError({ reason: "unknown-operation" });
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const context = PluginService.pluginCallContextFromShell(shell);
    if (
      declared.mutates &&
      (context === null ||
        shell?.runtimeMode !== "full-access" ||
        shell.interactionMode !== "default")
    )
      return yield* new McpCatalogPluginRefusal({ message: PLUGIN_MUTATION_REFUSED_MESSAGE });
    const result = yield* plugins
      .callOperation({
        pluginId,
        operation: declared.name,
        input: target.kind === "tool" ? target.input : {},
        caller: "agent",
        context: context ?? EMPTY_PLUGIN_CALL_CONTEXT,
      })
      .pipe(
        Effect.catchTags({
          PluginRequestError: (error) =>
            error.reason === "disabled" ? unavailablePlugin(pluginId, missing) : Effect.fail(error),
        }),
      );
    const text = yield* encodeJson(result ?? null).pipe(
      Effect.mapError(() => new PluginRequestError({ reason: "operation-failed" })),
    );
    if (new TextEncoder().encode(text).byteLength > PLUGIN_LIMITS.maxPayloadBytes)
      return yield* new PluginRequestError({ reason: "too-large" });
    return text;
  });
  const sessions = new Map<McpCatalogSessionId, Generation>();
  const inflight = new Map<string, Map<RequestId, AbortController>>();
  const failureListeners = new Set<(threadId: ThreadId) => Effect.Effect<void>>();
  const refusalListeners = new Set<
    (session: McpCatalogGatewaySession, id: McpServerId) => Effect.Effect<void>
  >();
  const toolListeners = new Set<(session: RegisterCatalogSessionInput) => Effect.Effect<void>>();
  const listeners = new Map<string, Set<Queue.Queue<CatalogNotice, Cause.Done>>>();
  /** Agents whose lists changed while they weren't listening. Listing the tools also clears it. */
  const unheard = new Set<string>();
  const listen = Effect.fn("McpCatalogGateway.listen")(function* (identity: string) {
    // Notices only say "list again", so an agent that reads slowly loses nothing.
    const queue = yield* Queue.sliding<CatalogNotice, Cause.Done>(LIST_NOTICES.length);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const queues = listeners.get(identity) ?? new Set();
        listeners.set(identity, queues.add(queue));
        if (unheard.delete(identity)) Queue.offerAllUnsafe(queue, LIST_NOTICES.map(noticeOf));
      }),
      () =>
        Effect.sync(() => {
          const queues = listeners.get(identity);
          queues?.delete(queue);
          if (queues?.size === 0) listeners.delete(identity);
        }),
    );
    return Stream.fromQueue(queue);
  });
  const notify = (identity: string, methods: ReadonlyArray<CatalogNotice["method"]>) =>
    Effect.sync(() => {
      const queues = listeners.get(identity);
      if (queues === undefined) unheard.add(identity);
      else for (const queue of queues) Queue.offerAllUnsafe(queue, methods.map(noticeOf));
    });
  const closeNotices = (identity: string) =>
    Effect.sync(() => {
      unheard.delete(identity);
      for (const queue of listeners.get(identity) ?? []) Queue.endUnsafe(queue);
    });
  const stages = new Set<{ readonly input: RegisterCatalogSessionInput; revoked: boolean }>();
  const lock = yield* Semaphore.make(1);
  const valid = (input: RegisterCatalogSessionInput) =>
    registry
      .resolveNativeRuntime(input.harnessSessionId)
      .pipe(
        Effect.map(
          (binding) =>
            binding?.runtimeId === input.runtimeId &&
            binding.threadId === input.threadId &&
            binding.harnessInstanceId === input.harnessInstanceId,
        ),
      );
  const gatewayScope = yield* Effect.scope;
  /** Replaced generations that still finish calls. */
  const replaced = new Set<Generation>();
  const retire = Effect.fn("McpCatalogGateway.retire")(function* (
    generation: Generation,
    limit: Duration.Input = "5 seconds",
  ) {
    generation.retired = true;
    // Bounded retirement keeps a stuck upstream from retaining secret leases forever.
    if (generation.active)
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            generation.drained.push(resolve);
          }),
      ).pipe(Effect.timeoutOption(limit));
    replaced.delete(generation);
    yield* Scope.close(generation.scope, Exit.void).pipe(Effect.timeoutOption("5 seconds"));
  });
  /**
   * Calls on servers a new revision keeps as they are run to their end; one changed server must
   * not cut off a long call on another.
   */
  const replace = Effect.fn("McpCatalogGateway.replace")(function* (
    previous: Generation,
    next: Generation,
  ) {
    const kept = new Set(next.session.entries.map(entryKey));
    const changed = previous.connections.filter(({ entry }) => !kept.has(entryKey(entry)));
    if (previous.active === 0) return yield* retire(previous);
    previous.retired = true;
    replaced.add(previous);
    yield* retire(previous, TOOL_TIMEOUT_MS).pipe(Effect.forkIn(gatewayScope));
    if (changed.length === 0) return;
    yield* Effect.promise(
      () => new Promise<void>((resolve) => void previous.drained.push(resolve)),
    ).pipe(Effect.timeoutOption("5 seconds"));
    yield* Effect.forEach(changed, ({ scope }) => Scope.close(scope, Exit.void), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.timeoutOption("5 seconds"));
  });
  const remove = Effect.fn("McpCatalogGateway.remove")(function* (
    predicate: (generation: Generation) => boolean,
  ) {
    const retiring = [...sessions.values(), ...replaced].filter(predicate);
    for (const generation of retiring)
      if (sessions.get(generation.session.catalogSessionId) === generation)
        sessions.delete(generation.session.catalogSessionId);
    yield* Effect.forEach(retiring, (generation) => retire(generation), {
      concurrency: "unbounded",
      discard: true,
    });
  });
  const applyUnlocked = Effect.fn("McpCatalogGateway.apply")(
    function* (input: RegisterCatalogSessionInput) {
      const stage = { input, revoked: false };
      stages.add(stage);
      try {
        if (!(yield* valid(input))) return yield* new McpCatalogGatewayError();
        const ids = new Set(input.entries.map((entry) => entry.logicalServerId));
        if (
          ids.size !== input.entries.length ||
          input.entries.length > 50 ||
          input.entries.some((entry) => entry.harnessInstanceId !== input.harnessInstanceId)
        )
          return yield* new McpCatalogGatewayError();
        const installed = sessions.get(input.catalogSessionId);
        if (
          (installed &&
            (installed.session.threadId !== input.threadId ||
              installed.session.harnessInstanceId !== input.harnessInstanceId ||
              installed.session.revision > input.revision)) ||
          [...sessions.values()].some(
            (candidate) =>
              candidate.session.harnessSessionId === input.harnessSessionId &&
              candidate.session.catalogSessionId !== input.catalogSessionId,
          )
        )
          return yield* new McpCatalogGatewayError();
        // Provider history outlives generations and restarts, so issued aliases are durable.
        const issued = yield* aliasStore.read(input.catalogSessionId);
        const thread = yield* projections
          .getThreadShell(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const scope = yield* Scope.make("parallel");
        const failures = new Map<McpServerId, ServerFailure>();
        const connections = (yield* Effect.forEach(
          input.entries,
          (entry) =>
            Effect.gen(function* () {
              const connectionScope = yield* Scope.fork(scope, "sequential");
              return yield* proxy
                .connect(entry, {
                  threadId: input.threadId,
                  projectId: thread?.projectId,
                  workspaceCwd: input.workspaceCwd,
                })
                .pipe(
                  Effect.provideService(Scope.Scope, connectionScope),
                  Effect.map((connection) => [{ ...connection, scope: connectionScope }]),
                  Effect.catch((error) =>
                    Effect.sync(() => {
                      const { reason, signIn } = error;
                      failures.set(entry.logicalServerId, signIn ? { reason, signIn } : { reason });
                      return [];
                    }).pipe(Effect.tap(() => Scope.close(connectionScope, Exit.void))),
                  ),
                );
            }),
          { concurrency: "unbounded" },
        ).pipe(Effect.onError(() => Scope.close(scope, Exit.void)))).flat();
        if (!(yield* valid(input)) || stage.revoked) {
          yield* Scope.close(scope, Exit.void);
          return yield* new McpCatalogGatewayError();
        }
        const previous = sessions.get(input.catalogSessionId);
        const aliases = catalogAliases(input.entries, issued);
        yield* aliasStore
          .write(input.catalogSessionId, aliases)
          .pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
        const generation: Generation = {
          session: { ...input, entries: [...input.entries] },
          scope,
          connections,
          failures,
          aliases,
          active: 0,
          drained: [],
          retired: false,
        };
        sessions.set(input.catalogSessionId, generation);
        for (const { client } of connections) {
          const pass = (method: CatalogNotice["method"]) => () => {
            if (sessions.get(input.catalogSessionId) === generation)
              return runPromise(notify(input.harnessSessionId, [method]));
          };
          const [tools, prompts, resources] = LIST_NOTICES;
          client.setNotificationHandler(ToolListChangedNotificationSchema, pass(tools));
          client.setNotificationHandler(PromptListChangedNotificationSchema, pass(prompts));
          client.setNotificationHandler(ResourceListChangedNotificationSchema, pass(resources));
        }
        if (previous) yield* replace(previous, generation);
        return sessionOf(generation);
      } finally {
        stages.delete(stage);
      }
    },
    Effect.mapError(() => new McpCatalogGatewayError()),
  );
  const apply = (input: RegisterCatalogSessionInput) => lock.withPermits(1)(applyUnlocked(input));
  const revokeRuntime = (identity: string) =>
    Effect.suspend(() => {
      for (const stage of stages)
        if (stage.input.harnessSessionId === identity) stage.revoked = true;
      inflight.delete(identity);
      return remove((generation) => generation.session.harnessSessionId === identity).pipe(
        Effect.ensuring(closeNotices(identity)),
      );
    });
  const disposeCatalogSession = (id: McpCatalogSessionId) =>
    Effect.suspend(() => {
      for (const stage of stages) if (stage.input.catalogSessionId === id) stage.revoked = true;
      return remove((generation) => generation.session.catalogSessionId === id);
    });
  const revokeAll = Effect.suspend(() => {
    for (const stage of stages) stage.revoked = true;
    inflight.clear();
    return remove(() => true).pipe(
      Effect.ensuring(Effect.forEach([...listeners.keys()], closeNotices, { discard: true })),
    );
  });
  yield* Effect.acquireRelease(registry.onRevoke(revokeRuntime), (dispose) => Effect.sync(dispose));
  yield* Effect.addFinalizer(() => revokeAll);
  return McpCatalogGateway.of({
    registerCatalogSession: apply,
    applyCatalogRevision: apply,
    resolveCatalogSession: Effect.fn("McpCatalogGateway.resolveCatalogSession")((id) =>
      Effect.sync(() => {
        const generation = sessions.get(id);
        return generation && sessionOf(generation);
      }),
    ),
    resolveHarnessSession: Effect.fn("McpCatalogGateway.resolveHarnessSession")((identity, id) =>
      Effect.sync(() => {
        const generation =
          id === undefined
            ? [...sessions.values()].find(({ session }) => session.harnessSessionId === identity)
            : sessions.get(id);
        return generation?.session.harnessSessionId === identity
          ? sessionOf(generation)
          : undefined;
      }),
    ),
    notices: (identity) => Stream.unwrap(listen(identity)),
    isListening: (identity) => listeners.has(identity),
    announceTools: Effect.fn("McpCatalogGateway.announceTools")((identity) =>
      notify(identity, LIST_NOTICES),
    ),
    onToolsListed: (listener) => {
      toolListeners.add(listener);
      return () => void toolListeners.delete(listener);
    },
    revokeRuntime,
    disposeCatalogSession,
    revokeAll,
    onSignInRefused: (listener) => {
      refusalListeners.add(listener);
      return () => void refusalListeners.delete(listener);
    },
    onFailuresChanged: (listener) => {
      failureListeners.add(listener);
      return () => void failureListeners.delete(listener);
    },
    handle: Effect.fn("McpCatalogGateway.handle")(function* (identity, pathIdentity, request) {
      if (identity !== pathIdentity) return unauthorized();
      const binding = yield* registry.resolveNativeRuntime(identity);
      if (!binding) return unauthorized();
      const generation = [...sessions.values()].find(
        (candidate) => candidate.session.harnessSessionId === identity,
      );
      if (generation && (!(yield* valid(generation.session)) || generation.retired))
        return unauthorized();
      // Native clients can initialize their stable endpoint before the first apply.
      const emptyScope = generation ? undefined : yield* Scope.make();
      const active: Generation = generation ?? {
        session: {
          catalogSessionId: pathIdentity as McpCatalogSessionId,
          threadId: binding.threadId,
          harnessInstanceId: binding.harnessInstanceId,
          harnessSessionId: identity,
          runtimeId: binding.runtimeId,
          revision: 0,
          entries: [],
        },
        scope: emptyScope!,
        connections: [],
        failures: new Map(),
        aliases: catalogAliases([]),
        active: 0,
        drained: [],
        retired: false,
      };
      active.active += 1;
      const calls = inflight.get(identity) ?? new Map<RequestId, AbortController>();
      inflight.set(identity, calls);
      // One JSON answer has no room for progress, so a call that wants it is answered as a stream.
      const streams =
        request.method === "POST" &&
        Option.isSome(
          decodeProgressCall(
            yield* Effect.promise(() =>
              request
                .clone()
                .text()
                .catch(() => ""),
            ),
          ),
        );
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: !streams,
      });
      const server = makeServer(
        active,
        () =>
          runPromise(
            resourcePolicy.tools(active.session.threadId, active.session.harnessSessionId),
          ),
        {
          catalog: () => runPromise(plugins.agentCatalog),
          call: (pluginRequest, signal) =>
            runPromise(callPlugin(active.session.threadId, pluginRequest), { signal }),
        },
        calls,
        () => {
          if (sessions.get(active.session.catalogSessionId) !== active) return;
          for (const listener of failureListeners)
            void runPromise(listener(active.session.threadId));
        },
        (id) => {
          if (sessions.get(active.session.catalogSessionId) !== active) return;
          for (const listener of refusalListeners) void runPromise(listener(sessionOf(active), id));
        },
        () => {
          if (sessions.get(active.session.catalogSessionId) !== active) return;
          unheard.delete(identity);
          for (const listener of toolListeners) void runPromise(listener(active.session));
        },
      );
      const finish = Effect.promise(() => server.close().catch(() => undefined)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            active.active -= 1;
            if (!active.active) for (const done of active.drained.splice(0)) done();
          }),
        ),
        Effect.ensuring(emptyScope ? Scope.close(emptyScope, Exit.void) : Effect.void),
      );
      return yield* Effect.tryPromise({
        try: async () => {
          await server.connect(transport);
          return transport.handleRequest(request);
        },
        catch: () => new McpCatalogGatewayError(),
      }).pipe(
        Effect.orElseSucceed(() => new Response(null, { status: 502 })),
        Effect.onExit((exit) =>
          streams && Exit.isSuccess(exit) && exit.value.status === 200 ? Effect.void : finish,
        ),
        // The call goes on while its stream is read.
        Effect.map((response) =>
          streams && response.status === 200
            ? whenRead(response, () => void runPromise(finish))
            : response,
        ),
      );
    }),
  });
});
/** Needs `PluginService` from the host, which owns the one set of plugin workers. */
export const layer = Layer.effect(McpCatalogGateway, make).pipe(
  Layer.provide(Layer.mergeAll(AssistantResources.layer, ProjectionStore.layer, AliasStore.layer)),
);
export const __testing = { make };
