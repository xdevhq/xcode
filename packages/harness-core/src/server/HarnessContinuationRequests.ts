import {
  type OrchestrationV2Notification,
  MessageId,
  HarnessDriverKind,
  HarnessThreadId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

export interface HarnessContinuationRequest {
  readonly threadId: ThreadId;
  readonly harnessThreadId: HarnessThreadId;
  readonly driver: HarnessDriverKind;
  readonly detail: string | null;
  readonly notification?: OrchestrationV2Notification;
  readonly delegatedCompletion?: {
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly messageId: MessageId;
  };
  /** adapter_buffered (default) ingests existing CLI output; message_text delivers app-owned wake text. */
  readonly delivery?: "adapter_buffered" | "message_text";
  readonly messageId?: MessageId;
  readonly dispatchIfCurrent?: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly clearIfCurrent?: () => Effect.Effect<void>;
  /** Called when the run this request dispatched ends without starting, such as a cancelled queued run. */
  readonly onRunEndedWithoutStarting?: () => Effect.Effect<void>;
}

/** The default drops requests; share the live layer with the worker that drains them. */
export class HarnessContinuationRequests extends Context.Reference<{
  readonly offer: (request: HarnessContinuationRequest) => Effect.Effect<void>;
  readonly take: Effect.Effect<HarnessContinuationRequest>;
}>("@xcode/harness-core/server/HarnessContinuationRequests", {
  defaultValue: () => ({ offer: () => Effect.void, take: Effect.never }),
}) {}

export const layer = Layer.effect(
  HarnessContinuationRequests,
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<HarnessContinuationRequest>();
    return {
      offer: Effect.fn("HarnessContinuationRequests.offer")(function (
        request: HarnessContinuationRequest,
      ) {
        return Queue.offer(queue, request).pipe(Effect.asVoid);
      }),
      take: Queue.take(queue),
    };
  }),
);
