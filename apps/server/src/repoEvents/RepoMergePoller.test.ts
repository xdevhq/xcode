import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as Poller from "./RepoMergePoller.ts";

const project = ProjectId.make("work");
const otherProject = ProjectId.make("other");
const initial = Date.parse("2026-12-23T00:00:00Z");
const elapsed = 12 * 60_000;
const occurrence = "repo-merge:github.com:pr-node";
const prior = {
  id: "old-pr",
  number: 2,
  title: "Old merge",
  url: "https://github.com/acme/work/pull/2",
  mergedAt: "2026-12-22T23:59:59Z",
};
const merged = {
  id: "pr-node",
  number: 3,
  title: "New merge",
  url: "https://github.com/acme/work/pull/3",
  mergedAt: "2026-12-23T00:09:00Z",
};

it.effect(
  "catches up from a durable cursor and restarts after recording a merge but before sending",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "repo-merge-" });
      const database = Sqlite.layerFromPath(path.join(directory, "state.sqlite"));
      const bounds: Array<number | null> = [];
      const delivered: Array<readonly [string, string]> = [];
      let failTrigger = false;
      const make = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* Poller.make(
          {
            listMergePollTargets: Effect.fn("MergeFixtures.list")((projects) =>
              Effect.sync(() => {
                assert.sameMembers([...(projects ?? [])], [project, otherProject]);
                return [
                  {
                    key: "github.com/acme/work",
                    host: "github.com",
                    repository: "acme/work",
                    projectIds: [project],
                    read: Effect.fn("MergeFixtures.read")((since) =>
                      Effect.sync(() => {
                        bounds.push(since);
                        return since === null
                          ? { merges: [prior], observedAt: initial }
                          : { merges: [merged, prior], observedAt: initial + elapsed };
                      }),
                    ),
                  },
                ];
              }),
            ),
          },
          {
            listRepoMergeRecipients: () =>
              Effect.succeed([
                { channel: "channel", chatId: "selected", projectIds: [project] },
                { channel: "channel", chatId: "excluded", projectIds: [otherProject] },
              ]),
            sendRepoMergeAlert: Effect.fn("MergeFixtures.send")((message) =>
              Effect.sync(() => {
                delivered.push([message.chatId, message.dedupeKey]);
                assert.include(message.text, merged.url);
                return null;
              }),
            ),
          },
        ).pipe(
          Effect.provideService(Poller.RepoMergeTriggers, {
            listProjectIds: Effect.succeed([project]),
            record: Effect.fn("MergeFixtures.record")(function* (event) {
              yield* sql`INSERT INTO triggered (event_id) VALUES (${event.id})`.pipe(
                Effect.mapError(
                  (cause) => new Poller.RepoMergePollError({ operation: "tasks-record", cause }),
                ),
              );
              if (failTrigger) {
                return yield* new Poller.RepoMergePollError({
                  operation: "tasks-record",
                  cause: "fixture rollback",
                });
              }
            }),
          }),
        );
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE triggered (event_id TEXT PRIMARY KEY)`;
        const operations = yield* make;
        yield* operations.poll();
        yield* operations.dispatch();
        assert.deepEqual(delivered, []);
      }).pipe(Effect.provide(database));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        failTrigger = true;
        yield* (yield* make).poll();
        assert.deepEqual(yield* sql`SELECT event_id FROM triggered`, []);
        assert.deepEqual(yield* sql`SELECT event_id FROM xcode_workflow_v2_repo_merge_alerts`, []);

        failTrigger = false;
        yield* (yield* make).poll();
        assert.deepEqual(yield* sql`SELECT event_id FROM triggered`, [{ event_id: occurrence }]);
        assert.deepEqual(delivered, []);
      }).pipe(Effect.provide(database));

      yield* Effect.gen(function* () {
        const operations = yield* make;
        yield* operations.poll();
        yield* operations.dispatch();
        yield* operations.dispatch();
        assert.deepEqual(bounds, [null, initial, initial, initial + elapsed - 5 * 60_000]);
        assert.deepEqual(delivered, [["selected", occurrence]]);
      }).pipe(Effect.provide(database));
    }).pipe(Effect.provide(NodeServices.layer)),
);
