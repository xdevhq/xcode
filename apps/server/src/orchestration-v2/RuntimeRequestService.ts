import {
  HarnessApprovalDecision,
  HarnessSessionId,
  HarnessUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";

export class RuntimeRequestResponseExecutionError extends Schema.TaggedError<RuntimeRequestResponseExecutionError>()(
  "RuntimeRequestResponseExecutionError",
  {
    reason: Schema.Literals([
      "request-missing",
      "request-not-ready",
      "request-not-resumable",
      "harness-session-not-active",
      "unexpected-failure",
    ]),
    threadId: ThreadId,
    harnessSessionId: HarnessSessionId,
    requestId: RuntimeRequestId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "request-missing":
        return `Runtime request ${this.requestId} no longer exists on thread ${this.threadId}.`;
      case "request-not-ready":
        return `Runtime request ${this.requestId} on thread ${this.threadId} is not ready for response execution.`;
      case "request-not-resumable":
        return `Runtime request ${this.requestId} on thread ${this.threadId} is not resumable on provider session ${this.harnessSessionId}.`;
      case "harness-session-not-active":
        return `Provider session ${this.harnessSessionId} is not active for runtime request ${this.requestId} on thread ${this.threadId}.`;
      case "unexpected-failure":
        return `Failed to respond to runtime request ${this.requestId} on thread ${this.threadId} via provider session ${this.harnessSessionId}.`;
    }
  }
}

const isRuntimeRequestResponseExecutionError = Schema.is(RuntimeRequestResponseExecutionError);

export interface RuntimeRequestServiceV2Shape {
  readonly respond: (input: {
    readonly threadId: ThreadId;
    readonly harnessSessionId: HarnessSessionId;
    readonly requestId: RuntimeRequestId;
    readonly decision?: HarnessApprovalDecision;
    readonly feedback?: string;
    readonly answers?: HarnessUserInputAnswers;
  }) => Effect.Effect<void, RuntimeRequestResponseExecutionError>;
}

export class RuntimeRequestServiceV2 extends Context.Service<
  RuntimeRequestServiceV2,
  RuntimeRequestServiceV2Shape
>()("xcode/orchestration-v2/RuntimeRequestService/RuntimeRequestServiceV2") {}

export const layer: Layer.Layer<
  RuntimeRequestServiceV2,
  never,
  | ProjectionStore.ProjectionStoreV2
  | HarnessSessionManager.HarnessSessionManagerV2
  | RunAdmission.RunAdmission
> = Layer.effect(
  RuntimeRequestServiceV2,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
    const admission = yield* RunAdmission.RunAdmission;

    return RuntimeRequestServiceV2.of({
      respond: Effect.fn("RuntimeRequestService.respond")(
        function* (input) {
          const request = yield* projections.getRuntimeRequest(input.threadId, input.requestId);
          if (request === undefined) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-missing",
              threadId: input.threadId,
              harnessSessionId: input.harnessSessionId,
              requestId: input.requestId,
            });
          }
          // Dispatch persists resolution before this effect runs; pending requests are not executable.
          if (request.status !== "resolved") {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-not-ready",
              threadId: input.threadId,
              harnessSessionId: input.harnessSessionId,
              requestId: input.requestId,
            });
          }
          if (
            request.responseCapability.type !== "live" ||
            request.responseCapability.harnessSessionId !== input.harnessSessionId
          ) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-not-resumable",
              threadId: input.threadId,
              harnessSessionId: input.harnessSessionId,
              requestId: input.requestId,
            });
          }
          const session = yield* sessions.get(input.harnessSessionId);
          if (Option.isNone(session)) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "harness-session-not-active",
              threadId: input.threadId,
              harnessSessionId: input.harnessSessionId,
              requestId: input.requestId,
            });
          }
          const permitted = yield* admission.check({
            threadId: input.threadId,
            operation: "continue",
            now: DateTime.formatIso(yield* DateTime.now),
          });
          if (permitted._tag === "denied" || permitted._tag === "expired") {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-not-resumable",
              threadId: input.threadId,
              harnessSessionId: input.harnessSessionId,
              requestId: input.requestId,
            });
          }
          if (permitted._tag === "admitted") {
            const context = yield* projections.getRuntimeResponseContext(
              input.threadId,
              input.requestId,
            );
            const runId = context.node?.runId;
            const records = yield* projections.getThreadRecords(input.threadId, [
              "harnessTurns",
              "harnessThreads",
            ]);
            const targetTurn = records.harnessTurns.find(
              (turn) => turn.id === request.harnessTurnId,
            );
            const targetThread = records.harnessThreads.find(
              (thread) => thread.id === targetTurn?.harnessThreadId,
            );
            const current =
              runId == null ||
              targetTurn?.runAttemptId == null ||
              targetThread === undefined ||
              context.node === undefined
                ? undefined
                : yield* admission.check({
                    threadId: input.threadId,
                    runId,
                    operation: "continue",
                    nativeTarget: {
                      runAttemptId: targetTurn.runAttemptId,
                      harnessThreadId: targetThread.id,
                      harnessSessionId: input.harnessSessionId,
                      harnessTurnId: targetTurn.id,
                      nodeId: context.node.id,
                    },
                    now: DateTime.formatIso(yield* DateTime.now),
                  });
            if (
              current?._tag !== "admitted" ||
              current.owner.bindingId !== permitted.owner.bindingId ||
              current.owner.generation !== permitted.owner.generation ||
              current.owner.fence !== permitted.owner.fence ||
              current.owner.runId !== runId ||
              current.owner.runAttemptId === undefined ||
              targetTurn?.runAttemptId !== current.owner.runAttemptId ||
              context.request?.harnessTurnId == null ||
              context.request.harnessTurnId !== request.harnessTurnId ||
              context.node?.harnessTurnId !== context.request.harnessTurnId ||
              context.node?.harnessThreadId !== targetThread?.id ||
              targetThread?.harnessSessionId !== input.harnessSessionId ||
              context.request?.status !== "resolved" ||
              context.request.responseCapability.type !== "live" ||
              context.request.responseCapability.harnessSessionId !== input.harnessSessionId
            ) {
              return yield* new RuntimeRequestResponseExecutionError({
                reason: "request-not-resumable",
                threadId: input.threadId,
                harnessSessionId: input.harnessSessionId,
                requestId: input.requestId,
              });
            }
          }
          yield* session.value.respondToRuntimeRequest({
            requestId: input.requestId,
            ...(input.decision === undefined ? {} : { decision: input.decision }),
            ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
            ...(input.answers === undefined ? {} : { answers: input.answers }),
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isRuntimeRequestResponseExecutionError(cause)
                ? cause
                : new RuntimeRequestResponseExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    harnessSessionId: input.harnessSessionId,
                    requestId: input.requestId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
