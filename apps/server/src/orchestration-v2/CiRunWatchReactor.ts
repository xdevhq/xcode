import { CommandId, MessageId, type ThreadCiRunWatch } from "@xcode/contracts";
import { PullRequestProviderError } from "@xcode/source-control-core/server/PullRequestProvider";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import {
  ciRunEndedWake,
  ciRunFinishedWake,
  type CiRunWatchEnd,
  type CiRunWatchWake,
} from "./ciRunWatch.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const SWEEP_INTERVAL = "2 minutes";
const READ_FAILURE_LIMIT = 8;
const CONCURRENT_READS = 4;
const LOOKUP_LIMIT_MS = 10 * 60_000;
const WATCH_LIMIT_MS = 24 * 60 * 60_000;

const isProviderError = Schema.is(PullRequestProviderError);

const isRateLimited = (cause: Cause.Cause<PullRequestService.PullRequestError>) =>
  Option.exists(
    Cause.findErrorOption(cause),
    (error) =>
      error._tag === "PullRequestOperationError" &&
      isProviderError(error.cause) &&
      error.cause.reason === "rate-limited",
  );

export class CiRunWatchReactor extends Context.Service<
  CiRunWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
  }
>()("xcode/orchestration-v2/CiRunWatchReactor") {}

export class CiRunWatchSource extends Context.Service<
  CiRunWatchSource,
  Pick<PullRequestService.PullRequestService["Service"], "ciRun">
>()("xcode/orchestration-v2/CiRunWatchReactor/CiRunWatchSource") {}

/** @public */
export const makeWithSource = Effect.fn("CiRunWatchReactor.makeWithSource")(function* (
  source: CiRunWatchSource["Service"],
) {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  // Consecutive failures stay in memory: saving each one would broadcast the whole thread.
  const failures = new Map<string, number>();

  const record = Effect.fn("CiRunWatchReactor.record")(function* (
    thread: ProjectionStore.ProjectionThreadCiRuns,
    watchId: string,
    watch: ThreadCiRunWatch | null,
    wake?: CiRunWatchWake,
  ) {
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.ci-run-watch.sync",
      commandId: CommandId.make(`server:ci-run-watch:${thread.id}:${uuid}`),
      threadId: thread.id,
      watchId,
      watch,
      ...(wake === undefined
        ? {}
        : { wake: { ...wake, messageId: MessageId.make(`message:ci-run-watch:${uuid}`) } }),
    });
  });

  const check = Effect.fn("CiRunWatchReactor.check")(function* (
    thread: ProjectionStore.ProjectionThreadCiRuns,
    watch: ThreadCiRunWatch,
  ) {
    // The thread's new environment does not carry the watch over.
    if (thread.handoff?.state === "departed") return yield* record(thread, watch.id, null);
    const end = (reason: CiRunWatchEnd) =>
      record(thread, watch.id, null, ciRunEndedWake(watch, reason));
    const run =
      watch.runId !== undefined
        ? { runId: watch.runId }
        : watch.workflow !== undefined && watch.headSha !== undefined
          ? { workflow: watch.workflow, headSha: watch.headSha, since: watch.since }
          : null;
    if (run === null) return yield* record(thread, watch.id, null);
    const read = yield* Effect.exit(
      source.ciRun({
        projectId: thread.projectId,
        host: watch.host,
        repository: watch.repository,
        run,
      }),
    );
    const age = (yield* Clock.currentTimeMillis) - Date.parse(watch.startedAt);
    if (read._tag === "Failure") {
      if (Cause.hasInterruptsOnly(read.cause)) return yield* Effect.interrupt;
      if (!isRateLimited(read.cause)) {
        const count = (failures.get(watch.id) ?? 0) + 1;
        failures.set(watch.id, count);
        if (count >= READ_FAILURE_LIMIT) return yield* end("unreadable");
      }
      if (age >= WATCH_LIMIT_MS) yield* end("expired");
      return;
    }
    failures.delete(watch.id);
    const found = read.value;
    if (found?.finished) return yield* record(thread, watch.id, null, ciRunFinishedWake(found));
    if (age >= WATCH_LIMIT_MS) return yield* end("expired");
    if (found === null) {
      if (age >= LOOKUP_LIMIT_MS) yield* end("not-found");
      return;
    }
    if (watch.runId === undefined) {
      yield* record(thread, watch.id, {
        ...watch,
        runId: found.id,
        name: found.name,
        url: found.url,
      });
    }
  });

  const sweep = Effect.gen(function* () {
    const threads = yield* projections.getThreadsWithCiRuns;
    const watches = threads.flatMap((thread) => thread.ciRuns.map((watch) => ({ thread, watch })));
    const active = new Set(watches.map(({ watch }) => watch.id));
    for (const id of failures.keys()) if (!active.has(id)) failures.delete(id);
    yield* Effect.forEach(
      // A move under way may still fail and leave the thread here.
      watches.filter(({ thread }) => thread.handoff?.state !== "departing"),
      ({ thread, watch }) =>
        check(thread, watch).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("CI run watch check failed", {
                  threadId: thread.id,
                  watchId: watch.id,
                  cause,
                }),
          ),
        ),
      { concurrency: CONCURRENT_READS, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("CI run watch sweep failed", { cause }),
    ),
    Effect.withSpan("CiRunWatchReactor.sweep"),
  );

  return CiRunWatchReactor.of({
    sweep,
    start: Effect.fn("CiRunWatchReactor.start")(() =>
      forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)), Effect.asVoid)),
    ),
  });
});

/** @public */
export const makeFromSource = Effect.flatMap(CiRunWatchSource, makeWithSource);

export const layer = Layer.effect(
  CiRunWatchReactor,
  Effect.flatMap(PullRequestService.PullRequestService, makeWithSource),
);
