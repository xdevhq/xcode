import {
  type MessageId,
  type NodeId,
  type OrchestrationV2HarnessCapabilities,
  type OrchestrationV2HarnessThread,
  HarnessDriverKind,
  HarnessInstanceId,
  type HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  type RunId,
  type ThreadId,
} from "@xcode/contracts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CodexHarnessCapabilities } from "../../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type { Calls } from "./Calls.ts";
import { makeHarnessSession, makeHarnessThread } from "../PersistenceFixtures.ts";

export interface StoryHarnessConfig {
  readonly enabled?: boolean;
  readonly driver?: string;
  readonly capabilities?: Partial<
    Omit<OrchestrationV2HarnessCapabilities, "turns" | "threads" | "sessions">
  > & {
    readonly turns?: Partial<OrchestrationV2HarnessCapabilities["turns"]>;
    readonly threads?: Partial<OrchestrationV2HarnessCapabilities["threads"]>;
    readonly sessions?: Partial<OrchestrationV2HarnessCapabilities["sessions"]>;
  };
  readonly scriptOpenSession?: boolean;
  readonly scriptEnsureThread?: boolean;
  readonly scriptResumeThread?: boolean;
  readonly scriptNativeTurnKept?: boolean;
  readonly supportsResumeTurn?: boolean;
  readonly reportsSteerAcceptance?: boolean;
  readonly prefersMessageReferences?: boolean;
  readonly backgroundTasksEndWithProcess?: true;
  readonly rollbackKeepsBackgroundWork?: true;
  /** Commands the harness has when a turn starts, read as OpenCode reads its live list. */
  readonly commands?: ReadonlyArray<string>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasRunningDetachedCommand?: Effect.Effect<boolean>;
  readonly idleTimeoutMs?: number;
  readonly continuationKey?: string;
  readonly planSelectionTransition?: HarnessAdapter.HarnessAdapter["Service"]["planSelectionTransition"];
  readonly needsOwnTurn?: HarnessAdapter.HarnessAdapter["Service"]["needsOwnTurn"];
  /** Sessions offer background compaction; the stub never expects it to be called. */
  readonly prepareCompaction?: true;
}

/** The latest turn a thread started; `Story.emit` sends provider events into its session. */
export interface StubTurn {
  readonly threadId: ThreadId;
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
  readonly harnessSessionId: HarnessSessionId;
  readonly harnessThreadId: HarnessThreadId;
  readonly harnessTurnId: HarnessTurnId;
  readonly runId: RunId;
  readonly attemptId: HarnessAdapter.HarnessAdapterTurnInput["attemptId"];
  readonly rootNodeId: NodeId;
  readonly ordinal: number;
  readonly runOrdinal: number;
  readonly startedAt: DateTime.Utc;
  /** Ending or failing it ends the session's event stream, as a provider process exit does. */
  readonly session: Queue.Queue<
    HarnessAdapter.HarnessAdapterEvent,
    HarnessAdapter.HarnessAdapterError | Cause.Done
  >;
  /** The turn this one replaced on the thread, so a story can replay its late events. */
  readonly previous: StubTurn | undefined;
  readonly carriedSteerMessageIds: ReadonlyArray<MessageId>;
  readonly contextDeferred?: true;
}

const capabilitiesOf = (config: StoryHarnessConfig): OrchestrationV2HarnessCapabilities => ({
  ...CodexHarnessCapabilities,
  ...config.capabilities,
  sessions: { ...CodexHarnessCapabilities.sessions, ...config.capabilities?.sessions },
  threads: { ...CodexHarnessCapabilities.threads, ...config.capabilities?.threads },
  turns: { ...CodexHarnessCapabilities.turns, ...config.capabilities?.turns },
});

