import {
  MessageId,
  type ModelSelection,
  type OrchestrationV2HarnessSession,
  type OrchestrationV2HarnessThread,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessThreadId,
  HarnessTurnId,
  type ThreadId,
  TurnItemId,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as CodexAdapterV2 from "../Adapters/CodexAdapterV2.ts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";

/** A turn the adapter was asked to run: its thread and the text the provider got. */
export interface CapturedTurn {
  readonly threadId: ThreadId;
  readonly harnessThreadId: HarnessThreadId;
  readonly text: string;
}

const driver = HarnessDriverKind.make("codex");
const instanceId = HarnessInstanceId.make("codex");

const unimplemented = (detail: string) =>
  Effect.fail(new HarnessAdapter.HarnessAdapterProtocolError({ driver, detail }));

/**
 * A Codex-shaped adapter that records every turn's input text and completes
 * each turn at once with `response`. For tests of what a provider is sent.
 */
export const makeCapturingCodexAdapter = (
  capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  options: {
    readonly response: string;
    readonly modelSelection: ModelSelection;
    /** Holds each turn open until this completes, so a test can act mid-turn. */
    readonly holdTurn?: Effect.Effect<void>;
  },
) =>
  ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexAdapterV2.CodexHarnessCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<HarnessAdapter.HarnessAdapterV2Event>();
        const now = yield* DateTime.now;
        const harnessSession: OrchestrationV2HarnessSession = {
          id: sessionInput.harnessSessionId,
          driver,
          harnessInstanceId: instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: options.modelSelection.model,
          capabilities: CodexAdapterV2.CodexHarnessCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const harnessTurnUpdate = (
          turnInput: HarnessAdapter.HarnessAdapterV2TurnInput,
          status: "running" | "completed",
          startedAt: DateTime.Utc,
          completedAt: DateTime.Utc | null,
        ): HarnessAdapter.HarnessAdapterV2Event => ({
          type: "harness_turn.updated",
          driver,
          harnessTurn: {
            id: HarnessTurnId.make(`harness-turn:${turnInput.threadId}:${turnInput.runOrdinal}`),
            harnessThreadId: turnInput.harnessThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: {
              driver,
              nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
              strength: "strong",
            },
            ordinal: turnInput.runOrdinal,
            status,
            startedAt,
            completedAt,
          },
        });
        const finishTurn = (turnInput: HarnessAdapter.HarnessAdapterV2TurnInput) =>
          Effect.gen(function* () {
            const eventTime = yield* DateTime.now;
            const harnessTurnId = HarnessTurnId.make(
              `harness-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
            );
            yield* PubSub.publishAll(events, [
              harnessTurnUpdate(turnInput, "completed", eventTime, eventTime),
              {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(
                    `turn-item:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                  ),
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  nodeId: turnInput.rootNodeId,
                  harnessThreadId: turnInput.harnessThread.id,
                  harnessTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turnInput.runOrdinal * 100 + 1,
                  status: "completed",
                  title: null,
                  startedAt: eventTime,
                  completedAt: eventTime,
                  updatedAt: eventTime,
                  type: "assistant_message",
                  messageId: MessageId.make(
                    `message:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                  ),
                  text: options.response,
                  streaming: false,
                },
              },
              {
                type: "turn.terminal",
                driver,
                harnessThreadId: turnInput.harnessThread.id,
                harnessTurnId,
                runOrdinal: turnInput.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<HarnessAdapter.HarnessAdapterV2Event>);
          });
        return {
          instanceId,
          driver,
          harnessSessionId: sessionInput.harnessSessionId,
          harnessSession,
          events: Stream.fromPubSub(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = `${driver}:${threadInput.threadId}`;
              return {
                id: HarnessThreadId.make(`harness-thread:${nativeThreadId}`),
                driver,
                harnessInstanceId: instanceId,
                harnessSessionId: sessionInput.harnessSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2HarnessThread;
            }),
          resumeThread: ({ harnessThread }) => Effect.succeed(harnessThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              yield* Ref.update(capturedTurns, (turns) => [
                ...turns,
                {
                  threadId: turnInput.threadId,
                  harnessThreadId: turnInput.harnessThread.id,
                  text: turnInput.message.text,
                },
              ]);
              if (options.holdTurn !== undefined) {
                // Ends the turn later, as a live provider does; startTurn returns now.
                // Until then the turn is running, so Stop and steering can target it.
                yield* PubSub.publish(
                  events,
                  harnessTurnUpdate(turnInput, "running", yield* DateTime.now, null),
                );
                yield* Effect.forkDetach(
                  options.holdTurn.pipe(Effect.andThen(finishTurn(turnInput))),
                );
                return;
              }
              yield* finishTurn(turnInput);
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in this test"),
          rollbackThread: () => unimplemented("rollbackThread unused in this test"),
          forkThread: () => unimplemented("forkThread unused in this test"),
        };
      }),
  }) satisfies HarnessAdapter.HarnessAdapterV2["Service"];
