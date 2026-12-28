import * as Verification from "../webhooks/ChannelWebhookVerification.ts";
import {
  ChannelServiceError,
  IMESSAGE_WEBHOOK_HOOK_ID,
  SECRET_REDACTED,
  type ExternalNotificationEvent,
  type ImessageNotificationChannel,
  type ProjectId,
} from "@xcode/contracts";
import {
  CHANNEL_PAGE_SIZE,
  makeImessageChannel,
  type ChannelAdapter,
  type ChannelChat,
  type ChannelMessage,
} from "@xcode/external-notifications/imessage";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schedule from "effect/Schedule";
import * as HttpServer from "effect/http/HttpServer";
import { SelfHostedRelayHookBaseUrl } from "../relay/SelfHostedRelayConnector.ts";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as GuardedNotificationHttp from "../notifications/GuardedNotificationHttp.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Deliveries from "./ChannelDeliveryStore.ts";

const minute = 60_000;
const sendWindow = 15 * minute;
const skew = 2 * minute;
const lifetime = 24 * 60 * minute;
const searchLimit = 100;

type AgentAccess = ImessageNotificationChannel["agentAccess"];
type Send = {
  readonly chatId: string;
  readonly text: string;
  readonly replyReference?: string;
};
type RepoMergeRecipient = {
  readonly channel: string;
  readonly chatId: string;
  readonly projectIds?: readonly ProjectId[];
};

export class ChannelService extends Context.Service<
  ChannelService,
  {
    readonly search: (query: string) => Effect.Effect<readonly ChannelChat[], ChannelServiceError>;
    readonly searchForAgent: (
      query: string,
      options?: { readonly savedOnly?: boolean },
    ) => Effect.Effect<readonly ChannelChat[], ChannelServiceError>;
    readonly sendForAgent: (
      input: Send,
    ) => Effect.Effect<Deliveries.ChannelDelivery, ChannelServiceError>;
    readonly sendToSavedRecipient: (
      input: Send & { readonly dedupeKey: string },
    ) => Effect.Effect<Deliveries.ChannelDelivery, ChannelServiceError>;
    readonly agentAccess: () => Effect.Effect<AgentAccess>;
    /** `compose` runs only when a chat wants the alert: undefined keeps the plain text, null drops it. */
    readonly notify: (
      event: ExternalNotificationEvent,
      compose?: Effect.Effect<
        { readonly text: string; readonly replyReference: string } | null | undefined
      >,
    ) => Effect.Effect<void>;
    readonly listRepoMergeRecipients: () => Effect.Effect<readonly RepoMergeRecipient[]>;
    readonly sendRepoMergeAlert: (
      input: Send & {
        readonly channel: string;
        readonly projectIds: readonly ProjectId[];
        readonly dedupeKey: string;
      },
    ) => Effect.Effect<Deliveries.ChannelDelivery | null, ChannelServiceError>;
    readonly test: () => Effect.Effect<{ readonly webhookVerified: boolean }, ChannelServiceError>;
    readonly webhookUrl: (
      rotate: boolean,
    ) => Effect.Effect<{ readonly url: string }, ChannelServiceError>;
    readonly replyChannel: () => Effect.Effect<
      {
        readonly adapter: ChannelAdapter;
        readonly channel: string;
        readonly config: ImessageNotificationChannel;
      },
      ChannelServiceError
    >;
    readonly subscribeReplyableDeliveries: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
    readonly sendReplyNotice: (
      input: Send & { readonly channel: string; readonly dedupeKey: string },
    ) => Effect.Effect<Deliveries.ChannelDelivery, ChannelServiceError>;
    readonly start: Effect.Effect<void, ChannelServiceError, Scope.Scope>;
  }
>()("xcode/channels/ChannelService") {}

export { ChannelServiceError };

const error = (message: string) => new ChannelServiceError({ message });
const persistenceFailed = () => error("Could not record iMessage delivery.");
const settingsFailed = () => error("Could not read iMessage settings.");
const normalizedText = (text: string) => text.replace(/\r\n?/g, "\n").normalize("NFC");
const matchesProject = (filter: readonly string[] | undefined, projectIds: readonly string[]) =>
  filter === undefined || filter.length === 0 || filter.some((id) => projectIds.includes(id));

