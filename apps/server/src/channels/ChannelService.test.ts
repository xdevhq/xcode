import { ProjectId } from "@xcode/contracts";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Settings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Transport from "../notifications/GuardedNotificationHttp.ts";
import * as Deliveries from "./ChannelDeliveryStore.ts";
import * as Channels from "./ChannelService.ts";

const chat = {
  guid: "iMessage;+;chat-1",
  displayName: "Engineering",
  isGroup: true,
  participants: [{ address: "+15555550123", contactName: "Alex" }],
};

const fact = {
  eventType: "completion",
  occurrenceId: "test-1",
  environmentId: "local",
  environmentName: "Workstation",
  timestamp: "1970-01-01T00:00:00.000Z",
  title: "Build finished",
} as const;

const withRelay = (respond: (request: Request) => Response | Promise<Response>) =>
  Channels.layer.pipe(
    Layer.provideMerge(Deliveries.layer.pipe(Layer.provide(Sqlite.layerMemory))),
    Layer.provideMerge(
      Settings.ServerSettingsService.layerTest({
        notificationChannels: {
          imessage: {
            url: "https://example.test",
            account: "account",
            apiKey: "relay-key",
            agentAccess: "saved",
            enabled: true,
            recipients: [
              { chatId: chat.guid, label: "Engineering", enabled: true, events: ["completion"] },
            ],
          },
        },
      }),
    ),
    Layer.provide(
      Layer.effect(
        Transport.GuardedNotificationHttp,
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient.pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
              Promise.resolve(respond(new Request(url, init))),
            ),
          );
          return Transport.GuardedNotificationHttp.of({ use: (run) => run(client, () => true) });
        }),
      ),
    ),
  );

it.effect(
  "searches all pages for saved chat participants and enforces server-side agent access",
  () => {
    const requests: Request[] = [];
    return Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const matches = yield* channels.searchForAgent("alex");
      expect(matches).toEqual([
        {
          id: chat.guid,
          displayName: chat.displayName,
          participants: [{ address: "+15555550123", displayName: "Alex" }],
          isGroup: true,
        },
      ]);
      expect(
        (yield* channels.sendForAgent({ chatId: "other", text: "hello" }).pipe(Effect.flip))
          .message,
      ).toContain("saved recipients");
      expect(requests).toHaveLength(2);
      expect(requests.every((request) => request.method === "GET")).toBe(true);
    }).pipe(
      Effect.provide(
        withRelay((request) => {
          requests.push(request);
          const params = new URL(request.url).searchParams;
          const data =
            params.get("offset") === "0"
              ? Array.from({ length: 500 }, (_, index) => ({ ...chat, guid: `unlisted-${index}` }))
              : [{ ...chat, lastMessage: { text: "private message history" } }];
          return Response.json({ data });
        }),
      ),
    );
  },
);

it.effect("restricts saved-only search even when agents can reach any chat", () =>
  Effect.gen(function* () {
    const channels = yield* Channels.ChannelService;
    const settings = yield* Settings.ServerSettingsService;
    const channel = (yield* settings.getSettings).notificationChannels?.imessage;
    expect(channel).toBeDefined();
    if (channel === undefined) return;
    yield* settings.updateSettings({
      notificationChannels: { imessage: { ...channel, agentAccess: "any" } },
    });
    expect((yield* channels.searchForAgent("alex")).map(({ id }) => id)).toEqual([
      chat.guid,
      "unsaved-chat",
    ]);
    expect(
      (yield* channels.searchForAgent("alex", { savedOnly: true })).map(({ id }) => id),
    ).toEqual([chat.guid]);
  }).pipe(
    Effect.provide(
      withRelay(() => Response.json({ data: [chat, { ...chat, guid: "unsaved-chat" }] })),
    ),
  ),
);

it.effect("waits for a successful history read before retrying an uncertain alert", () => {
  let sends = 0;
  let readHistory = false;
  return Effect.gen(function* () {
    const channels = yield* Channels.ChannelService;
    const store = yield* Deliveries.ChannelDeliveryStore;
    yield* channels.start;
    yield* channels.notify(fact);
    yield* channels.notify(fact);
    expect(sends).toBe(1);
    yield* TestClock.adjust("18 minutes");
    expect(sends).toBe(1);
    expect((yield* store.listUncertain()).map(({ status }) => status)).toEqual(["uncertain"]);
    const delivered = yield* Deferred.make<void>();
    const { finish } = store;
    using _finish = vi
      .spyOn(store, "finish")
      .mockImplementation((input) =>
        finish(input).pipe(
          Effect.tap(() =>
            input.status === "sent" ? Deferred.succeed(delivered, undefined) : Effect.void,
          ),
        ),
      );
    readHistory = true;
    // A check still in flight at 18 minutes only schedules the next one once it ends.
    yield* TestClock.adjust("2 minutes");
    yield* TestClock.adjust("2 minutes");
    yield* Deferred.await(delivered);
    expect(sends).toBe(2);
    expect(yield* store.listUncertain()).toEqual([]);
    yield* channels.notify(fact);
    expect(sends).toBe(2);
  }).pipe(
    Effect.provide(
      withRelay((request) => {
        const path = new URL(request.url).pathname;
        if (request.method === "GET" && path.endsWith("/messages")) {
          return readHistory ? Response.json({ data: [] }) : new Response(null, { status: 503 });
        }
        if (request.method === "GET") return Response.json({ data: chat });
        sends += 1;
        return sends === 1
          ? new Response(null, { status: 502 })
          : Response.json({
              data: {
                guid: "confirmed-message",
                date: "1970-01-01T00:20:00.000Z",
                isFromMe: true,
                status: "sent",
              },
            });
      }),
    ),
  );
});

