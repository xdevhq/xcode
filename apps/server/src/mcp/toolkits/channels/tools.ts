import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { ChannelService, ChannelServiceError } from "../../../channels/ChannelService.ts";
import { ChannelThreadReplies } from "../../../orchestration-v2/ChannelThreadReplies.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([OrchestratorMcpFailure, ChannelServiceError]),
  dependencies: [ChannelService, McpInvocationContext.McpInvocationContext],
};

const SearchRecipients = Tool.make("notify_search_recipients", {
  ...shared,
  description:
    "Find existing notification chats by chat name or participant name or address. Returns exact chat IDs and participant details for disambiguation. If several chats could be the user's intended recipient, ask which one before sending.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString.annotate({
      description: "All or part of a chat name or a participant's name or address.",
    }),
    savedOnly: Schema.optional(
      Schema.Boolean.annotate({
        description: "Find only saved recipients, as required for scheduled task delivery.",
      }),
    ),
  }),
  success: Schema.Struct({
    chats: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        displayName: Schema.optionalKey(Schema.String),
        participants: Schema.Array(
          Schema.Struct({
            address: Schema.String,
            displayName: Schema.optionalKey(Schema.String),
          }),
        ),
        isGroup: Schema.Boolean,
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Find notification recipients")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleWhileNotificationsOn);

const NotifyImessage = Tool.make("notify_imessage", {
  ...shared,
  dependencies: [...shared.dependencies, ThreadManagementService, ChannelThreadReplies],
  description:
    "Send one iMessage to an existing chat when the user has asked for it. Use the exact chat ID from notify_search_recipients, or an exact ID already supplied by the user. If the outcome is uncertain, report that and do not resend.",
  parameters: Schema.Struct({
    chatId: TrimmedNonEmptyString.annotate({ description: "Exact ID of the selected chat." }),
    text: TrimmedNonEmptyString.annotate({ description: "The message to send to that chat." }),
  }),
  success: Schema.Struct({
    id: Schema.String,
    status: Schema.Literal("sent"),
    messageId: Schema.NullOr(Schema.String),
  }),
})
  .annotate(Tool.Title, "Send iMessage")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleWhileNotificationsOn);

export const ChannelsToolkit = Toolkit.make(SearchRecipients, NotifyImessage);
