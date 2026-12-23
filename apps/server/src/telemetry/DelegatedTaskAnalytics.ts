/**
 * Record one `mcp.delegated_task.finished` event per app-owned task reaching final status.
 *
 * @module DelegatedTaskAnalytics
 */
import type { OrchestrationV2DomainEvent } from "@xcode/contracts";
import { scrubModelId } from "@xcode/shared/telemetryScrub";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as HarnessRegistry from "../harness/HarnessRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { crossHarness, harnessDimensions } from "./HarnessDimensions.ts";

type SubagentEvent = Extract<OrchestrationV2DomainEvent, { readonly type: "subagent.updated" }>;

const FINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const analytics = yield* AnalyticsService.AnalyticsService;
  const registry = yield* HarnessRegistry.HarnessRegistry;
  // A task can be re-reported with the same final status; count it once per process.
  const reported = new Set<string>();

  // Runs for every subagent update; most return early, so avoid a span per event.
  const onSubagent = Effect.fnUntraced(
    function* (event: SubagentEvent) {
      const task = event.payload;
      if (task.origin !== "app_owned" || !FINAL_STATUSES.has(task.status)) return;
      if (reported.has(task.id)) return;
      const parent = yield* orchestrator.getThreadShell(task.threadId);
      const harnesses = yield* registry.getHarnesses;
      const parentDimensions =
        parent === null
          ? { harness: "unknown" }
          : harnessDimensions(harnesses, parent.modelSelection);
      const child = harnessDimensions(harnesses, {
        instanceId: task.harnessInstanceId,
        model: task.model ?? "",
      });
      const cross = crossHarness(parentDimensions.harness, child.harness);
      const durationSeconds =
        task.startedAt !== null && task.completedAt !== null
          ? Math.max(
              0,
              Math.round(
                (DateTime.toEpochMillis(task.completedAt) -
                  DateTime.toEpochMillis(task.startedAt)) /
                  1000,
              ),
            )
          : undefined;
      yield* analytics.record("mcp.delegated_task.finished", {
        status: task.status,
        callerHarness: parentDimensions.harness,
        ...(parentDimensions.model === undefined ? {} : { callerModel: parentDimensions.model }),
        // Raw model names are Full only: `eventProjection.ts` drops them at Minimal.
        callerRawModel: parent === null ? undefined : scrubModelId(parent.modelSelection.model),
        targetRawModel: task.model == null ? undefined : scrubModelId(task.model),
        targetHarness: child.harness,
        ...(child.model === undefined ? {} : { targetModel: child.model }),
        ...(cross === undefined ? {} : { crossHarness: cross }),
        ...(task.completionWake === undefined ? {} : { completionWake: task.completionWake }),
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
      });
      // Only after recording: a failed lookup leaves the next final update to report it.
      reported.add(task.id);
    },
    (effect) => effect.pipe(Effect.ignoreCause),
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
      event.type === "subagent.updated" ? onSubagent(event) : Effect.void,
    ),
  );
});

export const layer = Layer.effectDiscard(make);
