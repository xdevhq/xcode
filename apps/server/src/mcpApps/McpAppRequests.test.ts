import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  McpServerId,
  ThreadId,
  TurnItemId,
  type McpAppRequestError,
  type OrchestrationV2AppThread,
} from "@xcode/contracts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as HarnessReplayHarness from "../../testkit/HarnessReplayHarness.ts";
import {
  makeHarnessSession,
  makeHarnessThread,
  makeThread,
  makeTurnItem,
  harnessThreadUpdatedEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { CodexHarnessCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { namespaceResourceUri, namespaceTool } from "../mcp/ProjectMcpBroker.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HarnessAdapterRegistry from "../orchestration-v2/HarnessAdapterRegistry.ts";
import * as HarnessSessionManager from "../orchestration-v2/HarnessSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const now = DateTime.makeUnsafe(0);
const projectId = ProjectId.make("project-app");
const instanceId = HarnessInstanceId.make("codex");
const driver = HarnessDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread-app");
const itemId = TurnItemId.make("item-app");
const harnessThreadId = HarnessThreadId.make("harness-thread-app");
const harnessSessionId = HarnessSessionId.make("harness-session-app");
const forkId = ThreadId.make("thread-fork");
const unrelatedId = ThreadId.make("thread-unrelated");
const deepForkId = (depth: number) => ThreadId.make(`thread-deep-${depth}`);

const makeAppThread = (id: ThreadId, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  makeThread(id, now, { projectId, title: id, ...overrides });

const appHarnessThread = makeHarnessThread(threadId, harnessThreadId, now, {
  harnessSessionId,
  nativeThreadRef: { driver, nativeId: "native-thread-app", strength: "strong" },
});

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

const appItem = makeTurnItem(threadId, itemId, now, {
  type: "dynamic_tool",
  harnessThreadId,
  ordinal: 0,
  startedAt: null,
  completedAt: null,
  toolName: "weather.get_weather",
  input: {},
  output: { xcodeMcpApp: app },
});

const makeAdapter = (
  mcpApps?: HarnessAdapter.HarnessAdapterMcpApps,
): HarnessAdapter.HarnessAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexHarnessCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) => {
    const unsupported = () => Effect.die("unused in McpAppRequests.test");
    const runtime: HarnessAdapter.HarnessAdapterSessionRuntime = {
      instanceId,
      driver,
      harnessSessionId: input.harnessSessionId,
      harnessSession: makeHarnessSession(input.harnessSessionId, now, {
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: input.modelSelection.model,
      }),
      events: Stream.never,
      ensureThread: unsupported,
      resumeThread: unsupported,
      startTurn: unsupported,
      steerTurn: unsupported,
      interruptTurn: unsupported,
      respondToRuntimeRequest: unsupported,
      readThreadSnapshot: unsupported,
      rollbackThread: unsupported,
      forkThread: unsupported,
      ...(mcpApps === undefined ? {} : { mcpApps }),
    };
    return Effect.succeed(runtime);
  },
});

const makeLayer = (options?: { readonly mcpApps?: HarnessAdapter.HarnessAdapterMcpApps }) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest();
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDb),
  );
  const layerCore = HarnessReplayHarness.layerWithRegistry(
    { name: "mcp-app-requests" },
    HarnessAdapterRegistry.layerFromAdapters([makeAdapter(options?.mcpApps)]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(
      LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
    Layer.provideMerge(layerSettings),
  );
  const layerModelContext = McpAppModelContext.layer.pipe(Layer.provide(layerDb));
  const layerRequests = McpAppRequests.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerThreads, layerModelContext)),
  );
  return Layer.mergeAll(layerCore, layerProjection, layerThreads, layerModelContext, layerRequests);
};

