import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessThreadId,
  HarnessTurnId,
  HarnessSessionId,
  ThreadId,
  type OrchestrationV2InstructionSnapshot,
  type OrchestrationV2Command,
  type OrchestrationV2HarnessCapabilities,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as InstructionDelivery from "./InstructionDelivery.ts";
import { SkillCatalogService } from "../skills/SkillCatalogService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as Orchestrator from "./Orchestrator.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { seedOwnedThreadWork } from "../../testkit/OwnedRunTestkit.ts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import { CodexHarnessCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as HarnessAdapterRegistry from "./HarnessAdapterRegistry.ts";
import { layerWithRegistry } from "../../testkit/HarnessReplayHarness.ts";
import { runOrchestratorV2Scenario } from "../../testkit/OrchestratorScenario.ts";
import { checkpointWorkspace } from "@xcode/harness-testing/replayWorkspace";

const harnesses = [
  "codex",
  "claudeAgent",
  "opencode",
  "opencode2",
  "pi",
  "cursor",
  "grok",
  "muse",
  "acp",
  "antigravity",
] as const;

const fallbackCapabilities: OrchestrationV2HarnessCapabilities = {
  ...CodexHarnessCapabilities,
  instructionDelivery: { mode: "unsupported", supportsSessionReplacement: false },
  tools: {
    ...CodexHarnessCapabilities.tools,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  context: {
    ...CodexHarnessCapabilities.context,
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
  },
};

function makeFallbackAdapter(
  driverName: string,
  captured: Ref.Ref<ReadonlyArray<HarnessAdapter.HarnessAdapterTurnInput>>,
  options?: {
    readonly capabilities: OrchestrationV2HarnessCapabilities;
    readonly acknowledge: boolean;
    readonly getterReads: Ref.Ref<number>;
  },
) {
  const driver = HarnessDriverKind.make(driverName);
  const instanceId = HarnessInstanceId.make(driverName);
  const unused = () => Effect.die("Unexpected native operation in fallback chat");
  const capabilities = options?.capabilities ?? fallbackCapabilities;
  return HarnessAdapter.HarnessAdapter.of({
    driver,
    instanceId,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<HarnessAdapter.HarnessAdapterEvent>();
        const now = yield* DateTime.now;
        return {
          driver,
          instanceId,
          harnessSessionId: input.harnessSessionId,
          harnessSession: {
            id: input.harnessSessionId,
            driver,
            harnessInstanceId: instanceId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            model: input.modelSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromPubSub(events),
          ...(options === undefined
            ? {}
            : {
                getAppliedInstructions: () =>
                  Ref.update(options.getterReads, (count) => count + 1).pipe(
                    Effect.as(input.instructionSnapshot),
                  ),
              }),
          ensureThread: (threadInput) =>
            Effect.succeed({
              id: HarnessThreadId.make(`native:${threadInput.threadId}`),
              driver,
              harnessInstanceId: instanceId,
              harnessSessionId: input.harnessSessionId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${threadInput.threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ harnessThread }) => Effect.succeed(harnessThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              yield* Ref.update(captured, (turns) => [...turns, turn]);
              if (
                options?.acknowledge &&
                turn.instructionSnapshot !== undefined &&
                turn.onInstructionsApplied !== undefined
              ) {
                yield* turn.onInstructionsApplied(turn.instructionSnapshot);
              }
              const completedAt = yield* DateTime.now;
              const harnessTurnId = HarnessTurnId.make(`turn:${turn.runId}`);
              yield* PubSub.publish(events, {
                type: "harness_turn.updated",
                driver,
                harnessTurn: {
                  id: harnessTurnId,
                  harnessThreadId: turn.harnessThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: { driver, nativeId: `turn:${turn.runId}`, strength: "strong" },
                  ordinal: turn.runOrdinal,
                  status: "completed",
                  startedAt: completedAt,
                  completedAt,
                },
              });
              yield* PubSub.publish(events, {
                type: "turn.terminal",
                driver,
                harnessThreadId: turn.harnessThread.id,
                harnessTurnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
          steerTurn: unused,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: unused,
          readThreadSnapshot: unused,
          rollbackThread: unused,
          forkThread: unused,
        } satisfies HarnessAdapter.HarnessAdapterSessionRuntime;
      }),
  });
}

it.effect.each(harnesses)(
  "%s keeps ordinary chat working without instruction, context, tool bridge, or usage support",
  (harness) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`managed-fallback-${harness}`);
      const captured = yield* Ref.make<ReadonlyArray<HarnessAdapter.HarnessAdapterTurnInput>>([]);
      const adapter = makeFallbackAdapter(harness, captured);
      const instanceId = HarnessInstanceId.make(harness);
      const modelSelection = { instanceId, model: "test-model" };
      const threadId = ThreadId.make(`fallback:${harness}`);
      const commands: ReadonlyArray<OrchestrationV2Command> = [
        {
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project"),
          createdBy: "user",
          creationSource: "web",
          title: "Ordinary chat",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
        ...[1, 2].map((ordinal): OrchestrationV2Command => ({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${ordinal}`),
          threadId,
          messageId: MessageId.make(`message:${ordinal}`),
          createdBy: "user",
          creationSource: "web",
          text: `ordinary ${ordinal}`,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        })),
      ];
      const result = yield* runOrchestratorV2Scenario({
        name: `fallback-${harness}`,
        commands,
        steps: commands.flatMap((command) => [
          { type: "dispatch" as const, command },
          ...(command.type === "message.dispatch"
            ? [{ type: "await_thread_idle" as const, threadId }]
            : []),
        ]),
      }).pipe(
        Effect.provide(
          layerWithRegistry(
            {
              name: `fallback-${harness}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            HarnessAdapterRegistry.layerSingle(adapter),
          ),
        ),
      );
      const projection = result.projections.get(threadId)!;
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed", "completed"],
      );
      assert.deepEqual(
        (yield* Ref.get(captured)).map((turn) => turn.message.text),
        ["ordinary 1", "ordinary 2"],
      );
      assert.isTrue(
        (yield* Ref.get(captured)).every((turn) => turn.instructionSnapshot === undefined),
      );
      assert.isTrue(projection.runs.every((run) => run.effectiveInstructions === undefined));
      assert.isTrue(
        projection.harnessSessions.every((session) => session.effectiveInstructions === undefined),
      );
      assert.isTrue(projection.harnessThreads.every((thread) => thread.contextUsage == null));
    }).pipe(Effect.scoped),
);

const revisionA: OrchestrationV2InstructionSnapshot = {
  configurationHash: "config-a",
  resourceRevision: "resources-a",
  memoryEpoch: 0,
  roleInstructions: "Read only the assigned project",
  toolIds: ["read"],
  skillIds: ["research"],
};
const revisionB: OrchestrationV2InstructionSnapshot = {
  ...revisionA,
  configurationHash: "config-b",
  resourceRevision: "resources-b",
  roleInstructions: "Read the changed assignment",
};

it.effect.each([false, true])(
  "keeps exact historical receipts without changing a successor runtime=%s",
  (replaceRuntime) =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<HarnessAdapter.HarnessAdapterTurnInput>>([]);
      const adapter = makeFallbackAdapter("test-receipts", captured);
      const cwd = yield* checkpointWorkspace("instruction-receipts");
      const database = SqlitePersistence.layerMemory;
      const notifications = yield* Ref.make(0);
      const catalog = Layer.mock(SkillCatalogService, {
        notifyApplicationChanged: () => Ref.update(notifications, (count) => count + 1),
      });
      const services = layerWithRegistry(
        {
          name: "instruction-receipts",
          runtimePolicyOverride: {
            cwd,
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
          },
        },
        HarnessAdapterRegistry.layerSingle(adapter),
        { databaseLayer: database },
      ).pipe(Layer.provideMerge(catalog));
      const deliveryLayer = InstructionDelivery.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            services,
            database,
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
            ProjectionStore.layer.pipe(
              Layer.provide(Layer.merge(database, NodeCrypto.layerDigest)),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const threadId = ThreadId.make("receipt-thread");
        const modelSelection = { instanceId: adapter.instanceId, model: "test-model" };
        const commands: ReadonlyArray<OrchestrationV2Command> = [
          {
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("receipt-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Receipt history",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
          ...[1, 2].map((ordinal): OrchestrationV2Command => ({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${ordinal}`),
            threadId,
            messageId: MessageId.make(`message:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text: `ordinary ${ordinal}`,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
          })),
        ];
        yield* runOrchestratorV2Scenario({
          name: "receipt-history",
          commands,
          steps: commands.flatMap((command) => [
            { type: "dispatch" as const, command },
            ...(command.type === "message.dispatch"
              ? [{ type: "await_thread_idle" as const, threadId }]
              : []),
          ]),
        });
        const [first, second] = yield* Ref.get(captured);
        assert.isDefined(first);
        assert.isDefined(second);
        const delivery = yield* InstructionDelivery.InstructionDelivery;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sessionBefore = (yield* store.getThreadRecords(threadId, ["harnessSessions"]))
          .harnessSessions[0]!;
        const target = (
          turn: HarnessAdapter.HarnessAdapterTurnInput,
          snapshot: OrchestrationV2InstructionSnapshot,
        ): InstructionDelivery.InstructionTarget => ({
          threadId,
          runId: turn.runId,
          runAttemptId: turn.attemptId,
          harnessThreadId: turn.harnessThread.id,
          harnessSessionId: turn.harnessThread.harnessSessionId!,
          runOrdinal: turn.runOrdinal,
          ...(sessionBefore.instructionRuntimeId === undefined
            ? {}
            : { runtimeId: sessionBefore.instructionRuntimeId }),
          snapshot,
        });
        const old = target(first!, revisionA);
        const current = target(second!, revisionB);
        yield* delivery.prepare(old);
        yield* delivery.prepare(current);
        assert.deepEqual(yield* delivery.query({ runAttemptId: old.runAttemptId }), {
          state: "pending",
          requested: revisionA,
          applied: undefined,
        });
        for (const mismatch of [
          { ...revisionA, configurationHash: "wrong" },
          { ...revisionA, resourceRevision: "wrong" },
          { ...revisionA, memoryEpoch: 1 },
          { ...revisionA, roleInstructions: "wrong" },
          { ...revisionA, toolIds: ["write"] },
          { ...revisionA, skillIds: [] },
        ])
          yield* delivery.recordApplied(old, mismatch);
        assert.equal((yield* delivery.query({ runAttemptId: old.runAttemptId }))?.state, "pending");
        assert.equal(yield* Ref.get(notifications), 2);
        if (replaceRuntime) {
          const occurredAt = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            advanceHarnessSessionRuntime: current.harnessSessionId,
            events: [
              {
                id: EventId.make("replacement-runtime"),
                type: "harness-session.attached",
                threadId,
                occurredAt,
                payload: {
                  ...sessionBefore,
                  instructionRuntimeId: "successor-runtime",
                  effectiveInstructions: {
                    configurationHash: "config-successor",
                    resourceRevision: "resources-successor",
                    memoryEpoch: 0,
                  },
                },
              },
            ],
          });
        }
        yield* delivery.recordApplied(current, revisionB);
        assert.deepEqual(yield* delivery.query({ runAttemptId: current.runAttemptId }), {
          state: "applied",
          requested: revisionB,
          applied: revisionB,
        });
        yield* delivery.recordApplied(
          { ...old, harnessSessionId: HarnessSessionId.make("wrong-session") },
          revisionA,
        );
        assert.equal((yield* delivery.query({ runAttemptId: old.runAttemptId }))?.state, "pending");
        assert.equal(yield* Ref.get(notifications), 3);
        yield* delivery.recordApplied(old, revisionA);
        assert.equal(yield* Ref.get(notifications), 4);
        assert.deepEqual(yield* delivery.query({ runAttemptId: old.runAttemptId }), {
          state: "applied",
          requested: revisionA,
          applied: revisionA,
        });
        const projection = yield* store.getThreadRecords(threadId, ["runs", "harnessSessions"]);
        assert.deepEqual(
          projection.runs.map((run) => run.effectiveInstructions),
          [
            { configurationHash: "config-a", resourceRevision: "resources-a", memoryEpoch: 0 },
            { configurationHash: "config-b", resourceRevision: "resources-b", memoryEpoch: 0 },
          ],
        );
        assert.deepEqual(projection.harnessSessions.at(-1)?.effectiveInstructions, {
          configurationHash: replaceRuntime ? "config-successor" : "config-b",
          resourceRevision: replaceRuntime ? "resources-successor" : "resources-b",
          memoryEpoch: 0,
        });
        const restored = yield* InstructionDelivery.InstructionDelivery.pipe(
          Effect.provide(Layer.fresh(InstructionDelivery.layer)),
        );
        const latestTarget = { threadId, harnessThread: second!.harnessThread };
        const latestProof = {
          nativeThreadId: second!.harnessThread.nativeThreadRef!.nativeId,
          nativeTurnId: `turn:${second!.runId}`,
          snapshot: revisionB,
        };
        assert.deepEqual(yield* restored.latestApplied(latestTarget), latestProof);
        const sql = yield* SqlClient.SqlClient;
        // A newer projected turn the provider never named is skipped, not treated as unreceipted.
        yield* sql`INSERT INTO orchestration_v2_projection_harness_turns
          SELECT 'unnamed-later-turn', thread_id, harness_thread_id, node_id, NULL, ordinal + 1,
            status, started_at, completed_at, json_remove(payload_json, '$.nativeTurnRef')
          FROM orchestration_v2_projection_harness_turns
          WHERE harness_thread_id=${second!.harnessThread.id}
          ORDER BY ordinal DESC LIMIT 1`;
        assert.deepEqual(yield* restored.latestApplied(latestTarget), latestProof);
        assert.isUndefined(
          yield* restored.latestApplied({
            ...latestTarget,
            threadId: ThreadId.make("another-thread"),
          }),
        );
        assert.isUndefined(
          yield* restored.latestApplied({
            ...latestTarget,
            harnessThread: {
              ...second!.harnessThread,
              nativeThreadRef: {
                ...second!.harnessThread.nativeThreadRef!,
                nativeId: "another-native-thread",
              },
            },
          }),
        );
        assert.isUndefined(
          yield* restored.latestApplied({
            ...latestTarget,
            harnessThread: {
              ...second!.harnessThread,
              harnessInstanceId: HarnessInstanceId.make("another-instance"),
            },
          }),
        );
        yield* sql`UPDATE xcode_workflow_v2_instruction_deliveries
          SET applied_snapshot_json=NULL,state='pending' WHERE run_attempt_id=${current.runAttemptId}`;
        assert.isUndefined(yield* restored.latestApplied(latestTarget));
        // A latest native turn with no receipt at all does not fall back to the older one.
        yield* sql`DELETE FROM xcode_workflow_v2_instruction_deliveries
          WHERE run_attempt_id=${current.runAttemptId}`;
        assert.isUndefined(yield* restored.latestApplied(latestTarget));
      }).pipe(Effect.provide(deliveryLayer));
    }).pipe(Effect.scoped),
);

