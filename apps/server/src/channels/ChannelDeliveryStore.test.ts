import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ChannelDeliveryStore from "./ChannelDeliveryStore.ts";

const storeLayer = ChannelDeliveryStore.layer.pipe(Layer.provide(Sqlite.layerMemory));
const alert = {
  id: "alert",
  channel: "imessage",
  chat: "chat",
  temporaryId: "first-attempt",
  dedupeKey: "occurrence",
  replyReference: null,
  text: "Build finished",
  sentAt: 10,
  expiresAt: 100,
};

it.effect("recovers an interrupted send and gives one caller the keyed retry", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "channel-deliveries-" });
    const fileStore = ChannelDeliveryStore.layer.pipe(
      Layer.provide(Sqlite.layerFromPath(path.join(directory, "state.sqlite"))),
    );
    const delivery = yield* Effect.gen(function* () {
      const store = yield* ChannelDeliveryStore.ChannelDeliveryStore;
      const claims = yield* Effect.all(
        [store.claim(alert), store.claim({ ...alert, id: "duplicate", temporaryId: "duplicate" })],
        { concurrency: "unbounded" },
      );
      assert.equal(claims.filter((result) => result.created).length, 1);
      const delivery = claims[0].delivery;
      assert.deepStrictEqual(claims[1].delivery, delivery);
      assert.deepStrictEqual(yield* store.listUncertain(), []);
      return delivery;
    }).pipe(Effect.provide(fileStore));

    yield* Effect.gen(function* () {
      const store = yield* ChannelDeliveryStore.ChannelDeliveryStore;
      yield* store.markInterrupted();
      assert.deepStrictEqual(yield* store.listUncertain(), [{ ...delivery, status: "uncertain" }]);

      const attempt = { id: delivery.id, temporaryId: delivery.temporaryId };
      assert.isTrue(
        yield* store.finish({ ...attempt, status: "not_sent", messageId: "failed-message" }),
      );
      assert.equal((yield* store.listUncertain())[0]?.status, "not_sent");
      const retries = yield* Effect.all(
        [
          store.claimRetry({ ...attempt, newTemporaryId: "retry-a", sentAt: 20 }),
          store.claimRetry({ ...attempt, newTemporaryId: "retry-b", sentAt: 20 }),
        ],
        { concurrency: "unbounded" },
      );
      const retry = retries.find((candidate) => candidate !== null);
      assert.equal(retries.filter((candidate) => candidate !== null).length, 1);
      assert.isDefined(retry);
      if (!retry) return;
      assert.equal(retry.attempt, 2);
      assert.equal(retry.previousMessageId, "failed-message");
      assert.isFalse(yield* store.finish({ ...attempt, status: "sent" }));
      assert.isFalse(
        yield* store.finish({
          id: retry.id,
          temporaryId: retry.temporaryId,
          status: "sent",
          messageId: "failed-message",
        }),
      );

      const currentAttempt = { id: retry.id, temporaryId: retry.temporaryId };
      assert.isTrue(yield* store.finish({ ...currentAttempt, status: "not_sent" }));
      assert.isNull(
        yield* store.claimRetry({ ...currentAttempt, newTemporaryId: "third", sentAt: 30 }),
      );
      assert.isTrue(yield* store.finish({ ...currentAttempt, status: "failed" }));
      assert.deepStrictEqual(yield* store.listClaimedMessageIds(alert), ["failed-message"]);
      assert.isNull((yield* store.claim(alert)).delivery.text);
    }).pipe(Effect.provide(fileStore));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("shares message claims across deliveries and does not retry agent sends", () =>
  Effect.gen(function* () {
    const store = yield* ChannelDeliveryStore.ChannelDeliveryStore;
    assert.isTrue(
      yield* store.claim({ ...alert, dedupeKey: null }).pipe(Effect.map((r) => r.created)),
    );
    assert.isTrue(
      (yield* store.claim({ ...alert, dedupeKey: null, id: "agent", temporaryId: "agent" }))
        .created,
    );

    yield* store.markInterrupted();
    const first = { id: alert.id, temporaryId: alert.temporaryId };
    const second = { id: "agent", temporaryId: "agent" };
    const results = yield* Effect.all(
      [
        store.finish({ ...first, status: "sent", messageId: "message" }),
        store.finish({ ...second, status: "not_sent", messageId: "message" }),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(results.filter(Boolean).length, 1);
    const unclaimedAttempt = results[0] ? second : first;
    assert.isTrue(yield* store.finish({ ...unclaimedAttempt, status: "not_sent" }));
    assert.isNull(
      yield* store.claimRetry({ ...unclaimedAttempt, newTemporaryId: "agent-retry", sentAt: 20 }),
    );
  }).pipe(Effect.provide(storeLayer)),
);

it.effect(
  "routes replies only to sent and unexpired deliveries in the exact channel and chat",
  () =>
    Effect.gen(function* () {
      const store = yield* ChannelDeliveryStore.ChannelDeliveryStore;
      const watch = { ...alert, replyReference: "thread-one" };
      const lookup = { channel: watch.channel, chat: watch.chat, messageId: "message", now: 99 };
      const otherChat = { ...lookup, chat: "other-chat" };
      const otherChannel = { ...lookup, channel: "other-account" };
      yield* store.claim(watch);
      assert.isTrue(yield* store.hasPendingSend(lookup));
      assert.isFalse(yield* store.hasPendingSend(otherChat));
      assert.isFalse(yield* store.hasPendingSend(otherChannel));
      assert.isFalse(yield* store.hasPendingSend({ ...lookup, now: watch.expiresAt }));
      assert.isNull(yield* store.findReplyable(lookup));

      const attempt = { id: watch.id, temporaryId: watch.temporaryId, messageId: lookup.messageId };
      assert.isTrue(yield* store.finish({ ...attempt, status: "uncertain" }));
      assert.isFalse(yield* store.hasPendingSend(lookup));
      assert.isNull(yield* store.findReplyable(lookup));
      assert.deepEqual(yield* store.listReplyable(lookup), []);

      assert.isTrue(yield* store.finish({ ...attempt, status: "sent" }));
      const target = {
        id: watch.id,
        chat: watch.chat,
        messageId: lookup.messageId,
        replyReference: watch.replyReference,
        sentAt: watch.sentAt,
        expiresAt: watch.expiresAt,
      };
      assert.deepEqual(yield* store.findReplyable(lookup), target);
      assert.isNull(yield* store.findReplyable(otherChat));
      assert.isNull(yield* store.findReplyable(otherChannel));
      assert.isNull(yield* store.findReplyable({ ...lookup, now: watch.expiresAt }));
      assert.deepEqual(yield* store.listReplyable(lookup), [target]);
      assert.deepEqual(yield* store.listReplyable({ ...lookup, now: watch.expiresAt }), []);

      const receipt = { channel: watch.channel, incomingMessageId: "reply", deliveryId: watch.id };
      assert.isNull(yield* store.readReplyOutcome(receipt));
      assert.equal(
        yield* store.recordReplyOutcome({ ...receipt, outcome: "answered" }),
        "answered",
      );
      assert.equal(yield* store.recordReplyOutcome({ ...receipt, outcome: "closed" }), "answered");
      assert.equal(yield* store.readReplyOutcome(receipt), "answered");
      assert.isNull(yield* store.readReplyOutcome({ ...receipt, channel: otherChannel.channel }));
    }).pipe(Effect.provide(storeLayer)),
);
