import { ThreadChannelReplyReference, type ImessageNotificationChannel } from "@xcode/contracts";
import { CHANNEL_PAGE_SIZE } from "@xcode/external-notifications/imessage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { PersistenceSqlError } from "../persistence/Errors.ts";
import * as ThreadReplies from "../orchestration-v2/ChannelThreadReplies.ts";
import { SelfHostedRelayReconnects } from "../relay/SelfHostedRelayConnector.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { WorkflowChannelReplyReference } from "../workflows/workflowChannelQuestions.ts";
import * as Deliveries from "./ChannelDeliveryStore.ts";
import * as Channels from "./ChannelService.ts";

const decodeReference = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([ThreadChannelReplyReference, WorkflowChannelReplyReference])),
);

interface IncomingReply {
  readonly account: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly replyToMessageId: string;
  readonly text: string;
  readonly isFromMe: boolean;
  readonly senderAddress?: string;
  readonly senderName?: string;
}

type Outcome = "accepted" | "duplicate" | "filtered" | "pending" | "error";

export class ChannelReplyService extends Context.Service<
  ChannelReplyService,
  {
    readonly receive: (reply: IncomingReply) => Effect.Effect<Outcome>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("xcode/channels/ChannelReplyService") {}

// Messages reports a bare number, while people type one with spaces and punctuation.
const senderKey = (address: string) => {
  const key = address.trim().toLowerCase();
  return key.includes("@") ? key : key.replace(/[\s().-]/g, "");
};

/** Null when the sender may not reply at all. */
const replyAccess = (config: ImessageNotificationChannel, reply: IncomingReply) => {
  if (config.account !== reply.account) return null;
  if (reply.isFromMe) return { canApprove: true };
  if (reply.senderAddress === undefined) return null;
  const sender = senderKey(reply.senderAddress);
  const includesSender = (addresses: readonly string[] | undefined) =>
    addresses?.some((address) => senderKey(address) === sender) === true;
  const recipient = config.recipients.find(({ chatId }) => chatId === reply.chatId);
  return includesSender(recipient?.allowedReplySenders)
    ? { canApprove: includesSender(recipient?.approvalSenders) }
    : null;
};

const make = Effect.gen(function* () {
  const channels = yield* Channels.ChannelService;
  const store = yield* Deliveries.ChannelDeliveryStore;
  const replies = yield* ThreadReplies.ChannelThreadReplies;
  const workflows = yield* Effect.serviceOption(Workflows.Workflows);
  const reconnects = yield* SelfHostedRelayReconnects;
  const receiveLocks = yield* Effect.forEach(Array.from({ length: 32 }), () => Semaphore.make(1));
  const catchUpLock = yield* Semaphore.make(1);

  const receive = Effect.fn("ChannelReplyService.receive")(
    function* (
      reply: IncomingReply,
    ): Effect.fn.Return<
      Outcome,
      | PersistenceSqlError
      | Channels.ChannelServiceError
      | ThreadReplies.ChannelThreadReplyError
      | Workflows.WorkflowInputError
    > {
      if (reply.text.trim() === "" || reply.messageId === reply.replyToMessageId) return "filtered";
      const available = yield* Effect.result(channels.replyChannel());
      if (Result.isFailure(available)) return "filtered";
      const { config, channel } = available.success;
      const access = replyAccess(config, reply);
      if (access === null) return "filtered";
      const replyKey = { channel, incomingMessageId: reply.messageId };
      if ((yield* store.readReplyOutcome(replyKey)) !== null) return "duplicate";
      const now = yield* Clock.currentTimeMillis;
      const delivery = yield* store.findReplyable({
        channel,
        chat: reply.chatId,
        messageId: reply.replyToMessageId,
        now,
      });
      if (delivery === null) {
        const pending = yield* store.hasPendingSend({ channel, chat: reply.chatId, now });
        return pending ? "pending" : "filtered";
      }
      const parsed = decodeReference(delivery.replyReference);
      if (parsed._tag === "None") return "filtered";
      const reference = parsed.value;
      const label = reply.senderName?.trim() || reply.senderAddress?.trim() || "iMessage owner";
      const sender = { label: label.slice(0, 160) };
      let result: "answered" | "closed" | "invalid" | "unresumable" | "not_approver";
      let choices: string | undefined;
      if (reference.kind === "workflow") {
        if (Option.isNone(workflows)) return "error";
        const answer = yield* workflows.value.answerChannelReply({
          runId: reference.runId,
          name: reference.name,
          waitToken: reference.waitToken,
          callerKey: `imessage:${channel}:${reply.messageId}`,
          text: reply.text,
          answeredBy: sender,
        });
        result = typeof answer === "object" ? "invalid" : answer === "not_open" ? "closed" : answer;
        if (typeof answer === "object") choices = answer.choices;
      } else {
        const answer = yield* replies.receive({
          threadId: reference.threadId,
          ...(reference.requestId === undefined ? {} : { requestId: reference.requestId }),
          showsRequest: reference.showsRequest === true,
          canApprove: access.canApprove,
          channel,
          incomingMessageId: reply.messageId,
          sender,
          text: reply.text,
        });
        result = typeof answer === "object" ? "invalid" : answer;
        if (typeof answer === "object")
          choices = `That reply did not match the options.\n\n${answer.invalid}`;
      }
      if (result !== "answered") {
        const closed =
          reference.kind === "thread" && reference.requestId === undefined
            ? "That thread is closed."
            : "That question is closed.";
        const text = {
          closed,
          invalid:
            choices ??
            "That reply did not match a choice. Please reply with one of the listed choices.",
          unresumable: "This request needs to be answered in X Code.",
          not_approver:
            "You do not have permission to answer permission requests from this chat. The request is still waiting.",
        }[result];
        yield* channels.sendReplyNotice({
          channel,
          chatId: reply.chatId,
          text,
          // People answer the newest message, so the notice accepts the corrected reply too.
          ...(result === "invalid" ? { replyReference: delivery.replyReference } : {}),
          dedupeKey: `reply-notice:${reply.messageId}:${result}`,
        });
      }
      yield* store.recordReplyOutcome({
        ...replyKey,
        deliveryId: delivery.id,
        outcome: result,
      });
      return "accepted";
    },
    (effect, { messageId }) => {
      let hash = 0;
      for (let index = 0; index < messageId.length; index++) {
        hash = (hash * 31 + messageId.charCodeAt(index)) >>> 0;
      }
      return receiveLocks[hash % receiveLocks.length]!.withPermits(1)(effect).pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not route an iMessage reply.").pipe(Effect.as("error" as const)),
        ),
      );
    },
  );

  const catchUp = Effect.fn("ChannelReplyService.catchUp")(
    function* (onlyChat?: string) {
      const available = yield* Effect.result(channels.replyChannel());
      if (Result.isFailure(available)) return;
      const { adapter, channel, config } = available.success;
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* store.listReplyable({ channel, now });
      const chats = new Map<string, { earliest: number; targets: Set<string> }>();
      for (const row of rows) {
        if (onlyChat !== undefined && row.chat !== onlyChat) continue;
        const entry = chats.get(row.chat) ?? { earliest: row.sentAt, targets: new Set<string>() };
        entry.earliest = Math.min(entry.earliest, row.sentAt);
        entry.targets.add(row.messageId);
        chats.set(row.chat, entry);
      }
      for (const [chatId, { earliest, targets }] of chats) {
        for (let offset = 0; ; offset += CHANNEL_PAGE_SIZE) {
          const page = yield* Effect.result(
            adapter.listMessages(chatId, earliest - 120_000, offset),
          );
          if (Result.isFailure(page)) break;
          for (const message of page.success) {
            if (
              message.replyToId === undefined ||
              !targets.has(message.replyToId) ||
              message.text === undefined ||
              message.reaction ||
              message.system
            )
              continue;
            yield* receive({
              account: config.account,
              chatId,
              messageId: message.id,
              replyToMessageId: message.replyToId,
              text: message.text,
              isFromMe: message.isFromMe,
              ...(message.sender === undefined ? {} : { senderAddress: message.sender.address }),
              ...(message.sender?.displayName === undefined
                ? {}
                : { senderName: message.sender.displayName }),
            });
          }
          if (page.success.length < CHANNEL_PAGE_SIZE) break;
        }
      }
    },
    (effect) => catchUpLock.withPermits(1)(effect).pipe(Effect.ignore),
  );

  return ChannelReplyService.of({
    receive,
    start: Effect.gen(function* () {
      const settled = yield* channels.subscribeReplyableDeliveries;
      yield* Stream.runForEach(settled, catchUp).pipe(Effect.forkScoped);
      yield* reconnects.pipe(Effect.andThen(catchUp()), Effect.forever, Effect.forkScoped);
      yield* catchUp().pipe(
        Effect.repeat(Schedule.spaced(Duration.minutes(10))),
        Effect.forkScoped,
      );
    }),
  });
});

export const layer = Layer.effect(ChannelReplyService, make);
