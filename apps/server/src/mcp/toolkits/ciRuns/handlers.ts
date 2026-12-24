import type { ThreadId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as CiRunWatchService from "../../../ciRuns/CiRunWatchService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { threadNotFound } from "../../threadAccess.ts";
import { CiRunThreadRequiredError, CiRunsToolkit } from "./tools.ts";

const isThreadNotFound = Schema.is(CiRunWatchService.CiRunWatchThreadNotFoundError);

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const watches = yield* CiRunWatchService.CiRunWatchService;

  const onThread = Effect.fnUntraced(function* <A, E>(
    requested: ThreadId | undefined,
    use: (
      threadId: ThreadId,
    ) => Effect.Effect<A, E | CiRunWatchService.CiRunWatchThreadNotFoundError>,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new CiRunThreadRequiredError();
    return yield* use(threadId).pipe(
      Effect.catchIf(isThreadNotFound, (error) =>
        threadNotFound(engine, scope, threadId, error.message),
      ),
    );
  });

  return {
    watch_ci_run: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      ({ threadId, ...target }) =>
        onThread(threadId, (threadId) => watches.watch({ threadId, target })).pipe(
          Effect.map((result) => {
            if ("finished" in result) {
              const { id, name, url, conclusion } = result.finished;
              return {
                status: "finished" as const,
                runId: id,
                name,
                url,
                conclusion,
                next: "The run already finished, so nothing is watched. Act on its conclusion now.",
              };
            }
            const { id, runId, name, workflow, url } = result.watching;
            return {
              status: "watching" as const,
              watchId: id,
              runId: runId ?? null,
              name: name ?? workflow ?? null,
              url: url ?? null,
              conclusion: null,
              next:
                runId === undefined
                  ? "No matching run exists yet. X Code looks for it for 10 minutes. End your turn; X Code wakes you when it finishes or does not appear."
                  : "End your turn. X Code wakes you when the run finishes.",
            };
          }),
        ),
    ),
    unwatch_ci_run: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      ({ threadId, watchId }) =>
        onThread(threadId, (threadId) => watches.unwatch({ threadId, watchId })).pipe(
          Effect.map((stopped) => ({ stopped: stopped.map((watch) => watch.id) })),
        ),
    ),
  } satisfies McpToolAccess.Handlers<typeof CiRunsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(CiRunsToolkit, make);
