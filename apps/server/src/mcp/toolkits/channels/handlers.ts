import { ThreadId } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import { ChannelService } from "../../../channels/ChannelService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChannelsToolkit } from "./tools.ts";

const encodeReplyReference = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId })),
);

export const layer = McpToolAccess.toLayer(ChannelsToolkit, {
  notify_search_recipients: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const channels = yield* ChannelService;
      const chats = yield* channels.searchForAgent(query);
      return { chats };
    }),
  ),
  notify_imessage: McpToolAccess.actsAsCaller(({ chatId, text }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "Sending iMessage");
      const channels = yield* ChannelService;
      const result = yield* channels.sendForAgent({
        chatId,
        text,
        replyReference: encodeReplyReference({ kind: "thread", threadId: thread.threadId }),
      });
      return { id: result.id, status: "sent" as const, messageId: result.messageId ?? null };
    }),
  ),
});
