import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@xcode/shared/HostProcess";
import {
  EventId,
  McpServerId,
  AuthSessionId,
  MessageId,
  NodeId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  HarnessTurnId,
  RunAttemptId,
  RunId,
  type OrchestrationV2ServerCommand,
  SecretProviderId,
  SecretProviderKind,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@xcode/contracts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import { defineSecretProviderDriver } from "@xcode/secret-provider-core/server/driver";
import * as SecretResolver from "@xcode/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@xcode/secret-provider-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as HarnessReplayHarness from "../../testkit/HarnessReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexHarnessCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HarnessAdapterRegistry from "../orchestration-v2/HarnessAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as HarnessSecretInputs from "@xcode/harness-core/server/HarnessSecretInputs";
import * as SqlClient from "effect/sql/SqlClient";
import * as RunAdmission from "../orchestration-v2/RunAdmission.ts";
import * as ProjectWorkRunAdmission from "../projectWork/ProjectWorkRunAdmission.ts";
import * as Redacted from "effect/Redacted";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");
const instanceId = HarnessInstanceId.make("codex");
const driver = HarnessDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const harnessSessionId = HarnessSessionId.make("session-1");
const harnessThreadId = HarnessThreadId.make("harness-thread-1");
const runId = RunId.make("run-1");
const rootNodeId = NodeId.make("node-root");
const attemptId = RunAttemptId.make("attempt-1");
const harnessTurnId = HarnessTurnId.make("harness-turn-1");

const stubAdapter: HarnessAdapter.HarnessAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexHarnessCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("SecretRequests.test does not open provider sessions"),
};

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const secretDriver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [secretDriver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

const readStoredEntries = (fs: FileSystem.FileSystem, path: Path.Path, secretsDir: string) =>
  Effect.gen(function* () {
    if (!(yield* fs.exists(secretsDir))) return [];
    const entries = yield* fs.readDirectory(secretsDir);
    const out: Array<readonly [string, string]> = [];
    for (const file of entries) {
      if (!file.endsWith(".bin") || file === "secret-request-salt.bin") continue;
      const bytes = yield* fs.readFile(path.join(secretsDir, file));
      out.push([file.slice(0, -".bin".length), new TextDecoder().decode(bytes)]);
    }
    return out;
  });

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly storedValues: Effect.Effect<ReadonlyArray<string>>;
    readonly storedNames: Effect.Effect<ReadonlyArray<string>>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{
      readonly name: string;
      readonly label: string;
      readonly optional?: boolean;
    }>;
    readonly directory?: string;
    readonly runStatus?: "running" | "completed";
    readonly failedRecords?: number;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const secretsDir =
      options.directory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "secret-store-test-" }));
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let failedRecords = options.failedRecords ?? 0;
    const requestThreadId = options.threadId ?? threadId;

    const layerServerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, secretsDir })),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "secret-requests-test-" })),
    );

    const layerDb = SqlitePersistence.layerMemory;
    const layerSettings = ServerSettings.layerTest();
    const layerProjection = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(layerDb),
    );
    const layerCore = HarnessReplayHarness.layerWithRegistry(
      { name: "secret-requests" },
      HarnessAdapterRegistry.layerFromAdapters([stubAdapter]),
      { databaseLayer: layerDb, runEffectWorker: false },
    );
    const layerRealThreads = ThreadManagementService.layer.pipe(
      Layer.provideMerge(layerCore),
      Layer.provide(
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
      ),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
      Layer.provideMerge(layerSettings),
    );
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          dispatch: (command) => {
            if (command.type === "secret_request.record" && failedRecords > 0) {
              failedRecords -= 1;
              return Effect.fail(
                new Orchestrator.OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: new Error("orchestrator unavailable"),
                }),
              );
            }
            dispatched.push(command);
            return real.dispatch(command);
          },
        }),
      ),
    ).pipe(Layer.provide(layerRealThreads));

    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerDeps = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      HarnessSecretInputs.layer,
      Layer.mock(RunAdmission.RunAdmission)({
        check: () => Effect.succeed({ _tag: "ordinary" }),
      }),
      options.resolver ?? fakeVault().layer,
      layerSecretStore,
      layerCore,
      layerProjection,
      layerThreads,
    );
    const layerAll = SecretRequests.layer.pipe(Layer.provideMerge(layerDeps));

    return yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runStatus = options.runStatus ?? "running";
      yield* projections.apply({
        id: EventId.make("seed:thread"),
        type: "thread.created",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: requestThreadId,
          projectId,
          title: "Secret request thread",
          harnessInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          activeHarnessThreadId: harnessThreadId,
          lineage: {
            rootThreadId: requestThreadId,
            parentThreadId: null,
            relationshipToParent: null,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:harness-session"),
        type: "harness-session.attached",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: harnessSessionId,
          driver,
          harnessInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexHarnessCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:harness-thread"),
        type: "harness-thread.updated",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: harnessThreadId,
          driver,
          harnessInstanceId: instanceId,
          harnessSessionId,
          appThreadId: requestThreadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:run"),
        type: "run.created",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: requestThreadId,
          ordinal: 1,
          harnessInstanceId: instanceId,
          modelSelection,
          harnessThreadId,
          userMessageId: MessageId.make("message-1"),
          rootNodeId,
          activeAttemptId: attemptId,
          status: runStatus,
          requestedAt: now,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:node"),
        type: "node.updated",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId: requestThreadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: runStatus,
          countsForRun: true,
          harnessThreadId,
          harnessTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:attempt"),
        type: "run-attempt.created",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          harnessInstanceId: instanceId,
          harnessThreadId,
          harnessTurnId,
          reason: "initial",
          status: runStatus,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:turn"),
        type: "harness-turn.updated",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: harnessTurnId,
          harnessThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver, nativeId: "turn-1", strength: "strong" },
          ordinal: 1,
          status: runStatus,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:secret-request"),
        type: "turn-item.updated",
        threadId: requestThreadId,
        runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: turnItemId,
          threadId: requestThreadId,
          runId,
          nodeId: rootNodeId,
          harnessThreadId,
          harnessTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "GitHub token",
          reason: "Used as GH_TOKEN.",
          url: "https://github.com/settings/tokens",
          ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
          ...(options.fields === undefined ? {} : { fields: options.fields }),
          secretStatus: "pending",
        },
      });

      const service = yield* SecretRequests.SecretRequests;
      const storedValues = readStoredEntries(fs, path, secretsDir).pipe(
        Effect.map((entries) => entries.map(([, value]) => value)),
        Effect.orDie,
      );
      const storedNames = readStoredEntries(fs, path, secretsDir).pipe(
        Effect.map((entries) => entries.map(([name]) => name)),
        Effect.orDie,
      );
      return yield* body({ service, storedValues, storedNames, dispatched });
    }).pipe(Effect.provide(layerAll));
  }).pipe(Effect.provide(NodeServices.layer));

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