const seedAppThread = Effect.fn("seedAppThread")(function* (
  options: {
    readonly item?: typeof appItem;
    readonly live?: boolean;
    readonly seedLineage?: boolean;
  } = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const harnessSessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
  const putThread = (thread: OrchestrationV2AppThread) =>
    projections.apply(threadCreatedEvent(`event:thread:${thread.id}`, thread));
  yield* putThread(makeAppThread(threadId, { activeHarnessThreadId: harnessThreadId }));
  yield* projections.apply(harnessThreadUpdatedEvent("event:harness-thread", appHarnessThread));
  yield* projections.apply(turnItemUpdatedEvent("event:turn-item", options.item ?? appItem));
  if (options.live !== false) {
    yield* harnessSessions.open({
      threadId,
      harnessSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  if (options.seedLineage) {
    yield* putThread(
      makeAppThread(forkId, {
        lineage: {
          parentThreadId: threadId,
          relationshipToParent: "fork",
          rootThreadId: threadId,
        },
      }),
    );
    yield* putThread(makeAppThread(unrelatedId));
    for (let depth = 1; depth <= 70; depth += 1) {
      yield* putThread(
        makeAppThread(deepForkId(depth), {
          lineage: {
            parentThreadId: depth === 1 ? threadId : deepForkId(depth - 1),
            relationshipToParent: "fork",
            rootThreadId: threadId,
          },
        }),
      );
    }
  }
});

const storedTextFor = (targetThreadId: ThreadId, targetItemId: TurnItemId) =>
  Effect.gen(function* () {
    const modelContext = yield* McpAppModelContext.McpAppModelContext;
    const entries = yield* modelContext.forThread(targetThreadId);
    return entries.find((entry) => entry.itemId === targetItemId)?.text;
  });

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppRequests", () => {
  const makeMcpApps = () => {
    const calls: Array<{ server: string; tool: string }> = [];
    const mcpApps: HarnessAdapter.HarnessAdapterMcpApps = {
      listTools: () =>
        Effect.succeed([
          { name: "refresh", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          {
            name: "model_only",
            inputSchema: { type: "object" },
            _meta: { ui: { visibility: ["model"] } },
          },
        ]),
      callTool: (input) =>
        Effect.sync(() => {
          calls.push({ server: input.server, tool: input.tool });
          return { content: [{ type: "text", text: "ok" }] };
        }),
      readResource: () => Effect.succeed({ contents: [] }),
    };
    return { calls, mcpApps };
  };

  it.effect("calls tools on the app's own server and reports their read-only hint", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const result = yield* requests.callTool({
        threadId,
        itemId,
        name: "refresh",
        arguments: {},
      });
      assert.deepEqual(result, { content: [{ type: "text", text: "ok" }] });
      assert.deepEqual(calls.at(-1), { server: "weather", tool: "refresh" });
      assert.deepEqual(yield* requests.toolInfo({ threadId, itemId, name: "refresh" }), {
        callable: true,
        readOnly: true,
        tool: {
          name: "refresh",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
      });
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("refuses tools hidden from apps or missing from the server", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const before = calls.length;
      for (const name of ["model_only", "unknown"]) {
        assert.equal(
          yield* reason(requests.callTool({ threadId, itemId, name, arguments: {} })),
          "tool-not-callable",
        );
      }
      assert.equal(calls.length, before);
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("keeps an app from Resources to its own server, in that server's words", () => {
    const [docs, mail] = ["docs", "mail"].map((name) => McpServerId.make(name)) as [
      McpServerId,
      McpServerId,
    ];
    const inputSchema = { type: "object" };
    const upstream = {
      name: "count",
      inputSchema,
      _meta: { ui: { resourceUri: "ui://docs/view" } },
    };
    const listed = namespaceTool(docs, "docs", upstream);
    const catalogApp = {
      ...app,
      server: "xcode_catalog",
      tool: listed.name,
      resourceUri: listed._meta.ui.resourceUri,
    };
    const calls: Array<string> = [];
    const reads: Array<string> = [];
    const file = (uri: string) => ({ uri, mimeType: "text/plain", text: "x" });
    const mcpApps: HarnessAdapter.HarnessAdapterMcpApps = {
      listTools: () =>
        Effect.succeed([listed, namespaceTool(mail, "mail", { name: "send", inputSchema })]),
      callTool: ({ tool }) =>
        Effect.sync(() => {
          calls.push(tool);
          return { content: [{ type: "resource", resource: listedFile }] };
        }),
      readResource: ({ uri }) =>
        Effect.sync(() => {
          reads.push(uri);
          return { contents: [file(uri)] };
        }),
    };
    const listedFile = file(namespaceResourceUri(docs, "docs://a"));
    return Effect.gen(function* () {
      yield* seedAppThread({
        item: {
          ...appItem,
          toolName: "xcode_catalog.docs__count",
          output: { xcodeMcpApp: catalogApp },
        },
      });
      const requests = yield* McpAppRequests.McpAppRequests;
      const target = { threadId, itemId };
      const call = (name: string) => requests.callTool({ ...target, name, arguments: {} });
      assert.deepEqual(yield* call("count"), {
        content: [{ type: "resource", resource: file("docs://a") }],
      });
      for (const name of ["count", listed.name])
        assert.deepEqual((yield* requests.toolInfo({ ...target, name })).tool, upstream);
      for (const name of ["send", "mail__send"])
        assert.equal(yield* reason(call(name)), "tool-not-callable");
      assert.deepEqual(calls, ["docs__count"]);

      const read = (uri: string) => requests.readResource({ ...target, uri });
      assert.deepEqual(yield* read("ui://docs/view"), { contents: [file("ui://docs/view")] });
      yield* read(listedFile.uri);
      // Another server's address is only a name that its own server doesn't have.
      const foreign = namespaceResourceUri(mail, "mail://inbox");
      yield* read(foreign);
      assert.deepEqual(reads, [
        catalogApp.resourceUri,
        listedFile.uri,
        namespaceResourceUri(docs, foreign),
      ]);
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("keeps each app's latest model context, without a live session", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false });
      const requests = yield* McpAppRequests.McpAppRequests;
      const own = { threadId, itemId, conversationThreadId: threadId };
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "  indented value  " }],
      });
      assert.equal(yield* storedTextFor(threadId, itemId), "  indented value  ");
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "Filtered to overdue" }],
        structuredContent: { filter: "overdue" },
      });
      assert.equal(
        yield* storedTextFor(threadId, itemId),
        'Filtered to overdue\n{"filter":"overdue"}',
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({ ...own, content: [{ type: "image", data: "x" }] }),
        ),
        "unsupported-content",
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            ...own,
            content: [{ type: "text", text: "表".repeat(6000) }],
          }),
        ),
        "request-failed",
      );
      yield* requests.updateModelContext(own);
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("stores a fork's model context under the fork, and refuses unrelated threads", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false, seedLineage: true });
      const requests = yield* McpAppRequests.McpAppRequests;
      const content = [{ type: "text", text: "Seen from the fork" }];
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: forkId,
        content,
      });
      assert.equal(yield* storedTextFor(forkId, itemId), "Seen from the fork");
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            threadId,
            itemId,
            conversationThreadId: unrelatedId,
            content,
          }),
        ),
        "not-an-app",
      );
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: deepForkId(70),
        content,
      });
      assert.equal(yield* storedTextFor(deepForkId(70), itemId), "Seen from the fork");
    }).pipe(Effect.provide(makeLayer())),
  );
});
