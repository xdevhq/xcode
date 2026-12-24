import { SECRET_REDACTED } from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export const CHANNEL_PAGE_SIZE = 500;

export type ChannelTransport = {
  readonly use: <A, E, R>(
    run: (client: HttpClient.HttpClient, requestStarted: () => boolean) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
};

export class ChannelRequestError extends Schema.TaggedError<ChannelRequestError>()(
  "ChannelRequestError",
  {
    reason: Schema.Literals([
      "configuration",
      "transport",
      "timeout",
      "http-status",
      "invalid-response",
    ]),
    retrySafe: Schema.Boolean,
    status: Schema.optionalKey(Schema.Number),
  },
) {
  override get message() {
    return `iMessage relay request failed (${this.reason}${this.status === undefined ? "" : `, HTTP ${this.status}`}).`;
  }
}

type ChannelParticipant = { readonly address: string; readonly displayName?: string };
export type ChannelChat = {
  readonly id: string;
  readonly displayName?: string;
  readonly isGroup: boolean;
  readonly participants: readonly ChannelParticipant[];
};

export type ChannelMessage = {
  readonly id: string;
  readonly chatId?: string;
  readonly temporaryId?: string;
  readonly text?: string;
  readonly isFromMe: boolean;
  readonly status?: string;
  readonly error?: number;
  readonly reaction: boolean;
  readonly system: boolean;
  readonly timestamp: number;
  readonly replyToId?: string;
  readonly sender?: ChannelParticipant;
};

export interface ChannelAdapter {
  readonly listChats: (
    offset: number,
  ) => Effect.Effect<readonly ChannelChat[], ChannelRequestError>;
  readonly getChat: (chatId: string) => Effect.Effect<ChannelChat, ChannelRequestError>;
  readonly listMessages: (
    chatId: string,
    after: number,
    offset: number,
  ) => Effect.Effect<readonly ChannelMessage[], ChannelRequestError>;
  readonly send: (
    chatId: string,
    text: string,
    temporaryId: string,
  ) => Effect.Effect<ChannelMessage, ChannelRequestError>;
  readonly test: () => Effect.Effect<void, ChannelRequestError>;
}

const Handle = Schema.Struct({
  address: Schema.String,
  contactName: Schema.optionalKey(Schema.String),
});
const Chat = Schema.Struct({
  guid: Schema.NonEmptyString,
  displayName: Schema.optionalKey(Schema.String),
  isGroup: Schema.Boolean,
  participants: Schema.Array(Handle),
});
const Message = Schema.Struct({
  guid: Schema.NonEmptyString,
  chatGuid: Schema.optionalKey(Schema.String),
  tempGuid: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  isFromMe: Schema.Boolean,
  status: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Number),
  reaction: Schema.optionalKey(Schema.Unknown),
  isSystem: Schema.optionalKey(Schema.Boolean),
  itemType: Schema.optionalKey(Schema.Number),
  groupAction: Schema.optionalKey(Schema.Number),
  groupTitle: Schema.optionalKey(Schema.String),
  date: Schema.DateTimeUtcFromString,
  replyToGuid: Schema.optionalKey(Schema.String),
  sender: Schema.optionalKey(Handle),
});
const SendError = Schema.Struct({
  error: Schema.Struct({ retrySafe: Schema.Literal(true) }),
});

const channelParticipant = ({ address, contactName }: typeof Handle.Type): ChannelParticipant => ({
  address,
  ...(contactName ? { displayName: contactName } : {}),
});

const channelChat = ({
  guid,
  displayName,
  isGroup,
  participants,
}: typeof Chat.Type): ChannelChat => ({
  id: guid,
  ...(displayName ? { displayName } : {}),
  isGroup,
  participants: participants.map(channelParticipant),
});

const channelMessage = (message: typeof Message.Type): ChannelMessage => ({
  id: message.guid,
  ...(message.chatGuid ? { chatId: message.chatGuid } : {}),
  ...(message.tempGuid ? { temporaryId: message.tempGuid } : {}),
  ...(message.text === undefined ? {} : { text: message.text }),
  isFromMe: message.isFromMe,
  ...(message.status ? { status: message.status } : {}),
  ...(message.error === undefined ? {} : { error: message.error }),
  reaction: message.reaction != null,
  system:
    message.isSystem === true ||
    (message.itemType ?? 0) !== 0 ||
    (message.groupAction ?? 0) !== 0 ||
    Boolean(message.groupTitle),
  timestamp: message.date.epochMilliseconds,
  ...(message.replyToGuid ? { replyToId: message.replyToGuid } : {}),
  ...(message.sender ? { sender: channelParticipant(message.sender) } : {}),
});

const decodeMessage = Schema.decodeUnknownResult(Message);

export const decodeImessageMessage = (input: unknown): ChannelMessage | undefined => {
  const decoded = decodeMessage(input);
  return Result.isSuccess(decoded) ? channelMessage(decoded.success) : undefined;
};

