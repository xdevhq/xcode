import { ChannelServiceError, ThreadChannelReplyReference } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import { ChannelService } from "../../../channels/ChannelService.ts";
import * as ThreadReplies from "../../../orchestration-v2/ChannelThreadReplies.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChannelsToolkit } from "./tools.ts";

const encodeReplyReference = Schema.encodeSync(Schema.fromJsonString(ThreadChannelReplyReference));

export const layer = McpToolAccess.toLayer(ChannelsToolkit, {
  notify_search_recipients: McpToolAccess.readsAsCaller(({ query, savedOnly }) =>
    Effect.gen(function* () {
      const channels = yield* ChannelService;
      const chats = yield* channels.searchForAgent(
        query,
        savedOnly === undefined ? undefined : { savedOnly },
      );
      return { chats };
    }),
  ),
  notify_imessage: McpToolAccess.actsAsCaller(({ chatId, text }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "Sending iMessage");
      const channels = yield* ChannelService;
      const replies = yield* ThreadReplies.ChannelThreadReplies;
      const requestId = yield* replies
        .snapshotRequest(thread.threadId)
        .pipe(Effect.mapError((cause) => new ChannelServiceError({ message: cause.message })));
      const result = yield* channels.sendForAgent({
        chatId,
        text,
        replyReference: encodeReplyReference({
          kind: "thread",
          threadId: thread.threadId,
          ...(requestId === undefined ? {} : { requestId }),
        }),
      });
      return { id: result.id, status: "sent" as const, messageId: result.messageId ?? null };
    }),
  ),
});
