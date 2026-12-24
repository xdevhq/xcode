import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type ModelSelection,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  PullRequestOperationError,
  SourceControlProviderKind,
  ThreadId,
} from "@xcode/contracts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import {
  type ProviderCiRun,
  PullRequestProviderError,
} from "@xcode/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as HarnessReplayHarness from "../../testkit/HarnessReplayHarness.ts";
import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as CiRunWatchService from "../ciRuns/CiRunWatchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { CodexHarnessCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { CI_RUN_WATCH_CONDITION } from "./ciRunWatch.ts";
import * as CiRunWatchReactor from "./CiRunWatchReactor.ts";
import * as HarnessAdapterRegistry from "./HarnessAdapterRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const modelSelection = {
  instanceId: HarnessInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = HarnessDriverKind.make("codex");
const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexHarnessCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by CI run watch tests"),
} as HarnessAdapter.HarnessAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  HarnessReplayHarness.layerWithRegistry(
    { name: "ci-run-watch-reactor" },
    HarnessAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: { harnessInstances: { [modelSelection.instanceId]: { driver, enabled: true } } },
    },
  ),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  layerDatabase,
).pipe(Layer.provideMerge(NodeCrypto.layer));

const SHA = "a".repeat(40);
const RUN_URL = "https://github.com/northwind/xcode/actions/runs/91";
const ciRun = (overrides: Partial<ProviderCiRun> = {}): ProviderCiRun => ({
  id: 91,
  name: "Release",
  url: RUN_URL,
  finished: false,
  conclusion: null,
  ...overrides,
});
const readError = (reason: PullRequestProviderError["reason"]) =>
  new PullRequestOperationError({
    operation: "ciRun",
    detail: "The host did not answer.",
    cause: new PullRequestProviderError({
      provider: SourceControlProviderKind.make("github"),
      operation: "getCiRun",
      reason,
      detail: "The host did not answer.",
    }),
  });

type CiRunRead = PullRequestService.PullRequestService["Service"]["ciRun"];

const reactorReading = (ciRun: CiRunRead) => CiRunWatchReactor.makeWithSource({ ciRun });
const serviceReading = (ciRun: CiRunRead) =>
  Effect.map(
    Layer.build(
      CiRunWatchService.layer.pipe(Layer.provide(pullRequestServiceTestLayer({ ciRun }))),
    ),
    (context) => CiRunWatchService.CiRunWatchService.pipe(Effect.provideContext(context)),
  ).pipe(Effect.flatten);

const createThread = Effect.fn("createThread")(function* (id: string) {
  const threadId = ThreadId.make(id);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`${id}-create`),
    threadId,
    projectId: ProjectId.make("ci-run-project"),
    title: id,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  return threadId;
});

const watchRun = Effect.fn("watchRun")(function* (threadId: ThreadId, lookup = false) {
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.ci-run-watch.start",
    commandId: CommandId.make(`${threadId}-watch`),
    threadId,
    watch: {
      id: `${threadId}-watch`,
      host: "github.com",
      repository: "northwind/xcode",
      ...(lookup
        ? { workflow: "release.yml", headSha: SHA }
        : { runId: 91, name: "Release", url: RUN_URL }),
      startedAt: now,
      since: now,
    },
  });
});

const watchesOf = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (engine) =>
    Effect.map(engine.getThreadShell(threadId), (thread) => thread?.ciRuns ?? []),
  );
const wakesOf = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (engine) =>
    Effect.map(engine.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
      messages.flatMap((message) => message.notification?.summary ?? []),
    ),
  );