const get = { method: "GET" } as const;
type RequestOptions =
  | typeof get
  | {
      readonly method: "POST";
      readonly body: { readonly text: string; readonly tempGuid: string };
    };

const chatPath = (chatId: string) => ["chats", chatId] as const;

export const makeImessageChannel = (
  config: { readonly url: string; readonly apiKey: string; readonly account: string },
  transport: ChannelTransport,
): ChannelAdapter => {
  const request = Effect.fn("ImessageChannel.request")(function* <A, I>(
    path: readonly string[],
    query: Record<string, string> | undefined,
    options: RequestOptions,
    schema: Schema.Codec<A, I>,
  ) {
    const sending = options.method === "POST";
    const url = URL.parse(config.url);
    const segments = ["api", "v1", "accounts", config.account, ...path];
    if (
      !url ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.href.includes("#") ||
      url.search ||
      !config.apiKey ||
      config.apiKey === SECRET_REDACTED ||
      /[^\x21-\x7e]/.test(config.apiKey) ||
      segments.some((part) => !part || part === "." || part === ".." || !part.isWellFormed())
    ) {
      return yield* new ChannelRequestError({ reason: "configuration", retrySafe: true });
    }
    url.pathname =
      url.pathname.replace(/\/+$/, "") + "/" + segments.map(encodeURIComponent).join("/");
    if (query) url.search = new URLSearchParams(query).toString();

    const base = HttpClientRequest.make(options.method)(url).pipe(
      HttpClientRequest.bearerToken(config.apiKey),
      HttpClientRequest.acceptJson,
    );
    const outbound =
      options.method === "POST" ? base.pipe(HttpClientRequest.bodyJsonUnsafe(options.body)) : base;
    const decode = HttpClientResponse.schemaBodyJson(Schema.Struct({ data: schema }));

    // Network and JSON errors can carry the authorization header or private message content.
    return yield* transport.use((client, requestStarted) =>
      Effect.gen(function* () {
        const response = yield* HttpClient.withScope(client)
          .execute(outbound)
          .pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line xcode/require-error-cause -- HTTP failures contain credentials.
                new ChannelRequestError({
                  reason: "transport",
                  retrySafe: !sending || !requestStarted(),
                }),
            ),
          );
        if (response.status < 200 || response.status >= 300) {
          const canRetry = sending
            ? yield* HttpClientResponse.schemaBodyJson(SendError)(response).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              )
            : true;
          return yield* new ChannelRequestError({
            reason: "http-status",
            status: response.status,
            retrySafe: canRetry,
          });
        }
        return yield* decode(response).pipe(
          Effect.map(({ data }) => data),
          Effect.mapError(
            () =>
              // oxlint-disable-next-line xcode/require-error-cause -- Decode failures quote private messages.
              new ChannelRequestError({
                reason: "invalid-response",
                retrySafe: !sending,
              }),
          ),
        );
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(Tracer.DisablePropagation, true),
        Effect.scoped,
        Effect.withTracerEnabled(false),
        Effect.timeoutOrElse({
          duration: sending ? "12 minutes" : "15 seconds",
          orElse: () =>
            Effect.fail(
              new ChannelRequestError({
                reason: "timeout",
                retrySafe: !sending || !requestStarted(),
              }),
            ),
        }),
      ),
    );
  });

  const page = (offset: number) => ({ offset: String(offset), limit: String(CHANNEL_PAGE_SIZE) });

  const getChat = Effect.fn("ImessageChannel.getChat")(function* (chatId: string) {
    const chat = yield* request(chatPath(chatId), undefined, get, Chat);
    if (chat.guid !== chatId) {
      return yield* new ChannelRequestError({ reason: "invalid-response", retrySafe: true });
    }
    return channelChat(chat);
  });

  return {
    listChats: (offset) =>
      request(["chats"], { ...page(offset), archived: "true" }, get, Schema.Array(Chat)).pipe(
        Effect.map((chats) => chats.map(channelChat)),
      ),
    getChat,
    listMessages: (chatId, after, offset) =>
      request(
        [...chatPath(chatId), "messages"],
        {
          ...page(offset),
          after: DateTime.formatIso(DateTime.makeUnsafe(after)),
          sort: "asc",
          withAttachments: "false",
          withReactions: "false",
        },
        get,
        Schema.Array(Message),
      ).pipe(Effect.map((messages) => messages.map(channelMessage))),
    send: Effect.fn("ImessageChannel.send")(function* (chatId, text, temporaryId) {
      yield* getChat(chatId);
      const message = yield* request(
        [...chatPath(chatId), "messages"],
        undefined,
        {
          method: "POST",
          body: { text, tempGuid: temporaryId },
        },
        Message,
      );
      return channelMessage(message);
    }),
    test: Effect.fn("ImessageChannel.test")(function* () {
      yield* request([], undefined, get, Schema.Struct({ id: Schema.NonEmptyString }));
      yield* request(["chats"], { limit: "1" }, get, Schema.Array(Chat));
    }),
  };
};