const firstSecretRecord = (dispatched: ReadonlyArray<OrchestrationV2ServerCommand>) => {
  const [first] = dispatched;
  if (first?.type !== "secret_request.record") {
    return assert.fail("expected a secret_request.record command");
  }
  return first;
};

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, storedValues, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      const record = firstSecretRecord(dispatched);
      assert.include(record, {
        type: "secret_request.record",
        secretStatus: "saved",
        url: "https://github.com/settings/tokens",
      });
      assert.notInclude(Object.values(record).map(String), "ghp_secret");

      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      assert.isFalse((yield* storedValues).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

it.effect("a secret provider reference is read once and saved like a typed value", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "reference",
          reference: { provider: vault, reference: "fake://github/token" },
        },
      });
      assert.include(firstSecretRecord(dispatched), { secretStatus: "saved" });
      assert.notInclude(JSON.stringify(dispatched), "fake://");
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
    }),
  ),
);

it.effect(
  "an unreadable reference leaves the request pending, and a retry after unlocking works",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const reference = { provider: vault, reference: "fake://github/token" };
          const locked = yield* service
            .answer({ threadId, turnItemId, answer: { type: "reference", reference } })
            .pipe(Effect.flip);
          assert.equal(locked.reason, "reference_unreadable");
          assert.include(locked.message, '"Vault"');
          assert.deepEqual(dispatched, []);
          assert.deepEqual(yield* storedValues, []);

          state.unlocked = true;
          yield* service.answer({ threadId, turnItemId, answer: { type: "reference", reference } });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
        }),
      { resolver: layer },
    );
  },
);

