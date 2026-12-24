import {
  CommandId,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type ThreadCiRunWatch,
  ThreadId,
} from "@xcode/contracts";
import type { ProviderCiRun } from "@xcode/source-control-core/server/PullRequestProvider";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const DEFAULT_SINCE_MINUTES = 10;
const RUN_PATH = /^\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/|$)/;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;

export class CiRunWatchTargetError extends Schema.TaggedError<CiRunWatchTargetError>()(
  "CiRunWatchTargetError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class CiRunWatchThreadNotFoundError extends Schema.TaggedError<CiRunWatchThreadNotFoundError>()(
  "CiRunWatchThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class CiRunWatchFailedError extends Schema.TaggedError<CiRunWatchFailedError>()(
  "CiRunWatchFailedError",
  { detail: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return this.detail;
  }
}

export type CiRunWatchError =
  | CiRunWatchTargetError
  | CiRunWatchThreadNotFoundError
  | CiRunWatchFailedError;

export interface CiRunWatchTarget {
  readonly url?: string | undefined;
  readonly runId?: number | undefined;
  readonly workflow?: string | undefined;
  readonly commit?: string | undefined;
  readonly since?: string | undefined;
  readonly repository?: string | undefined;
}

export type CiRunWatchResult =
  | { readonly finished: ProviderCiRun }
  | { readonly watching: ThreadCiRunWatch };

export class CiRunWatchService extends Context.Service<
  CiRunWatchService,
  {
    /** Watches a run, or returns its result when it already finished. */
    readonly watch: (input: {
      readonly threadId: ThreadId;
      readonly target: CiRunWatchTarget;
    }) => Effect.Effect<CiRunWatchResult, CiRunWatchError>;
    /** Stops one watch, or every one on the thread. */
    readonly unwatch: (input: {
      readonly threadId: ThreadId;
      readonly watchId?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<ThreadCiRunWatch>, CiRunWatchError>;
  }
>()("xcode/ciRuns/CiRunWatchService") {}

const invalid = (detail: string) => Effect.fail(new CiRunWatchTargetError({ detail }));

const resolveRepository = Effect.fn("CiRunWatchService.resolveRepository")(function* (
  target: CiRunWatchTarget,
  project: OrchestrationProjectShell | undefined,
) {
  if (target.url !== undefined) {
    const url = URL.parse(target.url);
    const match = url?.protocol === "https:" ? RUN_PATH.exec(url.pathname) : null;
    if (!url || !match?.[1] || !match[2]) {
      return yield* invalid(
        "Pass a run URL such as https://github.com/owner/repo/actions/runs/123, or workflow and commit.",
      );
    }
    return {
      host: url.host.toLowerCase(),
      repository: match[1].toLowerCase(),
      runId: Number(match[2]),
    };
  }
  const identity = project?.repositoryIdentity;
  const host = identity?.provider
    ? sourceControlDefinitions.changeRequestHost(identity, identity.provider)
    : null;
  const repository =
    target.repository ??
    (identity ? sourceControlDefinitions.repositorySelector(identity) : undefined);
  if (!host || !repository) {
    return yield* invalid("This thread's project has no recognised remote. Pass the run's url.");
  }
  return { host: host.toLowerCase(), repository: repository.toLowerCase(), runId: target.runId };
});

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;

  const requireThread = Effect.fn("CiRunWatchService.requireThread")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<OrchestrationV2ThreadShell, CiRunWatchError> {
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(
        Effect.mapError(
          (cause) => new CiRunWatchFailedError({ detail: "Could not read the thread.", cause }),
        ),
      );
    if (thread === null || thread.deletedAt !== null) {
      return yield* new CiRunWatchThreadNotFoundError({ threadId });
    }
    return thread;
  });

  const dispatchFailure =
    (detail: string) =>
    <E>(cause: Cause.Cause<E>): Effect.Effect<never, CiRunWatchFailedError> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.fail(new CiRunWatchFailedError({ detail, cause }));

  const watch: CiRunWatchService["Service"]["watch"] = Effect.fn("CiRunWatchService.watch")(
    function* ({ threadId, target }) {
      const thread = yield* requireThread(threadId);
      if (thread.lineage.relationshipToParent === "subagent") {
        return yield* invalid(
          "This thread is a subagent, so it cannot watch CI runs. Finish your task and report the run to its parent thread instead.",
        );
      }
      const project = yield* pullRequests
        .addressedProject(thread.projectId)
        .pipe(
          Effect.mapError(
            (cause) => new CiRunWatchFailedError({ detail: "Could not read the project.", cause }),
          ),
        );
      const { host, repository, runId } = yield* resolveRepository(target, project);
      const { workflow } = target;
      const headSha = target.commit?.toLowerCase();
      if (runId === undefined && (workflow === undefined || headSha === undefined)) {
        return yield* invalid("Pass the run's url or runId, or both workflow and commit.");
      }
      if (runId === undefined && !COMMIT_SHA.test(headSha ?? "")) {
        return yield* invalid("Pass the full 40-character commit SHA, as git rev-parse prints it.");
      }
      const now = yield* DateTime.now;
      const since =
        target.since ??
        DateTime.formatIso(DateTime.subtract(now, { minutes: DEFAULT_SINCE_MINUTES }));
      const run = yield* pullRequests
        .ciRun({
          projectId: thread.projectId,
          host,
          repository,
          run:
            runId === undefined
              ? { workflow: workflow ?? "", headSha: headSha ?? "", since }
              : { runId },
        })
        .pipe(
          Effect.mapError((cause) => new CiRunWatchFailedError({ detail: cause.message, cause })),
        );
      if (run?.finished) return { finished: run };
      const same = (watched: ThreadCiRunWatch) =>
        watched.host === host &&
        watched.repository === repository &&
        (watched.runId === undefined
          ? watched.workflow === workflow && watched.headSha === headSha
          : watched.runId === run?.id);
      const existing = thread.ciRuns?.find(same);
      if (existing !== undefined) return { watching: existing };
      const id = yield* random.uuidV4().pipe(Effect.orDie);
      const started: ThreadCiRunWatch = {
        id,
        host,
        repository,
        ...(run === null ? { workflow, headSha } : { runId: run.id, name: run.name, url: run.url }),
        startedAt: DateTime.formatIso(now),
        since,
      };
      yield* engine
        .dispatch({
          type: "thread.ci-run-watch.start",
          commandId: CommandId.make(`server:ci-run-watch:${thread.id}:${id}`),
          threadId: thread.id,
          watch: started,
        })
        .pipe(
          Effect.catchCause(
            dispatchFailure(
              "Could not watch the run. The thread may be stopped, settled or archived.",
            ),
          ),
        );
      return { watching: started };
    },
  );

  const unwatch: CiRunWatchService["Service"]["unwatch"] = Effect.fn("CiRunWatchService.unwatch")(
    function* ({ threadId, watchId }) {
      const thread = yield* requireThread(threadId);
      const stopping = (thread.ciRuns ?? []).filter(
        (watched) => watchId === undefined || watched.id === watchId,
      );
      for (const watched of stopping) {
        yield* engine
          .dispatch({
            type: "thread.ci-run.unwatch",
            commandId: CommandId.make(
              `server:ci-run-unwatch:${thread.id}:${yield* random.uuidV4().pipe(Effect.orDie)}`,
            ),
            threadId: thread.id,
            watchId: watched.id,
          })
          .pipe(Effect.catchCause(dispatchFailure("Could not stop watching the run.")));
      }
      return stopping;
    },
  );

  return CiRunWatchService.of({ watch, unwatch });
});

export const layer = Layer.effect(CiRunWatchService, make);
