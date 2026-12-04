import { projectComposerContextForHarness } from "@xcode/shared/composerContextReferences";
import {
  MessageId,
  type ModelSelection,
  type NodeId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  ThreadId,
  withMessageSenderNote,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";

const yieldToRuntime = Effect.yieldNow.pipe(
  Effect.andThen(
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }),
    ),
  ),
);

export class HarnessTurnControlError extends Schema.TaggedError<HarnessTurnControlError>()(
  "HarnessTurnControlError",
  {
    threadId: ThreadId,
    operation: Schema.Literals(["interrupt", "restart", "steer"]),
    harnessTurnId: HarnessTurnId,
    turnCompleted: Schema.optional(Schema.Boolean),
    steerDeclined: Schema.optional(Schema.Boolean),
    /** The provider never confirmed the stop; Force stop is the way out. */
    unresponsive: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isHarnessTurnControlError = Schema.is(HarnessTurnControlError);

export interface HarnessTurnControlServiceV2Shape {
  readonly interrupt: (input: {
    readonly subagent?: {
      readonly id: NodeId;
      readonly nativeTaskId: string;
      readonly requestedAt?: DateTime.Utc;
    };
    readonly threadId: ThreadId;
    readonly harnessSessionId: HarnessSessionId;
    readonly harnessThreadId: HarnessThreadId;
    readonly harnessTurnId: HarnessTurnId;
  }) => Effect.Effect<
    void | HarnessAdapter.HarnessAdapterV2SubagentOutcome,
    HarnessTurnControlError
  >;
  readonly steer: (input: {
    readonly threadId: ThreadId;
    readonly harnessSessionId: HarnessSessionId;
    readonly harnessThreadId: HarnessThreadId;
    readonly harnessTurnId: HarnessTurnId;
    readonly messageId: MessageId;
    readonly modelSelection?: ModelSelection;
  }) => Effect.Effect<void, HarnessTurnControlError>;
  /** Best effort: a turn that ended or moved sessions picks the selection up when it next starts. */
  readonly applyModelSelection: (input: {
    readonly threadId: ThreadId;
    readonly harnessSessionId: HarnessSessionId;
    readonly harnessThreadId: HarnessThreadId;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | HarnessSessionManager.HarnessSessionManagerV2Error
    | HarnessAdapter.HarnessAdapterV2Error
  >;
  /** Best effort: a provider thread that is no longer live picks the title up when its next turn starts. */
  readonly applyThreadTitle: (input: {
    readonly threadId: ThreadId;
    readonly title: string;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | HarnessSessionManager.HarnessSessionManagerV2Error
    | HarnessAdapter.HarnessAdapterV2Error
  >;
  readonly interruptAndAwaitTerminal: (input: {
    readonly threadId: ThreadId;
    readonly harnessSessionId: HarnessSessionId;
    readonly replacementHarnessSessionId?: HarnessSessionId;
    readonly harnessThreadId: HarnessThreadId;
    readonly harnessTurnId: HarnessTurnId;
    readonly interruptedAttemptId: RunAttemptId;
  }) => Effect.Effect<void, HarnessTurnControlError>;
}

export class HarnessTurnControlServiceV2 extends Context.Service<
  HarnessTurnControlServiceV2,
  HarnessTurnControlServiceV2Shape
>()("xcode/orchestration-v2/HarnessTurnControlService/HarnessTurnControlServiceV2") {}

export const layer: Layer.Layer<
  HarnessTurnControlServiceV2,
  never,
  | McpAppModelContext.McpAppModelContext
  | ProjectionStore.ProjectionStoreV2
  | HarnessSessionManager.HarnessSessionManagerV2
  | RunAdmission.RunAdmission
  | EventSink.EventSinkV2
> = Layer.effect(
  HarnessTurnControlServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
    const admission = yield* RunAdmission.RunAdmission;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;

    const load = Effect.fn("HarnessTurnControlService.load")(function* (input: {
      readonly threadId: ThreadId;
      readonly harnessSessionId: HarnessSessionId;
      readonly replacementHarnessSessionId?: HarnessSessionId;
      readonly harnessThreadId: HarnessThreadId;
      readonly harnessTurnId: HarnessTurnId;
      readonly operation: "interrupt" | "restart" | "steer";
      readonly messageId?: MessageId;
    }) {
      const context = yield* projections.getHarnessControlContext(input.threadId, input);
      const { harnessThread, harnessTurn } = context;
      const targetsRecordedSession = harnessThread?.harnessSessionId === input.harnessSessionId;
      const targetsCommittedReplacement =
        input.operation === "restart" &&
        input.replacementHarnessSessionId !== undefined &&
        harnessThread?.harnessSessionId === input.replacementHarnessSessionId;
      if (
        harnessThread === undefined ||
        harnessTurn === undefined ||
        (!targetsRecordedSession && !targetsCommittedReplacement) ||
        harnessTurn.harnessThreadId !== harnessThread.id
      ) {
        return yield* new HarnessTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          harnessTurnId: input.harnessTurnId,
          cause: "The recorded provider execution target is no longer valid.",
        });
      }
      // A restart-session command commits the replacement binding before its
      // process-bound effect runs. The old live runtime must still receive
      // the interrupt, but only when the projection matches the exact
      // replacement captured by that same durable effect.
      const interruptHarnessThread = targetsRecordedSession
        ? harnessThread
        : { ...harnessThread, harnessSessionId: input.harnessSessionId };
      const continuingRun =
        input.operation === "steer" &&
        context.run?.status === "running" &&
        context.run.activeAttemptId === harnessTurn.runAttemptId;
      if (harnessTurn.status !== "running" && !continuingRun) {
        if (input.operation === "steer") {
          return yield* new HarnessTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            harnessTurnId: input.harnessTurnId,
            turnCompleted: harnessTurn.status === "completed",
            cause: "The provider turn ended before the steering message was delivered.",
          });
        }
        return {
          context,
          harnessThread: interruptHarnessThread,
          harnessTurn,
          session: Option.none(),
        };
      }
      const session = yield* sessions.get(input.harnessSessionId);
      if (Option.isNone(session)) {
        // Interrupt/restart against a already-released session must not fail
        // the durable effect (and retry 5x). The turn may still look running
        // in projection until recovery/finalization; there is no live adapter
        // to interrupt.
        if (input.operation === "interrupt" || input.operation === "restart") {
          yield* Effect.logWarning(
            "Provider interrupt/restart found no live session; treating as already stopped",
            {
              threadId: input.threadId,
              operation: input.operation,
              harnessSessionId: input.harnessSessionId,
              harnessTurnId: input.harnessTurnId,
              harnessTurnStatus: harnessTurn.status,
            },
          );
          return {
            context,
            harnessThread: interruptHarnessThread,
            harnessTurn,
            session: Option.none(),
          };
        }
        return yield* new HarnessTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          harnessTurnId: input.harnessTurnId,
          cause: `Provider session ${input.harnessSessionId} is not active.`,
        });
      }
      return { context, harnessThread: interruptHarnessThread, harnessTurn, session };
    });

    const awaitSettled = Effect.fn("HarnessTurnControlService.awaitSettled")(function* (
      threadId: ThreadId,
      target: ProjectionStore.ProjectionHarnessControlTarget,
    ) {
      const isSettled = projections
        .getHarnessControlContext(threadId, target)
        .pipe(
          Effect.map(
            ({ harnessTurn, attempt }) =>
              harnessTurn?.status !== "running" && attempt?.status !== "running",
          ),
        );
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      if (yield* isSettled) return;
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "harness-turn.updated" || event.type === "run-attempt.updated",
        ),
        Stream.mapEffect(() => isSettled),
        Stream.takeUntil((settled) => settled),
        Stream.runDrain,
      );
    });

    return HarnessTurnControlServiceV2.of({
      applyModelSelection: Effect.fn("HarnessTurnControlService.applyModelSelection")(
        function* (input) {
          const { harnessThread, harnessTurn } = yield* projections.getRunningTurnContext(
            input.threadId,
          );
          if (
            harnessThread?.id !== input.harnessThreadId ||
            harnessThread.harnessSessionId !== input.harnessSessionId ||
            harnessTurn === undefined
          ) {
            return;
          }
          const session = yield* sessions.get(input.harnessSessionId);
          if (Option.isNone(session) || session.value.applyModelSelection === undefined) return;
          yield* session.value.applyModelSelection({
            harnessThread,
            modelSelection: input.modelSelection,
          });
        },
      ),
      applyThreadTitle: Effect.fn("HarnessTurnControlService.applyThreadTitle")(function* (input) {
        const { thread, harnessThreads } = yield* projections.getThreadRecords(input.threadId, [
          "harnessThreads",
        ]);
        const harnessThread = harnessThreads.find(
          (candidate) => candidate.id === thread.activeHarnessThreadId,
        );
        if (!harnessThread?.harnessSessionId) return;
        const session = yield* sessions.get(harnessThread.harnessSessionId);
        if (Option.isNone(session) || session.value.applyThreadTitle === undefined) return;
        yield* session.value.applyThreadTitle({ harnessThread, title: input.title });
      }),
      interrupt: Effect.fn("HarnessTurnControlService.interrupt")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "interrupt" });
          const session = Option.isSome(loaded.session)
            ? loaded.session
            : yield* sessions.get(input.harnessSessionId);
          if (Option.isNone(session)) {
            if (input.subagent !== undefined) {
              return yield* new HarnessTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                harnessTurnId: input.harnessTurnId,
                cause: "No live provider session can confirm this subagent's outcome.",
              });
            }
            return;
          }
          if (input.subagent !== undefined) {
            if (session.value.stopSubagent === undefined) {
              return yield* new HarnessTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                harnessTurnId: input.harnessTurnId,
                cause: "The provider does not support stopping a native subagent.",
              });
            }
            return yield* session.value.stopSubagent({
              harnessThread: loaded.harnessThread,
              nativeTaskId: input.subagent.nativeTaskId,
              ...(input.subagent.requestedAt === undefined
                ? {}
                : { requestedAt: input.subagent.requestedAt }),
            });
          }
          // Settled turns still reach adapters, which alone know whether background work remains.
          yield* session.value
            .interruptTurn({
              harnessThread: loaded.harnessThread,
              harnessTurnId: loaded.harnessTurn.id,
              requestRuntimeRestart: true,
            })
            .pipe(
              Effect.catchTags({
                HarnessAdapterInterruptTimeoutError: (cause) =>
                  Effect.fail(
                    new HarnessTurnControlError({
                      threadId: input.threadId,
                      operation: "interrupt",
                      harnessTurnId: input.harnessTurnId,
                      unresponsive: true,
                      cause,
                    }),
                  ),
              }),
            );
          if (loaded.harnessTurn.status === "running") {
            // Let native terminal ingestion finalize the attempt before the Stop follow-up repairs it.
            const { runAttemptId } = loaded.harnessTurn;
            yield* awaitSettled(input.threadId, {
              harnessThreadId: input.harnessThreadId,
              harnessTurnId: input.harnessTurnId,
              ...(runAttemptId === null ? {} : { attemptId: runAttemptId }),
            }).pipe(Effect.timeoutOption("2 seconds"));
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isHarnessTurnControlError(cause)
                ? cause
                : new HarnessTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    harnessTurnId: input.harnessTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptAndAwaitTerminal: Effect.fn("HarnessTurnControlService.interruptAndAwaitTerminal")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "restart" });
          if (Option.isNone(loaded.session)) {
            // Without a live adapter, no terminal event can arrive; proceed to detach/start without polling.
            if (loaded.harnessTurn.status === "running") {
              yield* Effect.logWarning(
                "Provider restart interrupt skipped; no live session for a still-projected running turn",
                {
                  threadId: input.threadId,
                  harnessSessionId: input.harnessSessionId,
                  harnessTurnId: input.harnessTurnId,
                },
              );
            }
            return;
          }

          yield* loaded.session.value.interruptTurn({
            harnessThread: loaded.harnessThread,
            harnessTurnId: loaded.harnessTurn.id,
          });

          for (let remaining = 1_000; remaining > 0; remaining -= 1) {
            const { harnessTurn, attempt } = yield* projections.getHarnessControlContext(
              input.threadId,
              {
                harnessThreadId: input.harnessThreadId,
                harnessTurnId: input.harnessTurnId,
                attemptId: input.interruptedAttemptId,
              },
            );
            if (
              harnessTurn !== undefined &&
              harnessTurn.status !== "running" &&
              attempt !== undefined &&
              attempt.status !== "running"
            ) {
              return;
            }
            // Yield through Node's event loop; detached ingestion cannot advance a deterministic Effect clock.
            yield* yieldToRuntime;
          }
          return yield* new HarnessTurnControlError({
            threadId: input.threadId,
            operation: "restart",
            harnessTurnId: input.harnessTurnId,
            cause: `Provider turn ${input.harnessTurnId} did not terminalize before restart.`,
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isHarnessTurnControlError(cause)
                ? cause
                : new HarnessTurnControlError({
                    threadId: input.threadId,
                    operation: "restart",
                    harnessTurnId: input.harnessTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      steer: Effect.fn("HarnessTurnControlService.steer")(
        function* (input) {
          const context = yield* projections.getHarnessControlContext(input.threadId, input);
          const ownership = context.message?.delegatedCompletion;
          if (ownership !== undefined) {
            const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
              runIds: [ownership.parentRunId],
            });
            const cohort = projection.runs.find(
              (run) => run.id === ownership.parentRunId,
            )?.delegatedCompletion;
            if (
              cohort?.disposition !== "open" ||
              cohort.delivery?.messageId !== input.messageId ||
              cohort.delivery.generation !== ownership.generation ||
              cohort.delivery.taskIds.length === 0
            )
              return;
          }
          const loaded = yield* load({ ...input, operation: "steer" });
          if (Option.isNone(loaded.session)) return;
          const { message, run } = loaded.context;
          if (message === undefined || run === undefined) {
            return yield* new HarnessTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              harnessTurnId: input.harnessTurnId,
              cause: "The persisted steering message or target run is missing.",
            });
          }
          const permitted = yield* admission.check({
            threadId: input.threadId,
            runId: run.id,
            operation: "continue",
            now: DateTime.formatIso(yield* DateTime.now),
          });
          let ownedTargetValid = true;
          if (permitted._tag === "admitted") {
            const current = yield* projections.getHarnessControlContext(input.threadId, input);
            const verified =
              loaded.harnessTurn.runAttemptId == null
                ? undefined
                : yield* admission.check({
                    threadId: input.threadId,
                    runId: run.id,
                    operation: "continue",
                    nativeTarget: {
                      runAttemptId: loaded.harnessTurn.runAttemptId,
                      harnessThreadId: loaded.harnessThread.id,
                      harnessSessionId: input.harnessSessionId,
                      harnessTurnId: loaded.harnessTurn.id,
                    },
                    now: DateTime.formatIso(yield* DateTime.now),
                  });
            ownedTargetValid =
              verified?._tag === "admitted" &&
              verified.owner.bindingId === permitted.owner.bindingId &&
              verified.owner.generation === permitted.owner.generation &&
              verified.owner.fence === permitted.owner.fence &&
              verified.owner.runId === run.id &&
              verified.owner.runAttemptId !== undefined &&
              verified.owner.runAttemptId === loaded.harnessTurn.runAttemptId &&
              verified.owner.runAttemptId === current.harnessTurn?.runAttemptId &&
              current.harnessTurn.harnessThreadId === input.harnessThreadId &&
              current.harnessThread?.harnessSessionId === input.harnessSessionId;
          }
          if (permitted._tag === "denied" || permitted._tag === "expired" || !ownedTargetValid) {
            return yield* new HarnessTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              harnessTurnId: input.harnessTurnId,
              cause: "Run ownership no longer permits steering.",
            });
          }
          const appContext = yield* McpAppModelContext.forHarness(
            mcpAppModelContext,
            input.threadId,
          );
          yield* loaded.session.value
            .steerTurn({
              threadId: input.threadId,
              runId: run.id,
              harnessThread: loaded.harnessThread,
              harnessTurnId: loaded.harnessTurn.id,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(appContext.length === 0 ? {} : { appContext }),
              message: {
                messageId: message.id,
                text: withMessageSenderNote(
                  message,
                  projectComposerContextForHarness({
                    text: message.text,
                    records: message.context?.records ?? [],
                  }),
                ),
                attachments: message.attachments,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: message.senderThreadId }),
              },
            })
            .pipe(
              Effect.catchTags({
                HarnessAdapterSteerDeclinedError: (cause) =>
                  Effect.fail(
                    new HarnessTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      harnessTurnId: input.harnessTurnId,
                      steerDeclined: true,
                      cause,
                    }),
                  ),
              }),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (isHarnessTurnControlError(cause)) return yield* cause;
                  const current = yield* projections.getHarnessControlContext(
                    input.threadId,
                    input,
                  );
                  const status = current.harnessTurn?.status;
                  return yield* new HarnessTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    harnessTurnId: input.harnessTurnId,
                    turnCompleted: status === "completed",
                    cause,
                  });
                }),
              ),
            );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isHarnessTurnControlError(cause)
                ? cause
                : new HarnessTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    harnessTurnId: input.harnessTurnId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
