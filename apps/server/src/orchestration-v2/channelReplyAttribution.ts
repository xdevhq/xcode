import type {
  CommandId,
  OrchestrationV2ChannelSender,
  OrchestrationV2DomainEvent,
} from "@xcode/contracts";
import * as Context from "effect/Context";

export class ChannelReplyAttribution extends Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly sender: OrchestrationV2ChannelSender;
    }
  | undefined
>("xcode/orchestration-v2/ChannelReplyAttribution", {
  defaultValue: () => undefined,
}) {}

export function stampChannelReply(
  event: OrchestrationV2DomainEvent,
  sender: OrchestrationV2ChannelSender,
): OrchestrationV2DomainEvent {
  if (event.type === "message.updated" && event.payload.role === "user") {
    return { ...event, payload: { ...event.payload, channelSender: sender } };
  }
  if (event.type !== "turn-item.updated") return event;
  if (event.payload.type === "user_message") {
    return { ...event, payload: { ...event.payload, channelSender: sender } };
  }
  if (event.payload.type === "user_input_request" && event.payload.questionAnswer) {
    return {
      ...event,
      payload: {
        ...event.payload,
        questionAnswer: { ...event.payload.questionAnswer, channelSender: sender },
      },
    };
  }
  return event;
}