/** A provider whose every operation parks as a pending call until the story answers it. */
export const make = (input: {
  readonly key: string;
  readonly config: StoryHarnessConfig;
  readonly calls: Calls;
  readonly turns: Map<ThreadId, StubTurn>;
}): HarnessAdapter.HarnessAdapter["Service"] => {
  const { calls, turns } = input;
  const instanceId = HarnessInstanceId.make(input.key);
  const driver = HarnessDriverKind.make(input.config.driver ?? input.key);
  const capabilities = capabilitiesOf(input.config);
  const harnessThreadIdOf = (threadId: ThreadId) =>
    HarnessThreadId.make(`harness-thread:${instanceId}:${threadId}`);

  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition:
      input.config.planSelectionTransition ??
      (() => Effect.succeed({ type: "apply_on_next_turn" })),
    ...(input.config.needsOwnTurn === undefined ? {} : { needsOwnTurn: input.config.needsOwnTurn }),
    openSession: Effect.fn("Story.StubAdapter.openSession")(function* (session) {
      const base = { instanceId, driver };
      if (input.config.scriptOpenSession) {
        yield* calls.suspend("openSession", {
          ...base,
          threadId: session.threadId,
          harnessSessionId: session.harnessSessionId,
          model: session.modelSelection.model,
          cwd: session.runtimePolicy.cwd,
        });
      }
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<
        HarnessAdapter.HarnessAdapterEvent,
        HarnessAdapter.HarnessAdapterError | Cause.Done
      >();
      const threadOf = (harnessThread: OrchestrationV2HarnessThread) => ({
        ...base,
        threadId: harnessThread.appThreadId ?? session.threadId,
        harnessThreadId: harnessThread.id,
      });
      let freshThreads = 0;
      const newHarnessThread = (
        threadId: ThreadId,
        at: DateTime.Utc,
        forkedFrom: OrchestrationV2HarnessThread["forkedFrom"],
      ): OrchestrationV2HarnessThread =>
        makeHarnessThread(threadId, harnessThreadIdOf(threadId), at, {
          driver,
          harnessInstanceId: instanceId,
          harnessSessionId: session.harnessSessionId,
          nativeThreadRef: {
            driver,
            nativeId: `native:${forkedFrom === null ? "" : "fork:"}${instanceId}:${threadId}`,
            strength: "strong",
          },
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          forkedFrom,
        });

      const rememberTurn = (
        turn: HarnessAdapter.HarnessAdapterTurnInput | HarnessAdapter.HarnessAdapterResumeTurnInput,
        startedAt: DateTime.Utc,
        contextDeferred = false,
      ) => {
        const replaced = turns.get(turn.threadId);
        turns.set(turn.threadId, {
          threadId: turn.threadId,
          instanceId,
          driver,
          harnessSessionId: session.harnessSessionId,
          harnessThreadId: turn.harnessThread.id,
          harnessTurnId: HarnessTurnId.make(`harness-turn:${turn.attemptId}`),
          runId: turn.runId,
          attemptId: turn.attemptId,
          rootNodeId: turn.rootNodeId,
          ordinal: turn.harnessTurnOrdinal,
          runOrdinal: turn.runOrdinal,
          startedAt,
          session: events,
          carriedSteerMessageIds:
            "message" in turn ? (turn.message.carriedSteerMessageIds ?? []) : [],
          ...(contextDeferred ? { contextDeferred: true } : {}),
          previous: replaced === undefined ? undefined : { ...replaced, previous: undefined },
        });
      };

      return {
        instanceId,
        driver,
        harnessSessionId: session.harnessSessionId,
        harnessSession: makeHarnessSession(session.harnessSessionId, now, {
          driver,
          harnessInstanceId: instanceId,
          cwd: session.runtimePolicy.cwd ?? "/story",
          model: session.modelSelection.model,
          capabilities,
        }),
        prefersMessageReferences: input.config.prefersMessageReferences === true,
        supportsRestartSteerReceipts: () => driver === "codex",
        reportsSteerAcceptance: input.config.reportsSteerAcceptance === true,
        ...(input.config.backgroundTasksEndWithProcess === true
          ? { backgroundTasksEndWithProcess: true as const }
          : {}),
        ...(input.config.hasPendingBackgroundWork === undefined
          ? {}
          : { hasPendingBackgroundWork: input.config.hasPendingBackgroundWork }),
        ...(input.config.hasRunningDetachedCommand === undefined
          ? {}
          : { hasRunningDetachedCommand: input.config.hasRunningDetachedCommand }),
        ...(input.config.idleTimeoutMs === undefined
          ? {}
          : { idleTimeoutMs: input.config.idleTimeoutMs }),
        ...(input.config.prepareCompaction === true
          ? { prepareCompaction: () => Effect.die("unexpected prepareCompaction") }
          : {}),
        events: Stream.fromQueue(events),
        ensureThread: Effect.fn("Story.StubAdapter.ensureThread")(function* ({
          threadId,
          forceNewNativeThread,
        }) {
          if (input.config.scriptEnsureThread) {
            yield* calls.suspend("ensureThread", { ...base, threadId });
          }
          const thread = newHarnessThread(threadId, now, null);
          return forceNewNativeThread === true && thread.nativeThreadRef !== null
            ? {
                ...thread,
                nativeThreadRef: {
                  ...thread.nativeThreadRef,
                  nativeId: `${thread.nativeThreadRef.nativeId}:fresh-${++freshThreads}`,
                },
              }
            : thread;
        }),
        resumeThread: Effect.fn("Story.StubAdapter.resumeThread")(function* ({ harnessThread }) {
          if (input.config.scriptResumeThread) {
            yield* calls.suspend("resumeThread", {
              ...threadOf(harnessThread),
              nativeThreadId: harnessThread.nativeThreadRef?.nativeId ?? undefined,
            });
          }
          return harnessThread;
        }),
        ...(input.config.scriptNativeTurnKept
          ? {
              nativeTurnKept: ({ harnessThread, nativeTurnId }) =>
                calls
                  .suspend("nativeTurnKept", { ...threadOf(harnessThread), nativeTurnId })
                  .pipe(Effect.map((kept) => kept ?? true)),
            }
          : {}),
        ...(input.config.supportsResumeTurn
          ? {
              resumeTurn: Effect.fn("Story.StubAdapter.resumeTurn")(function* (
                turn: HarnessAdapter.HarnessAdapterResumeTurnInput,
              ) {
                const startedAt = yield* DateTime.now;
                yield* calls.suspend("resumeTurn", threadOf(turn.harnessThread));
                rememberTurn(turn, startedAt);
              }),
            }
          : {}),
        startTurn: Effect.fn("Story.StubAdapter.startTurn")(function* (turn) {
          const startedAt = yield* DateTime.now;
          const name = /^\/(\S+)/u.exec(turn.bareCommand?.text ?? "")?.[1];
          const command =
            name !== undefined && input.config.commands?.includes(name)
              ? turn.bareCommand
              : undefined;
          yield* calls.suspend("startTurn", {
            ...base,
            threadId: turn.threadId,
            runId: turn.runId,
            messageId: turn.message.messageId,
            text: command?.text ?? turn.message.text,
            attachments:
              command === undefined
                ? turn.message.attachments.map((attachment) => attachment.name)
                : [],
            model: turn.modelSelection.model,
            cwd: turn.runtimePolicy.cwd,
            harnessThreadId: turn.harnessThread.id,
            pendingBackgroundTaskIds: (turn.harnessThread.pendingBackgroundTasks ?? []).map(
              (task) => task.taskId,
            ),
            raw: turn,
          });
          yield* command?.onSend ?? turn.onPromptOffer ?? Effect.void;
          rememberTurn(turn, startedAt, command !== undefined);
        }),
        compactThread: Effect.fn("Story.StubAdapter.compactThread")(function* (turn) {
          const startedAt = yield* DateTime.now;
          yield* calls.suspend("compactThread", {
            ...base,
            threadId: turn.threadId,
            runId: turn.runId,
            text: turn.message.text,
            harnessThreadId: turn.harnessThread.id,
          });
          rememberTurn(turn, startedAt);
        }),
        steerTurn: (steer) =>
          calls
            .suspend("steerTurn", {
              ...base,
              threadId: steer.threadId,
              harnessThreadId: steer.harnessThread.id,
              harnessTurnId: steer.harnessTurnId,
              messageId: steer.message.messageId,
              text: steer.message.text,
              requeuedIfUnread: steer.requeuedIfUnread === true,
              delegatedCompletion: steer.message.delegatedCompletion !== undefined,
              raw: steer,
            })
            .pipe(Effect.asVoid),
        interruptTurn: (interrupt) =>
          calls
            .suspend("interruptTurn", {
              ...threadOf(interrupt.harnessThread),
              harnessTurnId: interrupt.harnessTurnId,
              requestRuntimeRestart: interrupt.requestRuntimeRestart,
              raw: interrupt,
            })
            .pipe(Effect.asVoid),
        respondToRuntimeRequest: (response) =>
          calls
            .suspend("respondToRuntimeRequest", {
              ...base,
              threadId: session.threadId,
              requestId: response.requestId,
              decision: response.decision,
              feedback: response.feedback,
              answers: response.answers,
            })
            .pipe(Effect.asVoid),
        applyModelSelection: ({ harnessThread, modelSelection }) =>
          calls
            .suspend("applyModelSelection", {
              ...threadOf(harnessThread),
              modelSelection,
              model: modelSelection.model,
            })
            .pipe(Effect.asVoid),
        applyThreadTitle: ({ harnessThread, title }) =>
          calls
            .suspend("applyThreadTitle", { ...threadOf(harnessThread), title })
            .pipe(Effect.asVoid),
        stopSubagent: ({ harnessThread, nativeTaskId }) =>
          calls.suspend("stopSubagent", { ...threadOf(harnessThread), nativeTaskId }),
        unloadThread: ({ harnessThread, archive }) =>
          calls
            .suspend("unloadThread", { ...threadOf(harnessThread), archive })
            .pipe(Effect.asVoid),
        readThreadSnapshot: () => Effect.die("readThreadSnapshot is not stubbed"),
        rollbackThread: (rollback) =>
          calls
            .suspend("rollbackThread", {
              ...threadOf(rollback.harnessThread),
              target: rollback.target,
              turnCount: rollback.harnessThreadTurns.length,
            })
            .pipe(
              Effect.map(
                (snapshot) =>
                  snapshot ?? {
                    harnessThread: {
                      ...rollback.harnessThread,
                      ...(input.config.rollbackKeepsBackgroundWork === true
                        ? { rollbackKeptBackgroundWork: true as const }
                        : {}),
                    },
                    messages: [],
                    runtimeRequests: [],
                  },
              ),
            ),
        forkThread: Effect.fn("Story.StubAdapter.forkThread")(function* (fork) {
          const forkedAt = yield* DateTime.now;
          const forked = yield* calls.suspend("forkThread", {
            ...base,
            threadId: fork.targetThreadId,
            sourceHarnessThreadId: fork.sourceHarnessThread.id,
            sourceTurnOrdinal: fork.sourceHarnessTurns?.find(
              (turn) => turn.id === fork.harnessTurnId,
            )?.ordinal,
            sourceTurnOrdinals: (fork.sourceHarnessTurns ?? []).map((turn) => turn.ordinal),
          });
          return (
            forked ??
            newHarnessThread(fork.targetThreadId, forkedAt, {
              harnessThreadId: fork.sourceHarnessThread.id,
              ...(fork.harnessTurnId === undefined ? {} : { harnessTurnId: fork.harnessTurnId }),
            })
          );
        }),
      };
    }),
  };
};
