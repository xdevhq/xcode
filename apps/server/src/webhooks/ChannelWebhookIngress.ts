import { IMESSAGE_WEBHOOK_HOOK_ID, SECRET_REDACTED } from "@xcode/contracts";
import { decodeImessageMessage } from "@xcode/external-notifications/imessage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChannelReplies from "../channels/ChannelReplyService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Verification from "./ChannelWebhookVerification.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";

const signatureToleranceMs = 5 * 60_000;
const signature = { header: "x-imsg-signature", prefix: "sha256=", encoding: "hex" } as const;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const decodeEvent = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.NonEmptyString,
      account: Schema.optionalKey(Schema.String),
      data: Schema.Unknown,
    }),
  ),
);

type WebhookOutcome =
  | "accepted"
  | "duplicate"
  | "filtered"
  | "invalid"
  | "not_found"
  | "rejected_signature"
  | "pending"
  | "error";

export class ChannelWebhookIngress extends Context.Service<
  ChannelWebhookIngress,
  {
    readonly receive: (input: {
      readonly hookId: string;
      readonly token: string;
      readonly method: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Uint8Array;
    }) => Effect.Effect<WebhookOutcome>;
  }
>()("xcode/webhooks/ChannelWebhookIngress") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const verification = yield* Verification.ChannelWebhookVerification;
  const replies = yield* ChannelReplies.ChannelReplyService;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;

  return ChannelWebhookIngress.of({
    receive: Effect.fn("ChannelWebhookIngress.receive")(
      function* (input) {
        if (input.hookId !== IMESSAGE_WEBHOOK_HOOK_ID) return "not_found" as const;
        const config = (yield* settings.getSettings).notificationChannels?.imessage;
        if (
          !config?.enabled ||
          !config.webhookToken ||
          config.webhookToken === SECRET_REDACTED ||
          !(yield* constantTimeEquals(input.token, config.webhookToken).pipe(
            Effect.provideService(Digest.Digest, digest),
          ))
        )
          return "not_found" as const;

        if (input.method !== "POST") return "invalid" as const;
        const timestamp = input.headers["x-imsg-timestamp"] ?? "";
        const milliseconds = Number(timestamp) * 1_000;
        const now = yield* Clock.currentTimeMillis;
        if (
          !config.signingSecret ||
          config.signingSecret === SECRET_REDACTED ||
          !/^\d{1,13}$/u.test(timestamp) ||
          Math.abs(now - milliseconds) > signatureToleranceMs
        ) {
          return "rejected_signature" as const;
        }
        const prefix = encoder.encode(`${timestamp}.`);
        const body = new Uint8Array(prefix.length + input.body.length);
        body.set(prefix);
        body.set(input.body, prefix.length);
        if (
          !(yield* verifyWebhookSignature({
            signature,
            secret: config.signingSecret,
            headers: input.headers,
            body,
          }).pipe(Effect.provideService(Mac.Mac, mac)))
        ) {
          return "rejected_signature" as const;
        }
        const event = decodeEvent(decoder.decode(input.body));
        if (Result.isFailure(event)) return "invalid" as const;
        const { account, type, data } = event.success;
        if (type === "webhook.test") {
          yield* verification.markVerified(config);
          return "filtered" as const;
        }
        if (account !== config.account) return "filtered" as const;
        if (type !== "message.new") {
          yield* verification.markVerified(config);
          return "filtered" as const;
        }
        const message = decodeImessageMessage(data);
        if (message === undefined) return "invalid" as const;
        yield* verification.markVerified(config);
        if (
          !message.chatId ||
          !message.replyToId ||
          message.id === message.replyToId ||
          message.reaction ||
          message.system ||
          !message.text?.trim()
        ) {
          return "filtered" as const;
        }
        return yield* replies.receive({
          account,
          chatId: message.chatId,
          messageId: message.id,
          replyToMessageId: message.replyToId,
          text: message.text,
          isFromMe: message.isFromMe,
          ...(message.sender?.address ? { senderAddress: message.sender.address } : {}),
          ...(message.sender?.displayName ? { senderName: message.sender.displayName } : {}),
        });
      },
      Effect.orElseSucceed(() => "error" as const),
    ),
  });
});

export const layer = Layer.effect(ChannelWebhookIngress, make);