it.effect(
  "a pasted secret can be read through a reference, and a locked provider writes nothing",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const input = {
              threadId,
              requestNamespace: "composer",
              requestKey: "key-1",
              reference: { provider: vault, reference: "fake://github/token" },
            };
            const locked = yield* service.savePasted(input).pipe(Effect.flip);
            assert.equal(locked.reason, "reference_unreadable");
            assert.isFalse(yield* fs.exists(`${directory}/files`));

            state.unlocked = true;
            const file = yield* service.savePasted(input);
            assert.equal(yield* fs.readFileString(file), "ghp_from_vault");
          }),
        { directory, resolver: layer },
      );
    }).pipe(Effect.provide(NodeServices.layer));
  },
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, storedValues, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(yield* storedValues, []);
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(yield* storedValues, []);
    }),
  ),
);

it.effect("traces and counts a saved answer without ever recording the value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "xcode_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, storedNames }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.isTrue((yield* storedNames).every((name) => name.length < 100));
        const ref = Option.getOrThrow(
          yield* service.savedRef({ threadId: delegatedThreadId, turnItemId }),
        );
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect("refuses an answer once the agent that asked has stopped", () =>
  withService(
    ({ service, storedValues, dispatched }) =>
      Effect.gen(function* () {
        const late = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.include(late.message, "has stopped");
        assert.deepEqual(yield* storedValues, []);
        assert.equal(dispatched.length, 0);
      }),
    { runStatus: "completed" },
  ),
);

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const file = yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(firstSecretRecord(dispatched), {
            secretStatus: "saved",
            delivery: "file",
          });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(yield* storedValues, []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(yield* service.saveToFile({ threadId, turnItemId }), { file });
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const answer = (values: Record<string, string>) =>
            service.answer({ threadId, turnItemId, answer: { type: "save", values } });
          // An older client answers with one secret; a partial answer is just as wrong.
          for (const wrong of [
            service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
            answer({ email: "qa@acme.dev" }),
            answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
          ]) {
            assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
          }
          assert.deepEqual(yield* storedValues, []);
          // A failed record removes every field's value, not just the first.
          const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.deepEqual(yield* storedValues, []);

          yield* answer({ email: "qa@acme.dev", password: "hunter2" });
          const record = firstSecretRecord(dispatched);
          assert.include(record, { secretStatus: "saved", delivery: "file" });
          assert.deepEqual(record.fields, [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
            { name: "host", label: "Host", optional: true },
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          assert.isTrue("files" in saved);
          const files = "files" in saved ? saved.files : {};
          assert.deepEqual(Object.keys(files), ["email", "password"]);
          assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
          assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
          assert.deepEqual(yield* storedValues, []);
        }),
      {
        delivery: "file",
        directory,
        failedRecords: 1,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
          // Left empty: no value is stored and `files` leaves it out.
          { name: "host", label: "Host", optional: true },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret the card promised to keep from the agent is never written to a file", () =>
  withService(({ service, storedValues }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
      assert.equal(refused.reason, "not_a_file_request");
      assert.isTrue((yield* storedValues).some((value) => value.includes("ghp_secret")));
    }),
  ),
);

it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const file = yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const file = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-1",
            value: pasted,
          });
          assert.equal(path.dirname(file), path.join(directory, "files"));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal(yield* fs.readFileString(file), pasted);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // No card and no stored copy: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(yield* storedValues, []);
          // A retry with the same key gets the same file, unchanged even if the value differs.
          assert.equal(
            yield* service.savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              value: "other",
            }),
            file,
          );
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          const other = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-2",
            value: "x",
          });
          assert.notEqual(other, file);
          const otherSession = yield* service.savePasted({
            threadId,
            requestNamespace: "session-b",
            requestKey: "key-1",
            value: "y",
          });
          assert.notEqual(otherSession, file);
          assert.equal(yield* fs.readFileString(file), pasted);
          // Its name is not a ref to the value.
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }).pipe(Effect.withTracer(tracer)),
      { directory },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const execution: SecretRequests.SecretRequestExecution = {
  runId: RunId.make("run-1"),
  runAttemptId: RunAttemptId.make("attempt-1"),
  nodeId: NodeId.make("node-root"),
  harnessThreadId: HarnessThreadId.make("harness-thread"),
  harnessSessionId: HarnessSessionId.make("native-session"),
};