it.layer(layerTest)("CiRunWatchReactor", (it) => {
  it.effect("finds a run by commit, then wakes the thread once with its result", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("ci-run-found");
      yield* watchRun(threadId, true);
      let answer: ProviderCiRun | null = null;
      const asked: Array<unknown> = [];
      const read: CiRunRead = ({ run }) =>
        Effect.sync(() => {
          asked.push(run);
          return answer;
        });
      const reactor = yield* reactorReading(read);
      yield* reactor.sweep;
      const [waiting] = yield* watchesOf(threadId);
      assert.isUndefined(waiting?.runId);
      const shell = yield* (yield* Orchestrator.OrchestratorV2).getThreadShell(threadId);
      assert.deepInclude(shell?.pendingBackgroundTasks?.[0], { kind: "monitor", awaited: true });

      answer = ciRun();
      yield* reactor.sweep;
      assert.deepInclude((yield* watchesOf(threadId))[0], { runId: 91, name: "Release" });
      assert.deepEqual(yield* wakesOf(threadId), []);

      answer = ciRun({ finished: true, conclusion: "timed_out" });
      // A restarted server knows only what the thread saved.
      const restarted = yield* reactorReading(read);
      yield* restarted.sweep;
      assert.deepEqual(yield* wakesOf(threadId), ["Release: timed out"]);
      assert.deepEqual(yield* watchesOf(threadId), []);
      assert.deepEqual(asked, [
        { workflow: "release.yml", headSha: SHA, since: waiting?.since },
        { workflow: "release.yml", headSha: SHA, since: waiting?.since },
        { runId: 91 },
      ]);

      yield* restarted.sweep;
      yield* (yield* reactorReading(read)).sweep;
      assert.lengthOf(yield* wakesOf(threadId), 1);
      assert.lengthOf(asked, 3);
    }),
  );

  it.effect("explains a watch that cannot finish, once", () =>
    Effect.gen(function* () {
      const missing = yield* createThread("ci-run-missing");
      const endless = yield* createThread("ci-run-endless");
      yield* watchRun(missing, true);
      yield* watchRun(endless);
      const read: CiRunRead = ({ run }) => Effect.succeed("runId" in run ? ciRun() : null);
      yield* (yield* reactorReading(read)).sweep;
      yield* TestClock.adjust("9 minutes");
      yield* (yield* reactorReading(read)).sweep;
      assert.deepEqual(yield* wakesOf(missing), []);
      yield* TestClock.adjust("1 minute");
      yield* (yield* reactorReading(read)).sweep;
      assert.deepEqual(yield* wakesOf(missing), ["release.yml: no run appeared"]);
      assert.deepEqual(yield* wakesOf(endless), []);

      yield* TestClock.adjust("24 hours");
      const late = yield* reactorReading(read);
      yield* late.sweep;
      yield* late.sweep;
      assert.deepEqual(yield* wakesOf(endless), ["Release: stopped watching after 24 hours"]);
      assert.deepEqual(yield* watchesOf(endless), []);
    }),
  );

  it.effect("gives up after eight failed reads in a row, not counting rate limits", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("ci-run-unreadable");
      yield* watchRun(threadId);
      let failure: PullRequestOperationError | null = readError("failed");
      const reactor = yield* reactorReading(() =>
        Effect.suspend(() => (failure === null ? Effect.succeed(ciRun()) : Effect.fail(failure))),
      );
      const sweeps = (times: number) => Effect.repeat(reactor.sweep, { times: times - 1 });
      yield* sweeps(7);
      failure = null;
      yield* sweeps(1);
      failure = readError("rate-limited");
      yield* sweeps(10);
      failure = readError("failed");
      yield* sweeps(7);
      assert.deepEqual(yield* wakesOf(threadId), []);
      yield* sweeps(1);
      assert.deepEqual(yield* wakesOf(threadId), ["Release: stopped watching, could not read it"]);
      assert.deepEqual(yield* watchesOf(threadId), []);
    }),
  );

  it.effect.each([
    "thread.settle",
    "thread.archive",
    "thread.stop",
    "thread.ci-run.unwatch",
  ] as const)("ends the watch without a wake on %s", (type) =>
    Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createThread(`ci-run-${type}`);
      yield* watchRun(threadId);
      const command = { commandId: CommandId.make(`${threadId}-end`), threadId };
      yield* engine.dispatch(
        type === "thread.ci-run.unwatch"
          ? { type, ...command, watchId: `${threadId}-watch` }
          : { type, ...command },
      );
      yield* (yield* reactorReading(() =>
        Effect.succeed(ciRun({ finished: true, conclusion: "success" })),
      )).sweep;
      const { thread } = yield* engine.getThreadProjection(threadId);
      assert.deepEqual(thread.ciRuns, []);
      assert.deepEqual(yield* wakesOf(threadId), []);
    }),
  );

  it.effect("returns a finished run at once and watches a running one only once", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("ci-run-service");
      let answer = ciRun({ finished: true, conclusion: "success" });
      const service = yield* serviceReading(() => Effect.sync(() => answer));
      const watch = service.watch({ threadId, target: { url: `${RUN_URL}/job/5` } });
      assert.deepEqual(yield* watch, { finished: answer });
      assert.deepEqual(yield* watchesOf(threadId), []);

      answer = ciRun();
      const first = yield* watch;
      assert.deepEqual(yield* watch, first);
      assert.lengthOf(yield* watchesOf(threadId), 1);
      assert.lengthOf(yield* service.unwatch({ threadId }), 1);
      assert.deepEqual(yield* watchesOf(threadId), []);

      const refused = yield* Effect.flip(
        service.watch({ threadId, target: { url: "https://github.com/northwind/xcode/pull/7" } }),
      );
      assert.equal(refused._tag, "CiRunWatchTargetError");

      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.settle",
        commandId: CommandId.make("ci-run-service-settle"),
        threadId,
      });
      assert.equal((yield* Effect.flip(watch))._tag, "CiRunWatchFailedError");
    }).pipe(Effect.scoped),
  );

  it.effect("finds watching threads through their index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN SELECT thread_id FROM orchestration_v2_projection_threads WHERE ${CI_RUN_WATCH_CONDITION}`,
      );
      assert.include(
        plan.map((row) => row.detail).join("\n"),
        "xcode_workflow_v2_projection_threads_ci_runs_idx",
      );
      const threadId = yield* createThread("ci-run-live-index");
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const mayBeLive = Effect.map(
        store.listActiveShellIndex(),
        (rows) => rows.find((row) => row.id === threadId)?.mayBeLive,
      );
      assert.isFalse(yield* mayBeLive);
      yield* watchRun(threadId);
      assert.isTrue(yield* mayBeLive);
    }),
  );
});
