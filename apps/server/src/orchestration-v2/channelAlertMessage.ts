import {
  type ExternalNotificationEvent,
  type RuntimeRequestId,
  ThreadChannelReplyReference,
  ThreadId,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type * as ProjectionStore from "./ProjectionStore.ts";
import { channelRequestPrompt, formatChannelRequest } from "./channelRequestPrompt.ts";

const encodeReference = Schema.encodeSync(Schema.fromJsonString(ThreadChannelReplyReference));

/** An alert a chat can reply to: undefined for one about no thread, null once its request closed. */
export const channelAlertMessage = Effect.fn("channelAlertMessage")(function* (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getRuntimeResponseContext"
  >,
  event: ExternalNotificationEvent,
  requestId: RuntimeRequestId | undefined,
) {
  if (event.threadId === undefined || event.eventType === "work-attention") return undefined;
  const threadId = ThreadId.make(event.threadId);
  const thread = yield* projections.getThreadShell(threadId);
  if (thread === null) return undefined;
  const heading = `${event.environmentName}: ${event.title}\nThread: ${thread.title}`;
  if (requestId === undefined) {
    return { text: heading, replyReference: encodeReference({ kind: "thread", threadId }) };
  }
  // A harness can record the request just before the item that holds its text.
  const { request, item } = yield* projections.getRuntimeResponseContext(threadId, requestId).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("250 millis"),
      times: 8,
      until: (context) => context.request?.status !== "pending" || context.item !== undefined,
    }),
  );
  if (request?.status !== "pending") return null;
  const prompt = channelRequestPrompt(request, item);
  return {
    text: `${heading}\n\n${prompt === null ? "Open X Code to answer this one." : formatChannelRequest(prompt)}`,
    replyReference: encodeReference({ kind: "thread", threadId, requestId, showsRequest: true }),
  };
});