/** Stubs the thread and the secret store, so a test can change either between two reads. */
const withStubs = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly inputs: HarnessSecretInputs.HarnessSecretInputs["Service"];
  }) => Effect.Effect<A, E>,
  options: {
    readonly beforeRead?: () => Effect.Effect<void>;
    readonly activeAttemptId?: string;
    readonly currentRunId?: string;
    readonly harnessSessionId?: string;
    readonly admissionCheck?: RunAdmission.RunAdmission["Service"]["check"];
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly directory?: string;
    readonly runStatus?: string;
    readonly native?: boolean;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let secretStatus = "pending";
    const requestThreadId = options.threadId ?? threadId;
    const layerDependencies = Layer.mergeAll(
      Layer.mock(RunAdmission.RunAdmission)({
        check: options.admissionCheck ?? (() => Effect.succeed({ _tag: "ordinary" })),
      }),
      NodeCrypto.layer,
      NodeServices.layer,
      HarnessSecretInputs.layer,
      options.resolver ?? fakeVault().layer,
      Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          ...(options.directory === undefined ? {} : { directory: options.directory }),
          get: (name) =>
            Effect.gen(function* () {
              yield* Effect.yieldNow;
              if (options.beforeRead !== undefined) yield* options.beforeRead();
              return Option.fromNullishOr(stored.get(name));
            }),
          set: (name, value) => Effect.sync(() => void stored.set(name, value)),
          create: (name, value) =>
            stored.has(name)
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new PlatformError.PlatformError(
                      new PlatformError.SystemError({
                        _tag: "AlreadyExists",
                        module: "FileSystem",
                        method: "open",
                      }),
                    ),
                  } as never),
                )
              : Effect.sync(() => void stored.set(name, value)),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = stored.get(name);
              if (existing) return existing;
              const value = new Uint8Array(bytes).fill(7);
              stored.set(name, value);
              return value;
            }),
          remove: (name) => Effect.sync(() => void stored.delete(name)),
        }),
      ),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Reads yield like a real store, so two answers can both see a pending card.
        getThreadRecords: () =>
          Effect.yieldNow.pipe(
            Effect.as({
              thread: { projectId },
              runs: [
                {
                  id:
                    (secretStatus === "saved" ? options.currentRunId : undefined) ??
                    execution.runId,
                  status: options.runStatus ?? "running",
                  rootNodeId: execution.nodeId,
                  activeAttemptId:
                    (secretStatus === "saved" ? options.activeAttemptId : undefined) ??
                    execution.runAttemptId,
                  harnessThreadId: execution.harnessThreadId,
                },
              ],
              harnessThreads: [
                {
                  id: execution.harnessThreadId,
                  harnessSessionId:
                    (secretStatus === "saved" ? options.harnessSessionId : undefined) ??
                    execution.harnessSessionId,
                },
              ],
              harnessSessions: [
                {
                  id:
                    (secretStatus === "saved" ? options.harnessSessionId : undefined) ??
                    execution.harnessSessionId,
                  status: "ready",
                },
              ],
              turnItems: [
                {
                  id: turnItemId,
                  threadId: requestThreadId,
                  runId: "run-1",
                  nodeId: "node-root",
                  harnessThreadId: execution.harnessThreadId,
                  nativeItemRef: options.native
                    ? { driver: "omp", nativeId: "secret:prompt", strength: "strong" }
                    : null,
                  type: "secret_request",
                  label: "GitHub token",
                  reason: "Used as GH_TOKEN.",
                  url: "https://github.com/settings/tokens",
                  ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
                  ...(options.fields === undefined ? {} : { fields: options.fields }),
                  secretStatus,
                },
              ],
            } as never),
          ),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            if (command.type === "secret_request.record" && secretStatus === "pending")
              secretStatus = command.secretStatus;
            return {} as never;
          }),
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      const inputs = yield* HarnessSecretInputs.HarnessSecretInputs;
      return yield* body({ service, stored, dispatched, inputs });
    }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provideMerge(layerDependencies))));
  });

const valuesOf = (stored: Map<string, Uint8Array>) =>
  Array.from(stored.entries())
    .filter(([name]) => name !== "secret-request-salt")
    .map(([, bytes]) => new TextDecoder().decode(bytes));

const liveReceiver = (
  owner: Partial<HarnessSecretInputs.HarnessSecretInputOwner> = {},
  accept = true,
) => {
  const answers: Array<HarnessSecretInputs.HarnessSecretInputAnswer> = [];
  const receiver: HarnessSecretInputs.HarnessSecretInputReceiver = {
    owner: { threadId, turnItemId, ...execution, ...owner },
    deliver: (answer) => Effect.sync(() => (answers.push(answer), accept)),
  };
  return { receiver, answers };
};

