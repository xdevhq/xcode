import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  HarnessInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerSettings,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpCatalogAgentServers from "../../McpCatalogAgentServers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          harnessInstanceId: HarnessInstanceId.make("codex"),
          modelSelection: { instanceId: HarnessInstanceId.make("codex"), model: "gpt-5" },
          harnessThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly settings?: Partial<ServerSettings>;
    /** Resources, which holds nothing and takes nothing unless given. */
    readonly resources?: McpCatalogAgentServers.McpCatalogAgentServers["Service"];
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "xcode-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSupport,
        Layer.succeed(
          McpCatalogAgentServers.McpCatalogAgentServers,
          overrides.resources ?? {
            list: () => Effect.succeed({}),
            save: () => Effect.succeed(false),
          },
        ),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            harnessSessionId: "provider:preferences",
            harnessInstanceId: HarnessInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSupport),
        ),
      ),
    ),
  );
};

it.effect(
  "xcode_mcp_server_update writes to Resources and settles a server that couldn't move",
  () => {
    const command = (name: string) => ({
      enabled: true,
      transport: { type: "stdio" as const, command: name, args: [], env: [] },
    });
    const http = {
      enabled: true,
      transport: {
        type: "http" as const,
        url: "http://tickets.example/mcp",
        headers: [{ name: "Authorization", value: "Bearer private", sensitive: true }],
      },
    };
    const saves: Array<string> = [];
    const listed = new Map<string, { readonly enabled: boolean; readonly command?: string }>();
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const settings = yield* Settings.ServerSettingsService;
      const update = Effect.fnUntraced(function* (
        input: Parameters<typeof toolkit.handle<"xcode_mcp_server_update">>[1],
      ) {
        const result = yield* toolkit
          .handle("xcode_mcp_server_update", input)
          .pipe(Stream.unwrap, Stream.runCollect);
        return result.at(-1)?.result;
      });
      const tickets = { enabled: true, notMoved: true, url: "http://tickets.example/mcp" };
      const docs = { enabled: true, notMoved: true, command: "docs-mcp", args: [] };

      // The ones left in settings are listed as such, without their secrets.
      expect(yield* update({ name: "My notes", server: { command: "notes-mcp" } })).toEqual({
        servers: { tickets, docs, "My notes": { enabled: true, command: "notes-mcp" } },
      });
      // Saving one puts it in Resources, and settings keep it no longer.
      expect(yield* update({ name: "docs", server: { command: "docs-2" } })).toEqual({
        servers: {
          tickets,
          "My notes": { enabled: true, command: "notes-mcp" },
          docs: { enabled: true, command: "docs-2" },
        },
      });
      expect(Object.keys((yield* settings.getSettings).mcpServers)).toEqual(["tickets"]);
      expect(saves).toEqual(["My notes", "docs"]);

      // Removing one never reaches Resources, which has no such server.
      yield* update({ name: "tickets", server: null });
      yield* update({ projectId, name: "own", server: null });
      const saved = yield* settings.getSettings;
      expect(saved.mcpServers).toEqual({});
      expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.own).toBeUndefined();
      expect(saves).toEqual(["My notes", "docs"]);
    }).pipe(
      Effect.provide(
        layerEnvironment({
          resources: {
            list: (scope) =>
              Effect.sync(() => (scope === undefined ? Object.fromEntries(listed) : {})),
            save: ({ name, server }) =>
              Effect.sync(() => {
                saves.push(name);
                listed.set(name, { enabled: true, command: server?.command ?? "" });
                return true;
              }),
          },
          settings: {
            mcpServers: { tickets: http, docs: command("docs-mcp") },
            projectSettingsOverrides: { [projectId]: { mcpServers: { own: command("own-mcp") } } },
          },
        }),
      ),
    );
  },
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});
