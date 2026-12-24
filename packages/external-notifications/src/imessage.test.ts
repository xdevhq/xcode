import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { makeImessageChannel, type ChannelTransport } from "./imessage.ts";

const chatId = "iMessage;+;chat/123";
const chat = {
  guid: chatId,
  displayName: "Team",
  isGroup: true,
  participants: [{ address: "+15555550123", contactName: "Alex" }],
  lastMessage: { text: "private history" },
};
const message = {
  guid: "message-1",
  text: "Sent text",
  isFromMe: true,
  status: "sent",
  date: "2026-12-23T00:00:00Z",
  tempGuid: "temp-1",
};

const setup = (reply: (request: Request) => Response) =>
  Effect.gen(function* () {
    const calls: Request[] = [];
    const client = yield* HttpClient.HttpClient.pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => {
        const request = new Request(url, init);
        calls.push(request);
        return Promise.resolve(reply(request));
      }),
    );
    const transport: ChannelTransport = { use: (run) => run(client, () => true) };
    const adapter = makeImessageChannel(
      { url: "https://example.test/relay", apiKey: "relay-key", account: "account/1" },
      transport,
    );
    return { adapter, calls };
  });

it.effect("lists chat metadata without requesting or exposing message text", () =>
  Effect.gen(function* () {
    const { adapter, calls } = yield* setup(() => Response.json({ data: [chat] }));
    expect(yield* adapter.listChats(500)).toEqual([
      {
        id: chatId,
        displayName: "Team",
        isGroup: true,
        participants: [{ address: "+15555550123", displayName: "Alex" }],
      },
    ]);
    const request = calls[0]!;
    const url = new URL(request.url);
    expect(url.pathname).toBe("/relay/api/v1/accounts/account%2F1/chats");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: "500",
      offset: "500",
      archived: "true",
    });
    expect(request.headers.get("Authorization")).toBe("Bearer relay-key");
    expect(request.redirect).toBe("manual");
  }),
);

it.effect("posts only to the existing, precisely escaped chat", () =>
  Effect.gen(function* () {
    const { adapter, calls } = yield* setup((request) =>
      Response.json({ data: request.method === "GET" ? chat : message }),
    );
    const sent = yield* adapter.send(chatId, "Sent text", "temp-1");
    expect(sent).toMatchObject({ id: "message-1", status: "sent", temporaryId: "temp-1" });
    const path = "/relay/api/v1/accounts/account%2F1/chats/iMessage%3B%2B%3Bchat%2F123";
    expect(calls.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
      ["GET", path],
      ["POST", path + "/messages"],
    ]);
    expect(yield* Effect.promise(() => calls[1]!.json())).toEqual({
      text: "Sent text",
      tempGuid: "temp-1",
    });
  }),
);

it.effect("does not post when the recipient cannot be resolved", () =>
  Effect.gen(function* () {
    const { adapter, calls } = yield* setup(() =>
      Response.json({ error: { message: "chat not found" } }, { status: 404 }),
    );
    const failure = yield* adapter.send(chatId, "test", "temp-1").pipe(Effect.flip);
    expect(failure).toMatchObject({ retrySafe: true, status: 404 });
    expect(calls.map((request) => request.method)).toEqual(["GET"]);
  }),
);

it.effect("distinguishes uncertain sends from relay-confirmed safe failures", () =>
  Effect.gen(function* () {
    for (const retrySafe of [false, true]) {
      const { adapter } = yield* setup((request) =>
        request.method === "GET"
          ? Response.json({ data: chat })
          : Response.json({ error: { message: "private content", retrySafe } }, { status: 502 }),
      );
      const failure = yield* adapter.send(chatId, "test", "temp-1").pipe(Effect.flip);
      expect(failure).toMatchObject({ retrySafe, status: 502 });
      expect(JSON.stringify(failure)).not.toContain("private content");
    }
  }),
);

it.effect("reads recovery messages oldest first and preserves failed statuses", () =>
  Effect.gen(function* () {
    const { adapter, calls } = yield* setup(() =>
      Response.json({ data: [{ ...message, status: "failed", error: 22 }] }),
    );
    const recovered = yield* adapter.listMessages(chatId, 1_700_000_000_000, 1000);
    expect(recovered).toMatchObject([
      {
        id: "message-1",
        temporaryId: "temp-1",
        status: "failed",
        error: 22,
        timestamp: 1_797_984_000_000,
      },
    ]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe(
      "/relay/api/v1/accounts/account%2F1/chats/iMessage%3B%2B%3Bchat%2F123/messages",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      offset: "1000",
      limit: "500",
      after: "2023-11-14T22:13:20.000Z",
      sort: "asc",
      withAttachments: "false",
      withReactions: "false",
    });
  }),
);

it.effect("marks relay group events as system messages during history catch-up", () =>
  Effect.gen(function* () {
    const { adapter } = yield* setup(() =>
      Response.json({
        data: [
          { ...message, guid: "plain", itemType: 0, groupAction: 0, groupTitle: "" },
          { ...message, guid: "system", isSystem: true },
          { ...message, guid: "item", itemType: 1 },
          { ...message, guid: "action", groupAction: 1 },
          { ...message, guid: "title", groupTitle: "New name" },
        ].map((entry) => ({ ...entry, chatGuid: chatId, replyToGuid: "earlier-message" })),
      }),
    );
    const recovered = yield* adapter.listMessages(chatId, 1_700_000_000_000, 0);
    expect(recovered.map(({ id, system }) => [id, system])).toEqual([
      ["plain", false],
      ["system", true],
      ["item", true],
      ["action", true],
      ["title", true],
    ]);
    expect(recovered[0]).toMatchObject({ chatId, replyToId: "earlier-message" });
  }),
);
