import {
  CommandId,
  type MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
  HARNESS_SEND_TURN_MAX_INPUT_CHARS,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as RunAdmission from "./RunAdmission.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as KeyedLock from "@xcode/shared/KeyedLock";
import * as EffectOutbox from "./EffectOutbox.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { delegatedCompletionText, isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";
import { forkParked } from "../serverActivation.ts";
import { expandAssistantCitationsForHarness } from "@xcode/shared/assistantCitations";
import { graphemePrefix } from "@xcode/shared/graphemes";

const CONTINUATION_MESSAGE_TEXT = "Background task completed.";

// The harness already has a buffered wake's text, so the stored copy can be cut to fit a message.
function bufferedWakeText(text: string): string {
  const expanded = expandAssistantCitationsForHarness(text);
  if (expanded.length <= HARNESS_SEND_TURN_MAX_INPUT_CHARS) return text;
  const note = `\n\n[Shortened from ${expanded.length.toLocaleString("en-US")} characters. The agent received the full text.]`;
  return `${graphemePrefix(expanded, HARNESS_SEND_TURN_MAX_INPUT_CHARS - note.length)}${note}`;
}

function currentDelegatedCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "harnessTurns">,
  completion: NonNullable<
    HarnessContinuationRequests.HarnessContinuationRequest["delegatedCompletion"]
  >,
) {
  const sourceRun = projection.runs.find((candidate) => candidate.id === completion.parentRunId);
  const delivery = sourceRun?.delegatedCompletion?.delivery;
  const alreadyDispatched = projection.messages.some(
    (message) => message.id === completion.messageId,
  );
  if (
    sourceRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId ||
    (alreadyDispatched && !isUndeliveredMailboxSteer(projection, completion.messageId))
  ) {
    return undefined;
  }
  return delivery;
}

