import { assert, it, vi } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import * as HarnessTurnControlService from "./HarnessTurnControlService.ts";

it.effect.each(["ordinary", "revoked"] as const)(
  "checks %s ownership at the native steer boundary",
  (state) => {
    const threadId = ThreadId.make("owned-steer-thread");
    const harnessSessionId = HarnessSessionId.make("owned-steer-session");
    const harnessThreadId = HarnessThreadId.make("owned-steer-harness-thread");
    const harnessTurnId = HarnessTurnId.make("owned-steer-turn");
    const runId = RunId.make("owned-steer-run");
    const messageId = MessageId.make("owned-steer-message");
    let revoked = false;
    const steerTurn = vi.fn(() => Effect.void);
    const check = vi.fn(() =>
      Effect.sync(() =>
        revoked
          ? { _tag: "denied" as const, reason: "owner archived" }
          : { _tag: "ordinary" as const },
      ),
    );
    const layer = HarnessTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(RunAdmission.RunAdmission)({ check }),
          McpAppModelContext.layerEmpty,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getHarnessControlContext: () =>
              Effect.succeed({
                harnessThread: { id: harnessThreadId, harnessSessionId },
                harnessTurn: { id: harnessTurnId, harnessThreadId, status: "running" },
                run: { id: runId },
                message: { id: messageId, text: "Continue", attachments: [] },
              } as never),
          }),
          Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({
            get: () =>
              Effect.sync(() => {
                revoked = state === "revoked";
                return Option.some({ steerTurn } as never);
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* HarnessTurnControlService.HarnessTurnControlServiceV2;
      const exit = yield* Effect.exit(
        service.steer({ threadId, harnessSessionId, harnessThreadId, harnessTurnId, messageId }),
      );
      assert.equal(exit._tag, state === "revoked" ? "Failure" : "Success");
      assert.equal(steerTurn.mock.calls.length, state === "revoked" ? 0 : 1);
      assert.equal(check.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["attempt", "session", "final-check"] as const)(
  "rejects an old steer when the %s changes across native authorization",
  (replacement) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("steer-race-thread");
      const harnessSessionId = HarnessSessionId.make("steer-race-old-session");
      const harnessThreadId = HarnessThreadId.make("steer-race-harness-thread");
      const harnessTurnId = HarnessTurnId.make("steer-race-old-turn");
      const runId = RunId.make("steer-race-run");
      const oldAttempt = RunAttemptId.make("steer-race-old-attempt");
      const newAttempt = RunAttemptId.make("steer-race-new-attempt");
      const messageId = MessageId.make("steer-race-message");
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const finalEntered = yield* Deferred.make<void>();
      const finalRelease = yield* Deferred.make<void>();
      let checkCount = 0;
      let lastNativeTarget: RunAdmission.NativeTarget | undefined;
      let attempt = oldAttempt;
      let currentSession = harnessSessionId;
      const steerTurn = vi.fn(() => Effect.void);
      const layer = HarnessTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(EventSink.EventSinkV2)({}),
            McpAppModelContext.layerEmpty,
            Layer.mock(RunAdmission.RunAdmission)({
              check: (checkInput) =>
                Effect.gen(function* () {
                  checkCount += 1;
                  if (replacement === "final-check" && checkCount === 2) {
                    yield* Deferred.succeed(finalEntered, undefined);
                    yield* Deferred.await(finalRelease);
                  }
                  lastNativeTarget = checkInput.nativeTarget;
                  if (
                    checkInput.nativeTarget !== undefined &&
                    checkInput.nativeTarget.harnessSessionId !== currentSession
                  ) {
                    return { _tag: "denied" as const, reason: "native-target-stale" };
                  }
                  return {
                    _tag: "admitted" as const,
                    owner: {
                      projectId: ProjectId.make("race-project"),
                      bindingId: "race-binding",
                      rootId: "race-root",
                      generation: 2,
                      fence: 2,
                      threadId,
                      runId,
                      runAttemptId: attempt,
                      expiresAt: "2099-01-01T00:00:00Z",
                      configuration: {
                        harnessInstanceId: "codex",
                        model: "gpt-5.4",
                        instructionsHash: "hash",
                        toolIds: [],
                        skillIds: [],
                        runtimeVersion: "v1",
                        maxTokens: 1000,
                        maxDurationMs: 1000,
                        paidFallback: false,
                      },
                    },
                  };
                }),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getHarnessControlContext: () =>
                Effect.succeed({
                  harnessThread: { id: harnessThreadId, harnessSessionId: currentSession },
                  harnessTurn: {
                    id: harnessTurnId,
                    harnessThreadId,
                    runAttemptId: oldAttempt,
                    status: "running",
                  },
                  run: { id: runId },
                  message: { id: messageId, text: "Continue", attachments: [] },
                } as never),
            }),
            Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({
              get: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(Option.some({ steerTurn } as never)),
                ),
            }),
          ),
        ),
      );
      const operation = Effect.gen(function* () {
        yield* (yield* HarnessTurnControlService.HarnessTurnControlServiceV2).steer({
          threadId,
          harnessSessionId,
          harnessThreadId,
          harnessTurnId,
          messageId,
        });
      }).pipe(Effect.provide(layer));
      const fiber = yield* operation.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      if (replacement === "final-check") {
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(finalEntered);
        currentSession = HarnessSessionId.make("replacement-session");
        yield* Deferred.succeed(finalRelease, undefined);
      } else {
        if (replacement === "attempt") attempt = newAttempt;
        else currentSession = HarnessSessionId.make("replacement-session");
        yield* Deferred.succeed(release, undefined);
      }
      assert.equal((yield* Fiber.await(fiber))._tag, "Failure");
      assert.equal(steerTurn.mock.calls.length, 0);
      if (replacement === "final-check") {
        assert.deepEqual(lastNativeTarget, {
          runAttemptId: oldAttempt,
          harnessThreadId,
          harnessSessionId,
          harnessTurnId,
        });
      }
    }),
);