it.each([
  ["session", true, false, "replace"],
  ["session", false, false, "blocked"],
  ["session", true, true, "blocked"],
  ["turn", false, false, "per-turn"],
  ["turn", false, true, "per-turn"],
  ["unsupported", false, false, "blocked"],
] as const)(
  "%s delivery with replacement=%s shared=%s handles a changed assignment as %s",
  (mode, supportsSessionReplacement, sessionHasOtherThreads, expected) => {
    const capabilities = {
      ...fallbackCapabilities,
      instructionDelivery: { mode, supportsSessionReplacement },
    };
    for (const requestedSnapshot of [revisionB, undefined]) {
      assert.equal(
        InstructionDelivery.instructionDeliveryDecision({
          capabilities,
          previousSnapshot: revisionA,
          requestedSnapshot,
          sessionHasOtherThreads,
        }),
        expected,
      );
    }
  },
);

it("requires replacement even when only resource selection or epoch changes on a session", () => {
  for (const requestedSnapshot of [
    { ...revisionA, toolIds: ["write"] },
    { ...revisionA, skillIds: [] },
    { ...revisionA, memoryEpoch: 1 },
    { ...revisionA, resourceRevision: "new-resources" },
    { ...revisionA, roleInstructions: "Changed role with the same configuration hash" },
  ]) {
    assert.equal(
      InstructionDelivery.instructionDeliveryDecision({
        capabilities: CodexHarnessCapabilities,
        previousSnapshot: revisionA,
        requestedSnapshot,
        sessionHasOtherThreads: false,
      }),
      "replace",
    );
  }
});

