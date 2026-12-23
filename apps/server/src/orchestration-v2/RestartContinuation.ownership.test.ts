import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../serverSettings.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { OrchestratorCommandRejectedError } from "./Orchestrator.ts";

const threadId = ThreadId.make("thread:restart");

const runId = RunId.make("run:restart");

const instanceId = HarnessInstanceId.make("codex");

const driver = HarnessDriverKind.make("codex");

const harnessThreadId = HarnessThreadId.make("harness-thread:restart");

const sessionId = HarnessSessionId.make("session:restart");

const attemptId = RunAttemptId.make("attempt:restart");

const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      harnessInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        harnessInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        harnessThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    harnessThreads: [
      {
        id: harnessThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        harnessInstanceId: instanceId,
        harnessSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    harnessSessions: [{ id: sessionId, driver, harnessInstanceId: instanceId, status: "running" }],
    harnessTurns: [
      {
        id: HarnessTurnId.make("turn:restart"),
        harnessThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

it.effect("recovers delegated results when ownership admission refuses a restart wake", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const projection = { ...base, runs: [{ ...base.runs[0]!, status: "cancelled" as const }] };
    let recovered = false;
    const rejection = new OrchestratorCommandRejectedError({
      commandId: CommandId.make("command:restart-refused"),
      commandType: "message.dispatch",
      cause: "Run owner is revoked.",
    });
    const error = yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            dispatch: () => Effect.fail(rejection),
            recoverDelegatedTask: (target, source) =>
              Effect.sync(() => {
                assert.equal(target, threadId);
                assert.deepEqual(source, { sourceRunId: runId });
                recovered = true;
              }),
          }),
        ),
      ),
      Effect.flip,
    );
    assert.equal(error, rejection);
    assert.isTrue(recovered);
  }),
);