it.effect("a native prompt's answer goes only to its live prompt and is never kept", () =>
  withStubs(
    ({ service, stored, dispatched, inputs }) =>
      Effect.gen(function* () {
        const { receiver, answers } = liveReceiver();
        yield* inputs.register(receiver);
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.equal(answers.length, 1);
        const delivered = answers[0];
        assert.equal(
          delivered?.type === "save" ? Redacted.value(delivered.secret) : undefined,
          "ghp_secret",
        );
        assert.notInclude(String(delivered?.type === "save" ? delivered.secret : ""), "ghp_");
        assert.deepEqual(valuesOf(stored), []);
        assert.deepEqual(dispatched, []);
        assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
        const again = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(again.reason, "agent_stopped");
        assert.equal(answers.length, 1);

        const declined = liveReceiver();
        yield* inputs.register(declined.receiver);
        yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
        assert.deepEqual(declined.answers, [{ type: "decline" }]);
        assert.deepEqual(valuesOf(stored), []);
        assert.deepEqual(dispatched, []);
      }),
    { native: true },
  ),
);

it.effect.each([
  ["no live prompt", undefined, true],
  ["a closed prompt", {}, false],
  ["an older attempt", { runAttemptId: RunAttemptId.make("attempt-0") }, true],
  ["another provider session", { harnessSessionId: HarnessSessionId.make("other") }, true],
  ["another run", { runId: RunId.make("run-2") }, true],
] as const)("a native answer for %s is dropped, not stored", ([, owner, accept]) =>
  withStubs(
    ({ service, stored, dispatched, inputs }) =>
      Effect.gen(function* () {
        const { receiver, answers } = liveReceiver(owner, accept);
        if (owner !== undefined) yield* inputs.register(receiver);
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "agent_stopped");
        assert.equal(answers.length, accept ? 0 : 1);
        assert.deepEqual(valuesOf(stored), []);
        assert.deepEqual(dispatched, []);
      }),
    { native: true },
  ),
);

it.effect("a native answer is withheld when admission no longer owns the attempt", () =>
  withStubs(
    ({ service, inputs }) =>
      Effect.gen(function* () {
        const { receiver, answers } = liveReceiver();
        yield* inputs.register(receiver);
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "agent_stopped");
        assert.deepEqual(answers, []);
      }),
    { native: true, admissionCheck: () => Effect.succeed({ _tag: "denied" } as never) },
  ),
);

it.effect.each(["archived", "revoked"] as const)(
  "keeps a %s owner's answer recorded without releasing its secret to an agent",
  (reason) =>
    withStubs(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "secret" },
          });
          assert.equal(dispatched.length, 1);
          assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
        }),
      {
        admissionCheck: (input) => {
          assert.equal(input.threadId, threadId);
          assert.equal(input.operation, "continue");
          return Effect.succeed({ _tag: "denied", reason });
        },
      },
    ),
);