it.effect("deduplicates explicit delivery when agent access and automatic alerts are off", () => {
  let sends = 0;
  return Effect.gen(function* () {
    const channels = yield* Channels.ChannelService;
    const settings = yield* Settings.ServerSettingsService;
    const configured = (yield* settings.getSettings).notificationChannels?.imessage;
    if (configured === undefined) return yield* Effect.die("Missing test channel");
    const { webhookToken: _token, ...patch } = configured;
    yield* settings.updateSettings({
      notificationChannels: {
        imessage: {
          ...patch,
          agentAccess: "off",
          recipients: configured.recipients.map((recipient) => ({ ...recipient, enabled: false })),
        },
      },
    });
    const input = { chatId: chat.guid, text: "Finished task", dedupeKey: "task-result:1:1" };
    const first = yield* channels.sendToSavedRecipient(input);
    yield* settings.updateSettings({
      notificationChannels: {
        imessage: { ...patch, url: "https://replacement.example.test", enabled: false },
      },
    });
    const second = yield* channels.sendToSavedRecipient(input);
    expect(first.status).toBe("sent");
    expect(second.id).toBe(first.id);
    expect(sends).toBe(1);
    const wrongChat = yield* channels
      .sendToSavedRecipient({ ...input, chatId: "other" })
      .pipe(Effect.flip);
    expect(wrongChat.message).toContain("unavailable");
  }).pipe(
    Effect.provide(
      withRelay((request) => {
        if (request.method === "GET") return Response.json({ data: chat });
        sends += 1;
        return Response.json({
          data: {
            guid: "confirmed-task",
            date: "1970-01-01T00:00:00.000Z",
            isFromMe: true,
            status: "sent",
          },
        });
      }),
    ),
  );
});

it.effect(
  "applies project filters to automatic alerts and validates the repo rule again before sending",
  () => {
    const selected = ProjectId.make("included");
    const other = ProjectId.make("excluded");
    let sends = 0;
    return Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const settings = yield* Settings.ServerSettingsService;
      const configured = (yield* settings.getSettings).notificationChannels?.imessage;
      if (configured === undefined) return yield* Effect.die("Missing test channel");
      const { webhookToken: _token, ...patch } = configured;
      const recipients = configured.recipients.map((recipient) => ({
        ...recipient,
        repoMergeAlerts: true,
        projectIds: [selected],
      }));
      yield* settings.updateSettings({
        notificationChannels: { imessage: { ...patch, recipients } },
      });
      const [rule] = yield* channels.listRepoMergeRecipients();
      if (rule === undefined) return yield* Effect.die("Missing test rule");
      expect(rule.projectIds).toEqual([selected]);
      const merge = { ...rule, text: "Merged PR #3", dedupeKey: "repo-merge:3" };
      expect(yield* channels.sendRepoMergeAlert({ ...merge, projectIds: [other] })).toBeNull();
      yield* channels.notify({ ...fact, projectId: other });
      expect(sends).toBe(0);
      const delivery = yield* channels.sendRepoMergeAlert({ ...merge, projectIds: [selected] });
      expect(delivery?.status).toBe("sent");
      yield* settings.updateSettings({
        notificationChannels: {
          imessage: {
            ...patch,
            recipients: recipients.map((recipient) => ({ ...recipient, enabled: false })),
          },
        },
      });
      expect(yield* channels.listRepoMergeRecipients()).toEqual([]);
      expect(yield* channels.sendRepoMergeAlert({ ...merge, projectIds: [selected] })).toBeNull();
      expect(sends).toBe(1);
    }).pipe(
      Effect.provide(
        withRelay((request) => {
          if (request.method === "GET") return Response.json({ data: chat });
          sends += 1;
          return Response.json({
            data: {
              guid: "confirmed-merge",
              date: "1970-01-01T00:00:00.000Z",
              isFromMe: true,
              status: "sent",
            },
          });
        }),
      ),
    );
  },
);
