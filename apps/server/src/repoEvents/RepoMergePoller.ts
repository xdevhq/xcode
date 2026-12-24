import { ProjectId } from "@xcode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";

import * as Channels from "../channels/ChannelService.ts";
import * as PullRequests from "../pullRequest/PullRequestService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import { type PersistenceSqlError, toPersistenceSqlError } from "../persistence/Errors.ts";

const pollInterval = 2 * 60_000;
// Rows can move to an earlier page while GitHub is returning the current page.
const overlap = 5 * 60_000;
const retryInterval = 60_000;
const projectsJson = Schema.fromJsonString(Schema.Array(ProjectId));
const encodeProjects = Schema.encodeEffect(projectsJson);
const decodeProjects = Schema.decodeUnknownEffect(projectsJson);

export interface RepoMergeEvent {
  readonly id: string;
  readonly projectIds: ReadonlyArray<ProjectId>;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly mergedAt: string;
}

export class RepoMergePollError extends Schema.TaggedError<RepoMergePollError>()(
  "RepoMergePollError",
  {
    operation: Schema.Literals(["tasks-list", "tasks-record"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not match repository merge triggers (${this.operation}).`;
  }
}

export const RepoMergeTriggers = Context.Reference<{
  readonly listProjectIds: Effect.Effect<ReadonlyArray<ProjectId>, RepoMergePollError>;
  readonly record: (event: RepoMergeEvent) => Effect.Effect<void, RepoMergePollError>;
}>("xcode/repoEvents/RepoMergeTriggers", {
  defaultValue: () => ({
    listProjectIds: Effect.succeed([]),
    record: () => Effect.void,
  }),
});

export class RepoMergePoller extends Context.Service<
  RepoMergePoller,
  { readonly start: Effect.Effect<void, never, Scope.Scope> }
>()("xcode/repoEvents/RepoMergePoller") {}

interface RepoMergeCursor {
  readonly activatedAt: number;
  readonly polledAt: number;
}

interface PendingAlert {
  readonly eventId: string;
  readonly channel: string;
  readonly chatId: string;
  readonly projectsJson: string;
  readonly text: string;
}

type RepoMergeChannels = Pick<
  Channels.ChannelService["Service"],
  "listRepoMergeRecipients" | "sendRepoMergeAlert"
>;
type RepoMergeSources = Pick<PullRequests.PullRequestService["Service"], "listMergePollTargets">;
type Targets = ReadonlyArray<PullRequests.PullRequestMergePollTarget>;
type Recipients = Effect.Success<ReturnType<RepoMergeChannels["listRepoMergeRecipients"]>>;

function matchesProject(filter: readonly ProjectId[] | undefined, ids: readonly ProjectId[]) {
  return filter === undefined || filter.length === 0 || filter.some((id) => ids.includes(id));
}

export const make = Effect.fn("RepoMergePoller.make")(function* (
  source: RepoMergeSources,
  channels: RepoMergeChannels,
) {
  const sql = yield* SqlClient.SqlClient;
  const triggers = yield* RepoMergeTriggers;
  const alertDue = DueHint.make();
  let nextPoll = Number.NEGATIVE_INFINITY;

  const pollRepository = Effect.fn("RepoMergePoller.pollRepository")(function* (
    target: Targets[number],
    recipients: Recipients,
    now: number,
  ) {
    const [cursor] = yield* sql<RepoMergeCursor>`
      SELECT activated_at AS "activatedAt", polled_at AS "polledAt"
      FROM xcode_workflow_v2_repo_merge_cursors WHERE repo_key = ${target.key}
    `.pipe(Effect.mapError(toPersistenceSqlError("readRepoMergeCursor")));
    const lowerBound =
      cursor === undefined ? null : Math.max(cursor.activatedAt, cursor.polledAt - overlap);
    const result = yield* target.read(lowerBound);
    const enqueued = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
        INSERT INTO xcode_workflow_v2_repo_merge_cursors (repo_key, activated_at, polled_at)
        VALUES (${target.key}, ${result.observedAt}, ${result.observedAt})
        ON CONFLICT (repo_key) DO UPDATE SET polled_at = MAX(polled_at, excluded.polled_at)
      `.pipe(Effect.mapError(toPersistenceSqlError("writeRepoMergeCursor")));
          if (cursor === undefined) return false;
          let queued = false;
          for (const merge of result.merges.toSorted(
            (left, right) =>
              Date.parse(left.mergedAt) - Date.parse(right.mergedAt) || left.number - right.number,
          )) {
            const mergedAt = Date.parse(merge.mergedAt);
            if (lowerBound === null || !Number.isFinite(mergedAt) || mergedAt < lowerBound)
              continue;
            const event: RepoMergeEvent = {
              ...merge,
              id: `repo-merge:${target.host}:${merge.id}`,
              host: target.host,
              repository: target.repository,
              projectIds: target.projectIds,
            };
            const claimed = yield* sql`
          INSERT INTO xcode_workflow_v2_repo_merge_events (event_id) VALUES (${event.id})
          ON CONFLICT DO NOTHING RETURNING event_id
        `.pipe(Effect.mapError(toPersistenceSqlError("claimRepoMergeEvent")));
            if (claimed.length === 0) continue;
            yield* triggers.record(event);
            if (recipients.length === 0) continue;
            const projectIds = yield* encodeProjects(event.projectIds).pipe(
              Effect.mapError(toPersistenceSqlError("encodeRepoMergeAlertProjects")),
            );
            const text = `Merged ${event.repository}#${event.number}: ${event.title}\n${event.url}`;
            for (const recipient of recipients) {
              yield* sql`
            INSERT INTO xcode_workflow_v2_repo_merge_alerts
              (event_id, channel, chat_id, projects_json, text, due_at)
            VALUES (${event.id}, ${recipient.channel}, ${recipient.chatId},
              ${projectIds}, ${text}, ${now})
          `.pipe(Effect.mapError(toPersistenceSqlError("enqueueRepoMergeAlert")));
            }
            queued = true;
          }
          return queued;
        }),
      )
      .pipe(
        Effect.mapError((cause): RepoMergePollError | PersistenceSqlError =>
          cause._tag === "SqlError"
            ? toPersistenceSqlError("pollRepoMergeTransaction")(cause)
            : cause,
        ),
      );
    if (enqueued) yield* alertDue.invalidate;
  });

  const poll = Effect.fn("RepoMergePoller.poll")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (nextPoll > now && nextPoll <= now + pollInterval) return;
    nextPoll = now + pollInterval;
    const recipients = yield* channels.listRepoMergeRecipients();
    const taskProjects = yield* triggers.listProjectIds;
    const allProjects = recipients.some(
      ({ projectIds }) => projectIds === undefined || projectIds.length === 0,
    );
    const projects = allProjects
      ? undefined
      : [
          ...new Set([
            ...taskProjects,
            ...recipients.flatMap(({ projectIds }) => projectIds ?? []),
          ]),
        ];
    if (projects?.length === 0) return;
    const targets = yield* source.listMergePollTargets(projects);
    yield* Effect.forEach(
      targets,
      (target) =>
        pollRepository(
          target,
          recipients.filter(({ projectIds }) => matchesProject(projectIds, target.projectIds)),
          now,
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Repository merge poll did not advance", { cause }),
          ),
        ),
      { discard: true },
    );
  });

  const dispatch = Effect.fn("RepoMergePoller.dispatch")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (yield* alertDue.isIdle(now)) return;
    const version = yield* alertDue.version;
    const rows = yield* sql<PendingAlert>`
      SELECT event_id AS "eventId", channel, chat_id AS "chatId", projects_json AS "projectsJson", text
      FROM xcode_workflow_v2_repo_merge_alerts WHERE due_at <= ${now}
      ORDER BY due_at, event_id LIMIT 32
    `.pipe(Effect.mapError(toPersistenceSqlError("readPendingRepoMergeAlerts")));
    if (rows.length === 0) {
      const [next] = yield* sql<{
        dueAt: number | null;
      }>`SELECT MIN(due_at) AS "dueAt" FROM xcode_workflow_v2_repo_merge_alerts`.pipe(
        Effect.mapError(toPersistenceSqlError("readNextRepoMergeAlert")),
      );
      yield* alertDue.record(version, next?.dueAt ?? Infinity, now);
      return;
    }
    yield* Effect.forEach(
      rows,
      (row) => {
        const { eventId, channel, chatId, text } = row;
        return decodeProjects(row.projectsJson).pipe(
          Effect.flatMap((projectIds) =>
            channels.sendRepoMergeAlert({ channel, chatId, projectIds, text, dedupeKey: eventId }),
          ),
          Effect.matchEffect({
            onSuccess: () => sql`
            DELETE FROM xcode_workflow_v2_repo_merge_alerts
            WHERE event_id = ${eventId} AND channel = ${channel} AND chat_id = ${chatId}
          `,
            onFailure: () => sql`
            UPDATE xcode_workflow_v2_repo_merge_alerts SET due_at = ${now + retryInterval}
            WHERE event_id = ${eventId} AND channel = ${channel} AND chat_id = ${chatId}
          `,
          }),
          Effect.mapError(toPersistenceSqlError("resolvePendingRepoMergeAlert")),
        );
      },
      { discard: true, concurrency: 4 },
    );
  });

  return { poll, dispatch };
});

export const layer = Layer.effect(
  RepoMergePoller,
  Effect.gen(function* () {
    const source = yield* PullRequests.PullRequestService;
    const channels = yield* Channels.ChannelService;
    const scheduler = yield* Scheduler.Scheduler;
    const operations = yield* make(source, channels);
    return RepoMergePoller.of({
      start: Effect.gen(function* () {
        yield* scheduler.register("repository-merges", operations.poll());
        yield* scheduler.register("repository-merge-alerts", operations.dispatch());
      }),
    });
  }),
);