it.effect.each([true, false])(
  "managed core start records actual callback=%s and ignores a cached getter for native slash",
  (acknowledge) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`managed-native-${acknowledge}`);
      const captured = yield* Ref.make<ReadonlyArray<HarnessAdapter.HarnessAdapterTurnInput>>([]);
      const getterReads = yield* Ref.make(0);
      const adapter = makeFallbackAdapter("managed-native", captured, {
        capabilities: {
          ...fallbackCapabilities,
          instructionDelivery: { mode: "turn", supportsSessionReplacement: false },
        },
        acknowledge,
        getterReads,
      });
      const database = SqlitePersistence.layerMemory;
      const services = layerWithRegistry(
        {
          name: `managed-native-${acknowledge}`,
          runtimePolicyOverride: {
            cwd,
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
          },
        },
        HarnessAdapterRegistry.layerSingle(adapter),
        { databaseLayer: database, runEffectWorker: false },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projects = yield* ProjectStore.ProjectStoreV2;
        const delivery = yield* InstructionDelivery.InstructionDelivery;
        const threadId = ThreadId.make(`managed-native:${acknowledge}`);
        const projectId = ProjectId.make(`managed-native-project:${acknowledge}`);
        const modelSelection = { instanceId: adapter.instanceId, model: "test-model" };
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* projects.apply({
          sequence: 0,
          eventId: EventId.make("seed-project"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Managed",
            workspaceRoot: cwd,
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Managed",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* seedOwnedThreadWork({ projectId, threadId, modelSelection, now });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:prepared`),
          threadId,
          messageId: MessageId.make(`${threadId}:prepared`),
          createdBy: "user",
          creationSource: "web",
          text: acknowledge ? "Read the assigned project" : "/status",
          attachments: [],
          dispatchMode: { type: "defer_start" },
        });
        const prepared = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`${threadId}:release`),
          threadId,
          runId: prepared.id,
        });
        yield* worker.drain();
        const turns = yield* Ref.get(captured);
        assert.lengthOf(turns, 1);
        const turn = turns[0]!;
        assert.equal(turn.instructionSnapshot?.roleInstructions, "Read the code");
        assert.deepEqual(turn.instructionSnapshot?.toolIds, ["read"]);
        const receipt = yield* delivery.query({ runAttemptId: turn.attemptId });
        assert.equal(receipt?.state, acknowledge ? "applied" : "pending");
        assert.equal(yield* Ref.get(getterReads), 0);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs[0]!;
        if (acknowledge) {
          assert.deepEqual(run.effectiveInstructions, {
            configurationHash: turn.instructionSnapshot!.configurationHash,
            resourceRevision: turn.instructionSnapshot!.resourceRevision,
            memoryEpoch: 0,
          });
        } else {
          assert.isUndefined(run.effectiveInstructions);
          assert.isUndefined(projection.harnessSessions[0]?.effectiveInstructions);
        }
      }).pipe(
        Effect.provide(
          InstructionDelivery.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                services,
                database,
                IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
                ProjectionStore.layer.pipe(
                  Layer.provide(Layer.merge(database, NodeCrypto.layerDigest)),
                ),
                ProjectStore.layer.pipe(Layer.provide(database)),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);
