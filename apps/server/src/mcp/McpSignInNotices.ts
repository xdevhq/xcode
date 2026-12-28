import {
  CommandId,
  type OrchestrationV2McpCatalogSignIn,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@xcode/contracts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export class McpSignInNotices extends Context.Service<
  McpSignInNotices,
  {
    /**
     * Shows the thread a Sign in notice for a server Xcode holds no usable grant for. The agent's
     * own client never sees the upstream, so only X can ask; once per run, and never for a
     * server whose notice the user turned off. `requested` marks the sign-in that finishes a
     * server an agent just added for the user, which always shows.
     */
    readonly announce: (
      threadId: ThreadId,
      server: string,
      requested?: boolean,
    ) => Effect.Effect<void>;
    /**
     * Shows the thread a Sign in card for a server in Resources, unless the user turned that
     * server's off. A server that starts signed out shows once per thread, since the card stays
     * there and works; a call it `refused` shows again, once per run.
     */
    readonly announceCatalog: (
      threadId: ThreadId,
      target: OrchestrationV2McpCatalogSignIn,
      refused: boolean,
    ) => Effect.Effect<void>;
  }
>()("xcode/mcp/McpSignInNotices") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const dismissed = (server: string) => ServerSettings.mcpSignInNoticeDismissed(settings, server);
  const write = Effect.fnUntraced(function* (
    threadId: ThreadId,
    key: string,
    notice: Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }>,
      "title" | "message" | "mcpSignIn" | "mcpCatalogSignIn"
    >,
  ) {
    const records = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["running", "waiting"],
    });
    const run = records.runs.findLast((candidate) => candidate.harnessThreadId !== null);
    if (run === undefined) return;
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`command:${key.replace(":", `:${run.id}:`)}`);
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId, commandId }),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          harnessInstanceId: run.harnessInstanceId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({ runId: run.id, signal: key }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            harnessThreadId: run.harnessThreadId,
            harnessTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            ...notice,
          },
        },
      ],
    });
  });
  const reported = (threadId: ThreadId, server: string) =>
    Effect.catch((cause: unknown) =>
      Effect.logWarning("mcp-gateway.sign-in-notice-failed", {
        threadId,
        server,
        cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
      }),
    );
  const announce = Effect.fn("McpSignInNotices.announce")(
    function* (threadId: ThreadId, server: string, requested?: boolean) {
      if (!requested && (yield* dismissed(server))) return;
      yield* write(
        threadId,
        `mcp-gateway-${requested ? "requested-sign-in" : "sign-in"}:${server}`,
        {
          title: requested ? `Sign in to ${server}` : `MCP server ${server} needs a sign-in`,
          message: requested
            ? `Sign in to ${server} to finish setting it up.`
            : `Sign in to ${server} in X Code for the agent to use it.`,
          mcpSignIn: requested ? { server, requested: true } : { server },
        },
      );
    },
    (effect, threadId, server, _requested?: boolean) => effect.pipe(reported(threadId, server)),
  );
  const announceCatalog = Effect.fn("McpSignInNotices.announceCatalog")(
    function* (threadId: ThreadId, target: OrchestrationV2McpCatalogSignIn, refused: boolean) {
      if (yield* dismissed(target.logicalServerId)) return;
      if (!refused) {
        const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["system_notice"],
        });
        const shown = turnItems.some(
          (item) =>
            item.type === "system_notice" &&
            item.mcpCatalogSignIn?.logicalServerId === target.logicalServerId,
        );
        if (shown) return;
      }
      yield* write(threadId, `mcp-catalog-sign-in:${target.logicalServerId}`, {
        title: `MCP server ${target.server} needs a sign-in`,
        // What a client that can't show the card tells the user to do.
        message: `Sign in to ${target.server} in Settings → Resources for the agent to use it.`,
        mcpCatalogSignIn: target,
      });
    },
    (effect, threadId, target, _refused) => effect.pipe(reported(threadId, target.server)),
  );
  return McpSignInNotices.of({ announce, announceCatalog });
});

export const layer = Layer.effect(McpSignInNotices, make);
