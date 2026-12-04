import {
  ModelSelection,
  OrchestrationV2ThreadProjection,
  HarnessSessionId,
  ThreadId,
} from "@xcode/contracts";
import { modelSelectionsEqual } from "@xcode/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as HarnessAdapterRegistry from "./HarnessAdapterRegistry.ts";
import {
  decideHarnessSessionTransition,
  type HarnessSessionTransition,
} from "./HarnessSessionTransitionPolicy.ts";

export interface HarnessSwitchPlanV2 {
  readonly instanceChanged: boolean;
  readonly releaseHarnessSessionIds: ReadonlyArray<HarnessSessionId>;
  readonly transition: HarnessSessionTransition;
}

export class HarnessSwitchPlanError extends Schema.TaggedError<HarnessSwitchPlanError>()(
  "HarnessSwitchPlanError",
  {
    threadId: ThreadId,
    targetHarnessInstanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface HarnessSwitchServiceV2Shape {
  readonly plan: (input: {
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "harnessSessions" | "harnessThreads"
    >;
    readonly targetModelSelection: ModelSelection;
  }) => Effect.Effect<HarnessSwitchPlanV2, HarnessSwitchPlanError>;
}

export class HarnessSwitchServiceV2 extends Context.Service<
  HarnessSwitchServiceV2,
  HarnessSwitchServiceV2Shape
>()("xcode/orchestration-v2/HarnessSwitchService/HarnessSwitchServiceV2") {}

const isLiveHarnessSession = (
  session: OrchestrationV2ThreadProjection["harnessSessions"][number],
) => session.status !== "stopped" && session.status !== "error";

export const layer: Layer.Layer<
  HarnessSwitchServiceV2,
  never,
  HarnessAdapterRegistry.HarnessAdapterRegistryV2
> = Layer.effect(
  HarnessSwitchServiceV2,
  Effect.gen(function* () {
    const adapters = yield* HarnessAdapterRegistry.HarnessAdapterRegistryV2;
    return HarnessSwitchServiceV2.of({
      plan: Effect.fn("HarnessSwitchService.plan")(
        function* ({ projection, targetModelSelection }) {
          const current = projection.thread.modelSelection;
          const instanceChanged = current.instanceId !== targetModelSelection.instanceId;
          const getMetadata = (instanceId: typeof current.instanceId) =>
            adapters.getMetadata !== undefined
              ? adapters.getMetadata(instanceId)
              : adapters.get(instanceId).pipe(
                  Effect.flatMap((adapter) =>
                    adapter.getCapabilities().pipe(
                      Effect.map((capabilities) => ({
                        driver: adapter.driver,
                        continuationKey: `${adapter.driver}:instance:${instanceId}`,
                        enabled: true,
                        capabilities,
                      })),
                    ),
                  ),
                );
          const currentInstance = yield* Effect.option(getMetadata(current.instanceId));
          const targetInstance = yield* Effect.option(getMetadata(targetModelSelection.instanceId));
          const targetAdapter = yield* Effect.option(adapters.get(targetModelSelection.instanceId));
          const currentSessions = projection.harnessSessions
            .filter((session) => session.harnessInstanceId === current.instanceId)
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
            );
          const currentSession = currentSessions.find(isLiveHarnessSession);
          const negotiatedCapabilities =
            currentSession?.capabilities ?? currentSessions[0]?.capabilities;
          const currentHarnessThread = projection.harnessThreads.find(
            (thread) =>
              thread.id === projection.thread.activeHarnessThreadId &&
              thread.harnessInstanceId === current.instanceId &&
              thread.nativeThreadRef !== null,
          );
          const selectionTransition =
            current.instanceId === targetModelSelection.instanceId &&
            !modelSelectionsEqual(current, targetModelSelection) &&
            Option.isSome(targetAdapter) &&
            Option.isSome(currentInstance) &&
            (currentSession !== undefined || currentHarnessThread !== undefined)
              ? negotiatedCapabilities === undefined
                ? // No session record left to switch in place; the next session starts with it.
                  ({ type: "apply_on_next_turn" } as const)
                : yield* targetAdapter.value.planSelectionTransition({
                    current,
                    target: targetModelSelection,
                    sessionCapabilities: negotiatedCapabilities,
                  })
              : undefined;
          // A selection change keeps the thread where it is. A shared session's cwd is the
          // workspace of whichever thread opened it, not a move of this thread.
          const workspace =
            projection.thread.worktreePath ?? currentSession?.cwd ?? "<unresolved-workspace>";
          const transition =
            Option.isNone(targetInstance) || Option.isNone(targetAdapter)
              ? ({
                  type: "reject",
                  reason: "The target provider instance is unavailable.",
                } as const)
              : decideHarnessSessionTransition({
                  current:
                    Option.isNone(currentInstance) ||
                    (currentSession === undefined && currentHarnessThread === undefined)
                      ? null
                      : {
                          driver: currentInstance.value.driver,
                          continuationIdentity: {
                            driverKind: currentInstance.value.driver,
                            continuationKey: currentInstance.value.continuationKey,
                          },
                          modelSelection: current,
                          runtimeMode: projection.thread.runtimeMode,
                          interactionMode: projection.thread.interactionMode,
                          workspace,
                        },
                  target: {
                    driver: targetInstance.value.driver,
                    continuationIdentity: {
                      driverKind: targetInstance.value.driver,
                      continuationKey: targetInstance.value.continuationKey,
                    },
                    modelSelection: targetModelSelection,
                    runtimeMode: projection.thread.runtimeMode,
                    interactionMode: projection.thread.interactionMode,
                    workspace,
                    available: targetInstance.value.enabled,
                  },
                  ...(selectionTransition === undefined ? {} : { selectionTransition }),
                });
          if (transition.type === "reject") {
            return yield* new HarnessSwitchPlanError({
              threadId: projection.thread.id,
              targetHarnessInstanceId: targetModelSelection.instanceId,
              cause: transition.reason,
            });
          }
          const releaseHarnessSessionIds = projection.harnessSessions
            .filter((session) => {
              if (!isLiveHarnessSession(session)) return false;
              if (transition.type === "restart_and_resume") {
                // Release only the replaced session; peers can serve pooled or delegated bindings.
                return session.id === currentSession?.id;
              }
              if (transition.type === "create_with_handoff") {
                return session.harnessInstanceId !== targetModelSelection.instanceId;
              }
              return false;
            })
            .map((session) => session.id);
          return {
            instanceChanged,
            releaseHarnessSessionIds,
            transition,
          };
        },
        (effect, { projection, targetModelSelection }) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new HarnessSwitchPlanError({
                  threadId: projection.thread.id,
                  targetHarnessInstanceId: targetModelSelection.instanceId,
                  cause,
                }),
            ),
          ),
      ),
    });
  }),
);
