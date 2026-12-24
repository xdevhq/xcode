import type { ImessageNotificationChannel } from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

type WebhookConfig = Pick<
  ImessageNotificationChannel,
  "url" | "account" | "signingSecret" | "webhookToken"
>;

export class ChannelWebhookVerification extends Context.Service<
  ChannelWebhookVerification,
  {
    readonly markVerified: (config: WebhookConfig) => Effect.Effect<void>;
    readonly isVerified: (config: WebhookConfig) => Effect.Effect<boolean>;
  }
>()("xcode/webhooks/ChannelWebhookVerification") {}

const identity = (config: WebhookConfig) =>
  JSON.stringify([config.url, config.account, config.signingSecret, config.webhookToken]);

export const layer = Layer.effect(
  ChannelWebhookVerification,
  Effect.gen(function* () {
    const lastVerified = yield* Ref.make<string | null>(null);
    return ChannelWebhookVerification.of({
      markVerified: Effect.fn("ChannelWebhookVerification.markVerified")((config) =>
        Ref.set(lastVerified, identity(config)),
      ),
      isVerified: Effect.fn("ChannelWebhookVerification.isVerified")((config) =>
        Ref.get(lastVerified).pipe(Effect.map((value) => value === identity(config))),
      ),
    });
  }),
);