it.effect("uses persisted ownership to withhold a secret after the owned thread was archived", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const admission = yield* RunAdmission.RunAdmission;
    const timestamp = "2026-01-01T00:00:00.000Z";
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_harness, runtime_mode, interaction_mode,
      created_at, updated_at, archived_at, payload_json
    ) VALUES (${threadId}, ${projectId}, 'Owned', 'codex', 'full-access', 'default',
      ${timestamp}, ${timestamp}, ${timestamp}, '{}')`;
    const configuration = JSON.stringify({
      harnessInstanceId: "codex",
      model: "model",
      instructionsHash: "hash",
      toolIds: [],
      skillIds: [],
      runtimeVersion: "native",
      maxTokens: 100,
      maxDurationMs: 1000,
      paidFallback: false,
    });
    yield* sql`INSERT INTO xcode_workflow_v2_run_admissions (
      admission_id, project_id, binding_id, root_id, root_task_id, thread_id, run_id, run_attempt_id,
      generation, fence, command_id, phase, depth, writable, root_deadline, expires_at,
      control_id, control_thread_id, snapshot_json, limits_json, parent_admission_id, uncertain
    ) VALUES ('admission', ${projectId}, 'binding', 'root', 'task', ${threadId}, 'run-1', NULL,
      1, 0, 'admitted-command', 'launched', 0, 0, '2099-01-01T00:00:00.000Z',
      '2099-01-01T00:00:00.000Z', NULL, NULL, ${configuration}, '{}', NULL, 0)`;
    yield* withStubs(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "secret" },
          });
          assert.equal(dispatched.length, 1);
          assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
        }),
      { admissionCheck: admission.check },
    );
  }).pipe(
    Effect.provide(
      ProjectWorkRunAdmission.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
  ),
);

it.effect.each([
  { name: "replacement run", currentRunId: "run-2" },
  { name: "replacement attempt", activeAttemptId: "attempt-2" },
  { name: "replacement native session", harnessSessionId: "native-session-2" },
])("withholds a saved request from a $name", (replacement) =>
  withStubs(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({ threadId, turnItemId, answer: { type: "save", secret: "secret" } });
        assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId, execution })));
      }),
    replacement,
  ),
);

it.effect("rechecks authority after a gated secret store read before releasing its ref", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let revoked = false;
    yield* withStubs(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "secret" },
          });
          const pending = yield* service
            .savedRef({ threadId, turnItemId, execution })
            .pipe(Effect.forkChild);
          yield* Deferred.await(reading);
          revoked = true;
          yield* Deferred.succeed(release, undefined);
          assert.isTrue(Option.isNone(yield* Fiber.join(pending)));
        }),
      {
        beforeRead: () =>
          Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
        admissionCheck: (input) => {
          assert.equal(input.runId, execution.runId);
          assert.equal(input.originSessionId, execution.harnessSessionId);
          return Effect.succeed(
            revoked ? { _tag: "denied", reason: "revoked" } : { _tag: "ordinary" },
          );
        },
      },
    );
  }),
);

it.effect(
  "checks the original native session atomically when it changes after the execution read",
  () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let currentSession = execution.harnessSessionId;
      yield* withStubs(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "secret" },
            });
            const pending = yield* service
              .savedRef({ threadId, turnItemId, execution })
              .pipe(Effect.forkChild);
            yield* Deferred.await(checking);
            currentSession = HarnessSessionId.make("replacement-session-same-attempt");
            yield* Deferred.succeed(release, undefined);
            assert.isTrue(Option.isNone(yield* Fiber.join(pending)));
          }),
        {
          admissionCheck: (input) =>
            Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.map((): RunAdmission.AdmissionResult =>
                input.nativeTarget !== undefined &&
                input.nativeTarget.harnessSessionId !== currentSession
                  ? { _tag: "denied", reason: "native-target-stale" }
                  : { _tag: "ordinary" },
              ),
            ),
        },
      );
    }),
);

it.effect.each(["global", "project", "session"] as const)(
  "Settings %s refs require every binding, expire, and are single-use",
  (scope) =>
    withStubs(({ service }) =>
      Effect.gen(function* () {
        const binding = {
          authSessionId: AuthSessionId.make("human"),
          scope,
          scopeId: "owner",
          expectedRevision: 3,
          logicalServerId: McpServerId.make("server"),
        };
        const secret = Redacted.make("private-settings-value");
        const ref = yield* service.prepareCatalog({ ...binding, secret });
        for (const changed of [
          { ...binding, authSessionId: "other" },
          { ...binding, scope: scope === "global" ? ("project" as const) : ("global" as const) },
          { ...binding, scopeId: "other" },
          { ...binding, expectedRevision: 4 },
          { ...binding, logicalServerId: "other" },
        ]) {
          assert.equal(
            (yield* Effect.result(service.consume({ ref, catalogBinding: changed })))._tag,
            "Failure",
          );
        }
        assert.equal((yield* Effect.result(service.consume({ ref, projectId })))._tag, "Failure");
        assert.equal(
          yield* service.consume({ ref, catalogBinding: binding }),
          "private-settings-value",
        );
        assert.equal(
          (yield* Effect.result(service.consume({ ref, catalogBinding: binding })))._tag,
          "Failure",
        );
        const expired = yield* service.prepareCatalog({ ...binding, secret });
        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust(1);
        const result = yield* service
          .consume({ ref: expired, catalogBinding: binding })
          .pipe(Effect.flip);
        assert.equal(result.reason, "ref_expired");
      }),
    ),
);

it.effect.each([
  { name: "replacement run", currentRunId: "run-2" },
  { name: "replacement attempt", activeAttemptId: "attempt-2" },
  { name: "replacement native session", harnessSessionId: "native-session-2" },
])("withholds a saved file request from a $name", (replacement) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-owner-test-" });
    yield* withStubs(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "secret" },
          });
          const refused = yield* service
            .saveToFile({ threadId, turnItemId, execution })
            .pipe(Effect.flip);
          assert.equal(refused.reason, "agent_stopped");
          assert.isFalse(yield* fs.exists(`${directory}/files`));
        }),
      { ...replacement, directory, delivery: "file" },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
