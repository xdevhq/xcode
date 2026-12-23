import {
  MessageId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessThreadId,
  HarnessTurnId,
  TurnItemId,
  type OrchestrationV2HarnessThread,
} from "@xcode/contracts";
import * as Adapter from "@xcode/harness-core/server/HarnessAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { CodexHarnessCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as HarnessRegistry from "../harness/HarnessRegistry.ts";
import type { ServerHarness } from "@xcode/contracts";
import * as Registry from "../orchestration-v2/HarnessAdapterRegistry.ts";

export const controlledHarnessId = HarnessInstanceId.make("codex");
export const controlledHarnessModel = "p21-fixture-model";
export const controlledResponse = "Fixture response: the project uses a blue release label.";
const driver = HarnessDriverKind.make("codex");
const capabilities = {
  ...CodexHarnessCapabilities,
  // The in-memory adapter applies each turn's snapshot without mutating shared session state.
  instructionDelivery: { mode: "turn" as const, supportsSessionReplacement: false },
  threads: {
    ...CodexHarnessCapabilities.threads,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
  },
  tools: {
    ...CodexHarnessCapabilities.tools,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
};

export class ControlledHarnessTranscript extends Context.Service<
  ControlledHarnessTranscript,
  {
    readonly turns: Effect.Effect<
      ReadonlyArray<{ readonly threadId: string; readonly runId: string; readonly text: string }>
    >;
  }
>()("xcode/testUtils/upgradeControlledHarnesses/ControlledHarnessTranscript") {}

/** Fixed in-memory replies exercise V2 admission, provider ingestion and terminal outbox effects. */
export const layerControlledHarnesses = Layer.unwrap(
  Effect.sync(() => {
    const turns: Array<{
      readonly threadId: string;
      readonly runId: string;
      readonly text: string;
    }> = [];
    const unsupported = () =>
      Effect.fail(
        new Adapter.HarnessAdapterProtocolError({
          driver,
          detail: "Unsupported by the controlled fixture",
        }),
      );
    const adapter: Adapter.HarnessAdapter["Service"] = {
      instanceId: controlledHarnessId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: Effect.fn("ControlledHarness.openSession")(function* (input) {
        const events = yield* PubSub.unbounded<Adapter.HarnessAdapterEvent>();
        const now = yield* DateTime.now;
        const runtime: Adapter.HarnessAdapterSessionRuntime = {
          instanceId: controlledHarnessId,
          driver,
          harnessSessionId: input.harnessSessionId,
          harnessSession: {
            id: input.harnessSessionId,
            driver,
            harnessInstanceId: controlledHarnessId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? "",
            model: controlledHarnessModel,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromPubSub(events),
          ensureThread: Effect.fn("ControlledHarness.ensureThread")(function* (thread) {
            const createdAt = yield* DateTime.now;
            return {
              id: HarnessThreadId.make(`p21:${thread.threadId}`),
              driver,
              harnessInstanceId: controlledHarnessId,
              harnessSessionId: input.harnessSessionId,
              appThreadId: thread.threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `p21:${thread.threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt,
              updatedAt: createdAt,
            } satisfies OrchestrationV2HarnessThread;
          }),
          resumeThread: ({ harnessThread }) => Effect.succeed(harnessThread),
          injectHistory: () => Effect.succeed(true),
          compactThread: (turn) => runtime.startTurn(turn),
          startTurn: Effect.fn("ControlledHarness.startTurn")(function* (turn) {
            if (turn.instructionSnapshot && turn.onInstructionsApplied)
              yield* turn.onInstructionsApplied(turn.instructionSnapshot);
            turns.push({ threadId: turn.threadId, runId: turn.runId, text: turn.message.text });
            const at = yield* DateTime.now;
            const harnessTurnId = HarnessTurnId.make(`p21:${turn.runId}`);
            const emitted: ReadonlyArray<Adapter.HarnessAdapterEvent> = [
              {
                type: "harness_turn.updated",
                driver,
                harnessTurn: {
                  id: harnessTurnId,
                  harnessThreadId: turn.harnessThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: { driver, nativeId: `p21:${turn.runId}`, strength: "strong" },
                  ordinal: turn.runOrdinal,
                  status: "completed",
                  startedAt: at,
                  completedAt: at,
                },
              },
              {
                type: "message.updated",
                driver,
                message: {
                  id: MessageId.make(`p21-message:${turn.runId}`),
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  createdBy: "agent",
                  creationSource: "harness",
                  role: "assistant",
                  text: controlledResponse,
                  attachments: [],
                  streaming: false,
                  createdAt: at,
                  updatedAt: at,
                },
              },
              {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(`p21-item:${turn.runId}`),
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  harnessThreadId: turn.harnessThread.id,
                  harnessTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turn.runOrdinal * 100 + 1,
                  status: "completed",
                  title: null,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                  type: "assistant_message",
                  messageId: MessageId.make(`p21-message:${turn.runId}`),
                  text: controlledResponse,
                  streaming: false,
                },
              },
              {
                type: "turn.terminal",
                driver,
                harnessThreadId: turn.harnessThread.id,
                harnessTurnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ];
            for (const event of emitted) yield* PubSub.publish(events, event);
          }),
          steerTurn: unsupported,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: unsupported,
          readThreadSnapshot: unsupported,
          rollbackThread: unsupported,
          forkThread: unsupported,
        };
        return runtime;
      }),
    };
    const visible: ReadonlyArray<ServerHarness> = [
      {
        instanceId: controlledHarnessId,
        driver,
        displayName: "P21 fixture provider",
        enabled: true,
        installed: true,
        version: "fixture",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          {
            slug: controlledHarnessModel,
            name: "Fixture model",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
        supportsTextGeneration: true,
        continuation: { groupKey: "p21-fixture" },
      },
    ];
    return Layer.mergeAll(
      Registry.layerSingle(adapter),
      Layer.succeed(
        HarnessRegistry.HarnessRegistry,
        HarnessRegistry.HarnessRegistry.of({
          getHarnesses: Effect.succeed(visible),
          preloadAdapter: () => Effect.void,
          prepareUpdate: () => Effect.void,
          rescanWorkspace: () => Effect.void,
          refresh: Effect.fn("HarnessRegistry.HarnessRegistry.refresh")(() =>
            Effect.succeed(visible),
          ),
          refreshInstance: Effect.fn("HarnessRegistry.HarnessRegistry.refreshInstance")(() =>
            Effect.succeed(visible),
          ),
          rebuildMissingAndRefresh: Effect.succeed(visible),
          reloadSecretsAndRefresh: Effect.fn(
            "HarnessRegistry.HarnessRegistry.reloadSecretsAndRefresh",
          )(() => Effect.succeed(visible)),
          applySecretAndRefresh: Effect.fn("HarnessRegistry.HarnessRegistry.applySecretAndRefresh")(
            () => Effect.die("Fixture provider secrets are disabled"),
          ),
          refreshAfterUpdate: Effect.fn("HarnessRegistry.HarnessRegistry.refreshAfterUpdate")(() =>
            Effect.succeed(visible),
          ),
          refreshWorkspaceSnapshot: Effect.fn(
            "HarnessRegistry.HarnessRegistry.refreshWorkspaceSnapshot",
          )(() => Effect.succeed(visible)),
          invalidateModelCaches: Effect.fn("HarnessRegistry.HarnessRegistry.invalidateModelCaches")(
            () => Effect.void,
          ),
          refreshModelCatalog: Effect.void,
          runtimeModeLimits: Effect.fn("HarnessRegistry.HarnessRegistry.runtimeModeLimits")(() =>
            Effect.succeed([]),
          ),
          refreshUsageLimits: Effect.fn("HarnessRegistry.HarnessRegistry.refreshUsageLimits")(
            () => Effect.void,
          ),
          getHarnessMaintenanceCapabilitiesForInstance: Effect.fn(
            "HarnessRegistry.HarnessRegistry.getHarnessMaintenanceCapabilitiesForInstance",
          )(() => Effect.die("Fixture provider maintenance is disabled")),
          setHarnessMaintenanceActionState: Effect.fn(
            "HarnessRegistry.HarnessRegistry.setHarnessMaintenanceActionState",
          )(() => Effect.succeed(visible)),
          streamChanges: Stream.empty,
        }),
      ),
      Layer.succeed(
        ControlledHarnessTranscript,
        ControlledHarnessTranscript.of({ turns: Effect.sync(() => [...turns]) }),
      ),
    );
  }),
);
