import { assert, describe, it } from "@effect/vitest";
import { type ExternalNotificationEvent, RuntimeRequestId, type ThreadId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as Deliveries from "../src/channels/ChannelDeliveryStore.ts";
import * as Replies from "../src/channels/ChannelReplyService.ts";
import * as Channels from "../src/channels/ChannelService.ts";
import * as Dispatcher from "../src/notifications/ExternalNotificationDispatcher.ts";
import * as Transport from "../src/notifications/ExternalNotificationTransport.ts";
import { notificationEnvironment } from "../src/notifications/externalNotificationTestFixtures.ts";
import * as GuardedNotificationHttp from "../src/notifications/GuardedNotificationHttp.ts";
import * as ChannelThreadReplies from "../src/orchestration-v2/ChannelThreadReplies.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as Settings from "../src/serverSettings.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const chatId = "iMessage;+;team";

/** A fake iMessage relay behind the real alert, delivery and reply services. */
const chat = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<{ readonly id: string; readonly text: string }>();
  let sends = 0;
  const respond = async (request: Request) => {
    if (request.method === "GET") {
      return Response.json({ data: { guid: chatId, isGroup: true, participants: [] } });
    }
    const { text } = (await request.json()) as { readonly text: string };
    const id = `sent-${++sends}`;
    Queue.offerUnsafe(sent, { id, text });
    return Response.json({
      data: { guid: id, date: "1970-01-01T00:00:00.000Z", isFromMe: true, status: "sent" },
    });
  };
  const http = Layer.effect(
    GuardedNotificationHttp.GuardedNotificationHttp,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient.pipe(
        // The story runtime already built this layer around the real fetch.
        Effect.provide(Layer.fresh(FetchHttpClient.layer)),
        Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
          respond(new Request(url, init)),
        ),
      );
      return GuardedNotificationHttp.GuardedNotificationHttp.of({
        // oxlint-disable-next-line effecttsgo/effect-fn-opportunity -- the generic callback already owns its span
        use: (run) => run(client, () => true),
      });
    }),
  );
  const settings = Settings.ServerSettingsService.layerTest({
    notificationChannels: {
      imessage: {
        url: "https://example.test",
        account: "account",
        apiKey: "key",
        agentAccess: "off",
        enabled: true,
        recipients: [
          {
            chatId,
            label: "Team",
            enabled: true,
            events: ["needs-approval", "completion"],
            allowedReplySenders: ["friend@example.test", "+1 (555) 010-0123"],
            approvalSenders: ["+1 (555) 010-0123"],
          },
        ],
      },
    },
  });
  const layer = Layer.merge(Replies.layer, Dispatcher.layer).pipe(
    Layer.provide(ChannelThreadReplies.layer.pipe(Layer.provide(CommandReceiptStore.layer))),
    Layer.provide(
      Channels.layer.pipe(
        Layer.provideMerge(Deliveries.layer),
        Layer.provideMerge(settings),
        Layer.provide(http),
      ),
    ),
    Layer.provide(notificationEnvironment()),
    Layer.provide(
      Layer.succeed(Transport.ExternalNotificationTransport, {
        send: Effect.fn("send")(() => Effect.void),
      }),
    ),
  );
  return { sent, layer };
});

const reply = Effect.fn("reply")(function* (input: {
  readonly id: string;
  readonly to: string;
  readonly text: string;
  readonly from: "friend@example.test" | "+15550100123";
}) {
  const replies = yield* Replies.ChannelReplyService;
  assert.equal(
    yield* replies.receive({
      account: "account",
      chatId,
      messageId: input.id,
      replyToMessageId: input.to,
      text: input.text,
      isFromMe: false,
      senderAddress: input.from,
    }),
    "accepted",
  );
});

const alert = (threadId: ThreadId, eventType: ExternalNotificationEvent["eventType"]) =>
  ({
    threadId,
    eventType,
    occurrenceId: eventType,
    timestamp: "1970-01-01T00:00:00.000Z",
    title: eventType === "completion" ? "Agent run completed" : "Approval required",
  }) as Dispatcher.ExternalNotificationFact;

describe("Spec: Chat Alerts & Replies", () => {
  const story = Story.make({ name: "channel-replies" });

  it.effect("answers a permission alert only for a sender who may approve", () => {
    const t = Thread.ref("chat-approval");
    return story(
      Story.runningTurn(t, "clean up"),
      Story.emit(Provider.approvalRequest(t, { id: "ask", background: true })),
      Story.use(
        "answer from chat",
        Effect.gen(function* () {
          const { sent, layer } = yield* chat;
          yield* Effect.gen(function* () {
            const dispatcher = yield* Dispatcher.ExternalNotificationDispatcher;
            yield* dispatcher.start;
            yield* dispatcher.notifyCommitted({
              ...alert(t, "needs-approval"),
              requestId: RuntimeRequestId.make("ask"),
            });
            const asked = yield* Queue.take(sent);
            assert.include(asked.text, "Test environment: Approval required\nThread: ");
            assert.include(
              asked.text,
              "\n\n> rm -rf build\n\n1. Allow once\n2. Allow for this session\n3. Decline\n\nReply to this message with a number, or yes or no.",
            );

            yield* reply({ id: "in-1", to: asked.id, text: "yes", from: "friend@example.test" });
            assert.include((yield* Queue.take(sent)).text, "You do not have permission");
            yield* reply({ id: "in-2", to: asked.id, text: "hmm", from: "+15550100123" });
            const notice = yield* Queue.take(sent);
            assert.include(notice.text, "1. Allow once");
            yield* reply({ id: "in-3", to: notice.id, text: "yes", from: "+15550100123" });
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.orDie),
      ),
      Story.call(Provider.respondToRuntimeRequest, { threadId: t, decision: "accept" }),
      Story.succeed(Provider.respondToRuntimeRequest),
    );
  });

  it.effect("continues a thread from a reply to its alert", () => {
    const t = Thread.ref("chat-continue");
    return story(
      Story.runningTurn(t, "build it"),
      Story.emit(Provider.turnCompleted(t)),
      Story.use(
        "reply to the finished alert",
        Effect.gen(function* () {
          const { sent, layer } = yield* chat;
          yield* Effect.gen(function* () {
            const dispatcher = yield* Dispatcher.ExternalNotificationDispatcher;
            yield* dispatcher.start;
            yield* dispatcher.notifyCommitted(alert(t, "completion"));
            const finished = yield* Queue.take(sent);
            yield* reply({
              id: "in-4",
              to: finished.id,
              text: "Now tag it",
              from: "friend@example.test",
            });
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.orDie),
      ),
      Story.turnStarts(t, "Now tag it"),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed", "completed"]),
    );
  });
});
