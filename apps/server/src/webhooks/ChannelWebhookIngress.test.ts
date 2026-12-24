import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The sender uses an independent HMAC implementation.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChannelReplies from "../channels/ChannelReplyService.ts";
import * as Settings from "../serverSettings.ts";
import * as Ingress from "./ChannelWebhookIngress.ts";
import * as Verification from "./ChannelWebhookVerification.ts";

const config = {
  url: "https://relay.example",
  account: "account-1",
  webhookToken: "a".repeat(43),
  signingSecret: "test-imsg-signing-secret",
  enabled: true,
  agentAccess: "off",
  recipients: [],
} as const;

const reply = {
  guid: "incoming",
  date: "2026-12-23T00:00:00Z",
  chatGuid: "group",
  replyToGuid: "outgoing",
  text: "yes",
  isFromMe: false,
  sender: { address: "allowed@example.test", contactName: "Allowed" },
};

const event = (
  data: unknown = reply,
  type = "message.new",
  account = config.account as string,
) => ({
  type,
  account,
  data,
});

const input = (timestamp: number, value: unknown = event()) => {
  const text = JSON.stringify(value);
  const tag = NodeCrypto.createHmac("sha256", config.signingSecret)
    .update(`${timestamp}.${text}`)
    .digest("hex");
  return {
    method: "POST",
    hookId: "ch-imessage",
    token: config.webhookToken,
    body: new TextEncoder().encode(text),
    headers: { "x-imsg-signature": `sha256=${tag}`, "x-imsg-timestamp": String(timestamp) },
  };
};

const layer = (receive: ChannelReplies.ChannelReplyService["Service"]["receive"]) =>
  Ingress.layer.pipe(
    Layer.provide(
      Layer.succeed(ChannelReplies.ChannelReplyService, { receive, start: Effect.void }),
    ),
    Layer.provideMerge(Verification.layer),
    Layer.provideMerge(
      Settings.ServerSettingsService.layerTest({
        notificationChannels: { imessage: config },
      }),
    ),
    Layer.provide(PlatformNodeCrypto.layer),
  );

describe("iMessage webhook ingress", () => {
  it.effect("checks the token and signature before parsing or dispatching", () => {
    const received: unknown[] = [];
    return Effect.gen(function* () {
      const webhook = yield* Ingress.ChannelWebhookIngress;
      const verification = yield* Verification.ChannelWebhookVerification;
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      expect(yield* verification.isVerified(config)).toBe(false);
      expect(yield* webhook.receive({ ...input(now), token: "wrong" })).toBe("not_found");
      expect(yield* webhook.receive({ ...input(now), hookId: "ch-other" })).toBe("not_found");
      expect(yield* webhook.receive(input(now - 301))).toBe("rejected_signature");
      expect(yield* webhook.receive(input(now + 301))).toBe("rejected_signature");
      expect(
        yield* webhook.receive({
          ...input(now),
          body: input(now, event({ ...reply, text: "no" })).body,
        }),
      ).toBe("rejected_signature");
      expect(yield* webhook.receive(input(now, null))).toBe("invalid");
      expect(yield* webhook.receive(input(now, event({}, "message.new", "other")))).toBe(
        "filtered",
      );
      expect(yield* webhook.receive(input(now, event({}, "webhook.test", "")))).toBe("filtered");
      expect(yield* verification.isVerified(config)).toBe(true);
      expect(received).toEqual([]);
      const settings = yield* Settings.ServerSettingsService;
      const webhookToken = yield* settings.imessageWebhookToken(true);
      expect(yield* webhook.receive(input(now))).toBe("not_found");
      expect(yield* verification.isVerified({ ...config, webhookToken })).toBe(false);
    }).pipe(
      Effect.provide(
        layer((message) =>
          Effect.sync(() => {
            received.push(message);
            return "accepted";
          }),
        ),
      ),
    );
  });

  it.effect("filters non-replies and passes a normalized message to reply handling", () => {
    const received: unknown[] = [];
    return Effect.gen(function* () {
      const webhook = yield* Ingress.ChannelWebhookIngress;
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      for (const data of [
        { ...reply, replyToGuid: undefined },
        { ...reply, isSystem: true },
        { ...reply, reaction: { kind: "like" } },
        { ...reply, itemType: 1 },
        { ...reply, groupTitle: "Friday" },
      ]) {
        expect(yield* webhook.receive(input(now, event(data)))).toBe("filtered");
      }
      expect(yield* webhook.receive(input(now))).toBe("pending");
      expect(received).toEqual([
        {
          account: config.account,
          chatId: "group",
          messageId: "incoming",
          replyToMessageId: "outgoing",
          text: "yes",
          isFromMe: false,
          senderAddress: "allowed@example.test",
          senderName: "Allowed",
        },
      ]);
    }).pipe(
      Effect.provide(
        layer((message) =>
          Effect.sync(() => {
            received.push(message);
            return "pending";
          }),
        ),
      ),
    );
  });
});