function delegatedCompletionRetryKey(
  request: HarnessContinuationRequests.HarnessContinuationRequest,
  completion: NonNullable<
    HarnessContinuationRequests.HarnessContinuationRequest["delegatedCompletion"]
  >,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const admission = yield* RunAdmission.RunAdmission;
    const requests = yield* HarnessContinuationRequests.HarnessContinuationRequests;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    // The attempts of a delivery are shared by every request for it.
    const retryAttempts = new Map<string, number>();
    const delayedRetryKeys = new Set<string>();
    const continuations = yield* KeyedLock.makeRunner<ThreadId>();

    const nextRetryDelay = (key: string) => {
      const attempt = retryAttempts.get(key) ?? 0;
      retryAttempts.set(key, attempt + 1);
      return Math.min(100 * 2 ** Math.min(attempt, 6), 5_000);
    };

    // Without its own clear, a request releases the adapter's wake latch with an empty dispatch.
    const clearWake = (request: HarnessContinuationRequests.HarnessContinuationRequest) =>
      Effect.asVoid(
        request.clearIfCurrent?.() ?? request.dispatchIfCurrent?.(Effect.void) ?? Effect.void,
      );

    const followRun = Effect.fn("HarnessContinuationService.followRun")(function* (
      request: HarnessContinuationRequests.HarnessContinuationRequest,
      messageId: MessageId,
      dispatched: Orchestrator.OrchestratorV2DispatchResult,
    ) {
      const created = dispatched.storedEvents.flatMap(({ event }) =>
        event.type === "run.created" && event.payload.userMessageId === messageId
          ? [event.payload]
          : [],
      )[0];
      if (created === undefined) return;
      const onRunEndedWithoutStarting = request.onRunEndedWithoutStarting;
      // It queues when the run before it has not closed yet. A held run waits for the user.
      const isOnItsWay = (run: OrchestrationV2Run) =>
        run.status === "queued" && run.queueHeld !== true;
      let latest = created;
      const track = () => (isOnItsWay(latest) ? requests.track?.(request.threadId) : undefined);
      let settle = track();
      if (settle === undefined && onRunEndedWithoutStarting === undefined) return;
      yield* threads
        .streamStoredEventsFrom({
          threadId: request.threadId,
          afterSequence: dispatched.sequence,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "run.updated" ? Result.succeed(event.payload) : Result.failVoid,
          ),
          Stream.map((run) => {
            if (run.id === created.id) latest = run;
            // A run queued before it can start first, and a waiting tool can go on in that one.
            const changed = settle;
            settle = track();
            changed?.();
            return latest;
          }),
          Stream.filter((run) =>
            onRunEndedWithoutStarting === undefined
              ? !isOnItsWay(run)
              : ThreadManagementService.isTerminalRunStatus(run.status),
          ),
          Stream.runHead,
          // Cancelling or stopping a queued continuation ends it unstarted; only the request can release the adapter's wake latch.
          Effect.flatMap((ended) =>
            onRunEndedWithoutStarting !== undefined &&
            Option.isSome(ended) &&
            ended.value.startedAt === null
              ? onRunEndedWithoutStarting()
              : Effect.void,
          ),
          Effect.ensuring(Effect.sync(() => settle?.())),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.harness-continuation.run-watch-failed", {
              threadId: request.threadId,
              harnessThreadId: request.harnessThreadId,
              cause,
            }),
          ),
          Effect.forkScoped,
        );
    });

    const readContinuation = Effect.fn("HarnessContinuationService.readContinuation")(function* (
      request: HarnessContinuationRequests.HarnessContinuationRequest,
    ) {
      const completion = request.delegatedCompletion;
      return yield* threads.getThreadRecords(
        request.threadId,
        ["messages", "runs", "harnessTurns"],
        completion === undefined
          ? { messageIds: [], runIds: [], harnessTurnIds: [] }
          : {
              messageIds: [completion.messageId],
              mailboxDelivery: completion,
            },
      );
    });

    const dispatchContinuation = Effect.fn("HarnessContinuationService.dispatchContinuation")(
      function* (request: HarnessContinuationRequests.HarnessContinuationRequest) {
        // The interrupted turn is already cancelled, so a result sent now would start in its place.
        if (request.delegatedCompletion !== undefined) {
          yield* outbox.awaitRestartContinuations(request.threadId);
        }
        const projection = yield* readContinuation(request);
        const sourceRun =
          request.delegatedCompletion === undefined
            ? (yield* threads.getThreadRecords(request.threadId, ["runs"], {
                runStatuses: [],
                includeLatestExecutedRun: true,
              })).runs.find(
                (run) =>
                  run.harnessThreadId === request.harnessThreadId && run.status !== "preparing",
              )
            : projection.runs.find(
                (run) =>
                  run.id === request.delegatedCompletion?.parentRunId &&
                  run.harnessThreadId === request.harnessThreadId,
              );
        const ownership = yield* admission.check({
          threadId: request.threadId,
          ...(sourceRun === undefined ? {} : { runId: sourceRun.id }),
          operation: "continue",
          now: DateTime.formatIso(yield* DateTime.now),
        });
        if (
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          ownership._tag === "denied" ||
          ownership._tag === "expired"
        ) {
          yield* Effect.logInfo("orchestration-v2.harness-continuation.thread-inactive", {
            threadId: request.threadId,
            harnessThreadId: request.harnessThreadId,
          });
          if (request.delegatedCompletion !== undefined) {
            retryAttempts.delete(delegatedCompletionRetryKey(request, request.delegatedCompletion));
          }
          return yield* clearWake(request);
        }
        if (request.delegatedCompletion !== undefined) {
          const completion = request.delegatedCompletion;
          const retryKey = delegatedCompletionRetryKey(request, completion);
          const delivery = currentDelegatedCompletionDelivery(projection, completion);
          if (delivery === undefined) {
            retryAttempts.delete(retryKey);
            return;
          }
          if (delayedRetryKeys.has(retryKey)) return;
          const delayMs = request.delayMs;
          if (delayMs !== undefined && delayMs > 0) {
            delayedRetryKeys.add(retryKey);
            const { delayMs: _delay, ...readyRequest } = request;
            // dispatchContinuation re-checks the delivery when the request comes back.
            yield* Effect.sleep(`${delayMs} millis`).pipe(
              Effect.ensuring(Effect.sync(() => delayedRetryKeys.delete(retryKey))),
              Effect.andThen(requests.offer(readyRequest)),
              Effect.forkScoped,
            );
            return;
          }
          const commandId = yield* ids.allocate.command({
            fixtureName: "delegated-completion",
            commandName: "dispatch",
          });
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: request.threadId,
              messageId: delivery.messageId,
              text: delegatedCompletionText(delivery.taskIds),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: request.delegatedCompletion.parentRunId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementHarnessInstanceDisabledError: (error) =>
                  Effect.logInfo(
                    "orchestration-v2.harness-continuation.delegated-completion-disabled",
                    {
                      threadId: request.threadId,
                      projectId: error.projectId,
                      instanceId: error.instanceId,
                    },
                  ).pipe(
                    Effect.andThen(
                      Effect.forEach(
                        delivery.taskIds,
                        (taskId) =>
                          ids.allocate
                            .command({
                              fixtureName: "delegated-completion",
                              commandName: "dispose-disabled",
                            })
                            .pipe(
                              Effect.flatMap((disposeCommandId) =>
                                threads.dispatch({
                                  type: "delegated_task.completion-delivery.dispose",
                                  commandId: disposeCommandId,
                                  parentThreadId: request.threadId,
                                  taskId,
                                }),
                              ),
                            ),
                        { discard: true },
                      ),
                    ),
                    Effect.andThen(clearWake(request)),
                  ),
              }),
            );
          retryAttempts.delete(retryKey);
          return;
        }
        const messageId =
          request.messageId ??
          (yield* ids.allocate.message({
            threadId: request.threadId,
            ordinal: projection.messages.length + 1,
          }));
        const commandId = CommandId.make(`harness-continuation:${messageId}`);
        const detail = request.detail ?? CONTINUATION_MESSAGE_TEXT;
        const dispatch = threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: request.threadId,
            messageId,
            text: request.delivery === "message_text" ? detail : bufferedWakeText(detail),
            notification: request.notification ?? {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            // Only buffered wakes use creationSource "harness"; Claude would drain an empty buffer instead of prompting message_text.
            creationSource: request.delivery === "message_text" ? "server" : "harness",
          })
          .pipe(Effect.tap((dispatched) => followRun(request, messageId, dispatched)));
        yield* (request.dispatchIfCurrent ?? Effect.asSome)(dispatch).pipe(
          // Catch after dispatchIfCurrent so adapters see raw failures first; clearIfCurrent is idempotent and covers others.
          Effect.catchTags({
            ThreadManagementHarnessInstanceDisabledError: (error) =>
              Effect.logInfo("orchestration-v2.harness-continuation.instance-disabled", {
                threadId: request.threadId,
                harnessThreadId: request.harnessThreadId,
                projectId: error.projectId,
                instanceId: error.instanceId,
              }).pipe(Effect.andThen(request.clearIfCurrent?.() ?? Effect.void)),
          }),
        );
      },
    );

    yield* requests.take.pipe(
      Effect.flatMap(({ request, release, settle }) =>
        dispatchContinuation(request).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("orchestration-v2.harness-continuation.dispatch-failed", {
                threadId: request.threadId,
                harnessThreadId: request.harnessThreadId,
                cause,
              });
              if (request.delegatedCompletion !== undefined) {
                const completion = request.delegatedCompletion;
                const retryKey = delegatedCompletionRetryKey(request, completion);
                const retryDelay = nextRetryDelay(retryKey);
                yield* Effect.gen(function* () {
                  yield* Effect.sleep(`${retryDelay} millis`);
                  const projection = yield* readContinuation(request);
                  if (currentDelegatedCompletionDelivery(projection, completion) !== undefined) {
                    yield* requests.offer(request);
                  } else {
                    retryAttempts.delete(retryKey);
                  }
                }).pipe(
                  Effect.catchCause((retryCause) =>
                    Effect.logWarning("orchestration-v2.harness-continuation.retry-check-failed", {
                      threadId: request.threadId,
                      harnessThreadId: request.harnessThreadId,
                      cause: retryCause,
                    }).pipe(Effect.andThen(requests.offer(request))),
                  ),
                  Effect.forkScoped,
                );
              } else if (request.clearIfCurrent !== undefined) {
                yield* request.clearIfCurrent();
              }
            }),
          ),
          // A dispatch can wait on its parent's lock, so only its own thread's later requests queue behind it.
          (handled) =>
            continuations
              // It only starts here; the run exists once this effect ends.
              .run(request.threadId, handled.pipe(Effect.ensuring(Effect.sync(settle))))
              .pipe(Effect.ensuring(Effect.sync(release))),
        ),
      ),
      Effect.forever,
      // Startup recovery ends by cancelling every unsettled harness start, including a wake's.
      forkParked,
    );
  }),
);