const messageStatus = ({
  status,
  error: messageError,
}: ChannelMessage): "not_sent" | "sent" | "uncertain" =>
  status === "failed" || (messageError !== undefined && messageError !== 0)
    ? "not_sent"
    : status === "sent" || status === "delivered" || status === "read"
      ? "sent"
      : "uncertain";

const isFallbackMatch = (delivery: Deliveries.ChannelDelivery, message: ChannelMessage) =>
  message.isFromMe &&
  !message.reaction &&
  !message.system &&
  message.temporaryId === undefined &&
  message.replyToId === undefined &&
  message.text !== undefined &&
  delivery.text !== null &&
  message.timestamp >= delivery.sentAt - skew &&
  message.timestamp <= delivery.sentAt + sendWindow &&
  normalizedText(message.text) === normalizedText(delivery.text);

const readPages = Effect.fn("ChannelService.readPages")(function* <A, E>(
  read: (offset: number) => Effect.Effect<readonly A[], E>,
  visit: (page: readonly A[]) => boolean,
) {
  for (let offset = 0; ; offset += CHANNEL_PAGE_SIZE) {
    const page = yield* read(offset);
    if (visit(page) || page.length < CHANNEL_PAGE_SIZE) return;
  }
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const transport = yield* GuardedNotificationHttp.GuardedNotificationHttp;
  const store = yield* Deliveries.ChannelDeliveryStore;
  const started = yield* Ref.make(false);
  const replyableDeliveries = yield* PubSub.sliding<string>(64);
  const random = yield* SecureRandom.SecureRandom;
  const uuid = random.uuidV4().pipe(Effect.mapError(persistenceFailed));
  const verification = yield* Effect.serviceOption(Verification.ChannelWebhookVerification);
  const relayHookBase = yield* SelfHostedRelayHookBaseUrl;
  const http = yield* Effect.serviceOption(HttpServer.HttpServer);
  const directHookBase = Option.map(
    http,
    ({ address }) => `${HttpServer.formatAddress(address)}/api/hooks`,
  );

  const readConfig = settings.getSettings.pipe(
    Effect.mapError(settingsFailed),
    Effect.map((value) => value.notificationChannels?.imessage),
  );
  const configuredChannel = Effect.fn("ChannelService.configuredChannel")(function* (
    config: ImessageNotificationChannel | undefined,
    requireEnabled = true,
  ) {
    if (
      !config ||
      (requireEnabled && !config.enabled) ||
      !config.apiKey ||
      config.apiKey === SECRET_REDACTED ||
      !config.url ||
      !config.account
    ) {
      return yield* error("The iMessage channel is unavailable.");
    }
    const endpoint = URL.canParse(config.url) ? new URL(config.url) : undefined;
    if (endpoint === undefined) return yield* error("The iMessage relay URL is invalid.");
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, "");
    const identity = new TextEncoder().encode(
      `${endpoint.href.length}:${endpoint.href}${config.account}`,
    );
    const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", identity));
    const channel = "imessage:" + Buffer.from(digest).toString("base64url");
    const adapter = makeImessageChannel(
      {
        url: config.url,
        apiKey: config.apiKey,
        account: config.account,
      },
      transport,
    );
    return { config, channel, adapter };
  });
  const readChannel = (requireEnabled = true) =>
    readConfig.pipe(Effect.flatMap((config) => configuredChannel(config, requireEnabled)));

  const searchChats = Effect.fn("ChannelService.searchChats")(function* (
    adapter: ChannelAdapter,
    query: string,
    saved?: ReadonlySet<string>,
  ) {
    const needle = query.trim().toLowerCase();
    const matches = new Map<string, ChannelChat>();
    yield* readPages(adapter.listChats, (page) => {
      for (const chat of page) {
        if (saved !== undefined && !saved.has(chat.id)) continue;
        if (
          [
            chat.displayName,
            ...chat.participants.flatMap(({ address, displayName }) => [address, displayName]),
          ].some((value) => value?.toLowerCase().includes(needle)) ||
          needle === ""
        ) {
          matches.set(chat.id, chat);
        }
        if (matches.size >= searchLimit) return true;
      }
      return false;
    }).pipe(Effect.mapError((cause) => error(cause.message)));
    return [...matches.values()];
  });

  const finish = (
    delivery: Deliveries.ChannelDelivery,
    status: "sent" | "uncertain" | "not_sent" | "failed" | "unknown",
    messageId?: string,
  ) =>
    store
      .finish({
        id: delivery.id,
        temporaryId: delivery.temporaryId,
        status,
        ...(messageId === undefined ? {} : { messageId }),
      })
      .pipe(
        Effect.mapError(persistenceFailed),
        Effect.tap((updated) =>
          updated && status === "sent" && delivery.replyReference !== null
            ? PubSub.publish(replyableDeliveries, delivery.chat)
            : Effect.void,
        ),
      );

  const sendAttempt = Effect.fn("ChannelService.sendAttempt")(function* (
    adapter: ChannelAdapter,
    delivery: Deliveries.ChannelDelivery,
  ) {
    if (delivery.text === null) {
      yield* finish(delivery, "failed");
      return { ...delivery, status: "failed" } as const;
    }
    const result = yield* Effect.result(
      adapter.send(delivery.chat, delivery.text, delivery.temporaryId),
    ).pipe(Effect.onInterrupt(() => finish(delivery, "uncertain").pipe(Effect.ignore)));
    const status: "sent" | "not_sent" | "uncertain" = Result.isSuccess(result)
      ? messageStatus(result.success)
      : result.failure.retrySafe
        ? "not_sent"
        : "uncertain";
    const messageId = Result.isSuccess(result) ? result.success.id : undefined;
    const updated = yield* finish(delivery, status, messageId);
    if (updated) return { ...delivery, status, messageId: messageId ?? null };
    yield* finish(delivery, "uncertain");
    return { ...delivery, status: "uncertain" } as const;
  });

  const retryNotSent = Effect.fn("ChannelService.retryNotSent")(function* (
    adapter: ChannelAdapter,
    delivery: Deliveries.ChannelDelivery,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (delivery.dedupeKey === null || delivery.attempt > 1 || now >= delivery.expiresAt) {
      yield* finish(delivery, "failed");
      return { ...delivery, status: "failed" } as const;
    }
    const retry = yield* store
      .claimRetry({
        id: delivery.id,
        temporaryId: delivery.temporaryId,
        newTemporaryId: yield* uuid,
        sentAt: now,
      })
      .pipe(Effect.mapError(persistenceFailed));
    if (retry === null) return delivery;
    const result = yield* sendAttempt(adapter, retry);
    if (result.status !== "not_sent") return result;
    yield* finish(result, "failed");
    return { ...result, status: "failed" } as const;
  });

  const send = Effect.fn("ChannelService.send")(function* (
    adapter: ChannelAdapter,
    channel: string,
    input: Send,
    dedupeKey: string | null,
    preserveDestination = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const { created, delivery } = yield* store
      .claim({
        id: yield* uuid,
        channel,
        chat: input.chatId,
        temporaryId: yield* uuid,
        text: input.text,
        replyReference: input.replyReference ?? null,
        dedupeKey,
        preserveDestination,
        sentAt: now,
        expiresAt: now + lifetime,
      })
      .pipe(Effect.mapError(persistenceFailed));
    if (!created) return delivery;
    const result = yield* sendAttempt(adapter, delivery);
    return result.status === "not_sent" ? yield* retryNotSent(adapter, result) : result;
  });

  const recoverChat = Effect.fn("ChannelService.recoverChat")(function* (
    adapter: ChannelAdapter,
    deliveries: readonly Deliveries.ChannelDelivery[],
  ) {
    const first = deliveries[0];
    if (first === undefined) return;
    const claimed = new Set(
      yield* store.listClaimedMessageIds(first).pipe(Effect.mapError(persistenceFailed)),
    );
    const messages = new Map<string, ChannelMessage>();
    const earliest = Math.min(...deliveries.map(({ sentAt }) => sentAt));
    const read = yield* Effect.result(
      readPages(
        (offset) => adapter.listMessages(first.chat, earliest - skew, offset),
        (page) => {
          for (const message of page) {
            if (message.isFromMe && !message.reaction && !message.system)
              messages.set(message.id, message);
          }
          return false;
        },
      ),
    );
    if (Result.isFailure(read)) return;
    const now = yield* Clock.currentTimeMillis;
    for (const delivery of deliveries) {
      const exact = [...messages.values()].filter(
        (message) =>
          (message.temporaryId === delivery.temporaryId || message.id === delivery.messageId) &&
          (message.id === delivery.messageId || !claimed.has(message.id)),
      );
      const fallback = [...messages.values()].filter(
        (message) => !claimed.has(message.id) && isFallbackMatch(delivery, message),
      );
      const candidates = exact.length > 0 ? exact : fallback;
      if (candidates.length > 1) continue;
      const match = candidates[0];
      if (
        match !== undefined &&
        (exact.length > 0 || deliveries.filter((item) => isFallbackMatch(item, match)).length === 1)
      ) {
        const status = messageStatus(match);
        if (yield* finish(delivery, status, match.id)) {
          claimed.add(match.id);
          if (status === "not_sent")
            yield* retryNotSent(adapter, { ...delivery, messageId: match.id });
        }
      } else if (
        match === undefined &&
        delivery.messageId === null &&
        now >= delivery.sentAt + sendWindow
      ) {
        if (yield* finish(delivery, "not_sent")) yield* retryNotSent(adapter, delivery);
      }
    }
  });

  const recover = Effect.fn("ChannelService.recover")(function* () {
    const unresolved = yield* store.listUncertain().pipe(Effect.mapError(persistenceFailed));
    if (unresolved.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    const channel = yield* Effect.result(readChannel());
    const chats = new Map<string, Deliveries.ChannelDelivery[]>();
    for (const delivery of unresolved) {
      if (now >= delivery.expiresAt) {
        yield* finish(delivery, delivery.status === "not_sent" ? "failed" : "unknown");
        continue;
      }
      if (Result.isFailure(channel) || channel.success.channel !== delivery.channel) continue;
      if (delivery.status === "not_sent") {
        yield* retryNotSent(channel.success.adapter, delivery);
        continue;
      }
      const chatDeliveries = chats.get(delivery.chat) ?? [];
      chatDeliveries.push(delivery);
      chats.set(delivery.chat, chatDeliveries);
    }
    if (Result.isSuccess(channel)) {
      const { adapter } = channel.success;
      for (const chatDeliveries of chats.values()) yield* recoverChat(adapter, chatDeliveries);
    }
  });

  return ChannelService.of({
    search: Effect.fn("ChannelService.search")(function* (query) {
      const { adapter } = yield* readChannel(false);
      return yield* searchChats(adapter, query);
    }),
    searchForAgent: Effect.fn("ChannelService.searchForAgent")(function* (query, options) {
      const { config, adapter } = yield* readChannel();
      if (config.agentAccess === "off") return yield* error("Agent access to iMessage is off.");
      return yield* searchChats(
        adapter,
        query,
        options?.savedOnly === true || config.agentAccess === "saved"
          ? new Set(config.recipients.map(({ chatId }) => chatId))
          : undefined,
      );
    }),
    sendForAgent: Effect.fn("ChannelService.sendForAgent")(function* (input) {
      const { config, adapter, channel } = yield* readChannel();
      if (config.agentAccess === "off") return yield* error("Agent access to iMessage is off.");
      if (
        config.agentAccess === "saved" &&
        !config.recipients.some(({ chatId }) => input.chatId === chatId)
      ) {
        return yield* error("Agents may send iMessage only to saved recipients.");
      }
      const delivery = yield* send(adapter, channel, input, null);
      if (delivery.status === "sent") return delivery;
      return yield* error(
        delivery.status === "failed"
          ? "The iMessage could not be sent."
          : "The iMessage delivery is uncertain. Do not send it again.",
      );
    }),
    sendToSavedRecipient: Effect.fn("ChannelService.sendToSavedRecipient")(function* (input) {
      const existing = yield* store
        .findKeyed(input.chatId, input.dedupeKey)
        .pipe(Effect.mapError(persistenceFailed));
      if (existing !== null) return existing;
      const { config, adapter, channel } = yield* readChannel();
      if (!config.recipients.some(({ chatId }) => input.chatId === chatId)) {
        return yield* error("This iMessage recipient is no longer saved.");
      }
      return yield* send(adapter, channel, input, input.dedupeKey, true);
    }),
    agentAccess: Effect.fn("ChannelService.agentAccess")(() =>
      readChannel().pipe(
        Effect.map(({ config }) => config.agentAccess),
        Effect.orElseSucceed(() => "off" as const),
      ),
    ),
    notify: Effect.fn("ChannelService.notify")(function* (event, compose = Effect.undefined) {
      const channel = yield* Effect.result(readChannel());
      if (Result.isFailure(channel)) return;
      const { config, adapter, channel: id } = channel.success;
      const recipients = config.recipients.filter(
        (recipient) =>
          recipient.enabled &&
          recipient.events.includes(event.eventType) &&
          matchesProject(
            recipient.projectIds,
            event.projectId === undefined ? [] : [event.projectId],
          ),
      );
      if (recipients.length === 0) return;
      const message = yield* compose;
      if (message === null) return;
      const { text, replyReference } = message ?? {
        text: `${event.environmentName}: ${event.title}`,
        replyReference: undefined,
      };
      for (const { chatId } of recipients) {
        yield* send(
          adapter,
          id,
          { chatId, text, ...(replyReference === undefined ? {} : { replyReference }) },
          event.occurrenceId,
        ).pipe(Effect.ignore);
      }
    }),
    listRepoMergeRecipients: Effect.fn("ChannelService.listRepoMergeRecipients")(() =>
      readChannel().pipe(
        Effect.map(({ config, channel }) =>
          config.recipients.flatMap(({ enabled, repoMergeAlerts, chatId, projectIds }) =>
            enabled && repoMergeAlerts
              ? [{ channel, chatId, ...(projectIds === undefined ? {} : { projectIds }) }]
              : [],
          ),
        ),
        Effect.orElseSucceed(() => []),
      ),
    ),
    sendRepoMergeAlert: Effect.fn("ChannelService.sendRepoMergeAlert")(function* (input) {
      const config = yield* readConfig;
      const recipient = config?.recipients.find(({ chatId }) => chatId === input.chatId);
      if (
        !config?.enabled ||
        !recipient?.enabled ||
        !recipient.repoMergeAlerts ||
        !matchesProject(recipient.projectIds, input.projectIds)
      )
        return null;
      const { adapter, channel } = yield* configuredChannel(config);
      if (channel !== input.channel) return null;
      return yield* send(adapter, channel, input, input.dedupeKey);
    }),
    test: Effect.fn("ChannelService.test")(function* () {
      const { adapter, config } = yield* readChannel(false);
      yield* adapter.test().pipe(Effect.mapError((cause) => error(cause.message)));
      const webhookVerified = Option.isSome(verification)
        ? yield* verification.value.isVerified(config)
        : false;
      return { webhookVerified };
    }),
    webhookUrl: Effect.fn("ChannelService.webhookUrl")(function* (rotate) {
      const base = relayHookBase ?? Option.getOrNull(directHookBase);
      if (base === null) return yield* error("The webhook address is unavailable.");
      const token = yield* settings
        .imessageWebhookToken(rotate)
        .pipe(Effect.mapError(settingsFailed));
      return { url: `${base}/${IMESSAGE_WEBHOOK_HOOK_ID}/${token}` };
    }),
    replyChannel: Effect.fn("ChannelService.replyChannel")(() => readChannel()),
    subscribeReplyableDeliveries: PubSub.subscribe(replyableDeliveries).pipe(
      Effect.map(Stream.fromSubscription),
    ),
    sendReplyNotice: Effect.fn("ChannelService.sendReplyNotice")(function* (input) {
      const { adapter, channel } = yield* readChannel();
      if (channel !== input.channel) return yield* error("The iMessage account changed.");
      return yield* send(adapter, channel, input, input.dedupeKey);
    }),
    start: Effect.gen(function* () {
      if (yield* Ref.getAndSet(started, true)) return;
      yield* store.markInterrupted().pipe(Effect.mapError(persistenceFailed));
      yield* recover().pipe(
        Effect.catchTags({ ChannelServiceError: (cause) => Effect.logWarning(cause.message) }),
        Effect.repeat(Schedule.spaced("2 minutes")),
        Effect.forkScoped,
      );
    }),
  });
});

export const layer = Layer.effect(ChannelService, make).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
