import {
  makeCopilotSubagentRouting,
  normalizeDevinSessionUpdate,
} from "@xcode/harness-acp-registry/testing";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DocumentText from "../../harness/DocumentText.ts";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2InstructionSnapshot,
  type OrchestrationV2HarnessFailure,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  ThreadId,
} from "@xcode/contracts";
import { resolveSelfInvocation } from "@xcode/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as TestHarnessHost from "@xcode/harness-testing/TestHarnessHost";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as AcpSessionRuntime from "@xcode/harness-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import { makeTurnInput } from "./AcpAdapter.testkit.ts";
import {
  AcpHarnessCapabilities,
  acpScopedNativeId,
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@xcode/harness-acp/server/adapter";

const layerHost = TestHarnessHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
  NodeCrypto.layerSecureRandom,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
  McpHarnessSessions.layer,
  layerHost,
);

const mockAgentScript = Path.Path.pipe(
  Effect.flatMap((path) =>
    path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)),
  ),
);

const ACP_TEST_DRIVER = HarnessDriverKind.make("acp-test");

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function makeMockRuntime(input: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((runtimeOrdinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  readonly ownDescendantProcessGroups?: boolean;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly wrapCancel?: (
    cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly wrapOutgoingResponse?: (
    onOutgoingResponse: NonNullable<AcpAdapterRuntimeInput["onOutgoingResponse"]>,
  ) => NonNullable<AcpAdapterRuntimeInput["onOutgoingResponse"]>;
  readonly wrapRuntime?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimeOrdinal: number,
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"];
}): AcpAdapterFlavor["makeRuntime"] {
  let runtimeOrdinal = 0;
  return (runtimeInput) =>
    Effect.gen(function* () {
      runtimeOrdinal += 1;
      const protocolEvents = input.protocolEvents;
      const protocolLogging =
        protocolEvents === undefined
          ? runtimeInput.protocolLogging
          : {
              ...runtimeInput.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(protocolEvents, event).pipe(
                  Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.ownDetachedProcessGroup === undefined
            ? {}
            : { ownDetachedProcessGroup: input.ownDetachedProcessGroup }),
          ...(input.ownDescendantProcessGroups === undefined
            ? {}
            : { ownDescendantProcessGroups: input.ownDescendantProcessGroups }),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.processGroupTerminationGrace === undefined
            ? {}
            : { processGroupTerminationGrace: input.processGroupTerminationGrace }),
          protocolLogging,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: runtimeInput.cwd,
            env: {
              XCODEAPP_ACP_SESSION_LIFECYCLE: "1",
              ...(typeof input.environment === "function"
                ? input.environment(runtimeOrdinal)
                : input.environment),
            },
          },
          authMethodId: "test",
          ...(input.wrapOutgoingResponse === undefined ||
          runtimeInput.onOutgoingResponse === undefined
            ? {}
            : {
                onOutgoingResponse: input.wrapOutgoingResponse(runtimeInput.onOutgoingResponse),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const wrapped = {
        ...runtime,
        ...(input.wrapCancel === undefined ? {} : { cancel: input.wrapCancel(runtime.cancel) }),
      };
      return input.wrapRuntime?.(wrapped, runtimeOrdinal) ?? wrapped;
    });
}

function rawProtocolMethod(event: EffectAcpProtocol.AcpProtocolLogEvent): string | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      const method = (decoded as { readonly method?: unknown }).method;
      if (typeof method === "string") return method;
    }
  }
  return undefined;
}

function rawProtocolRequest(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): { readonly method?: unknown; readonly params?: unknown } | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      return decoded;
    }
  }
  return undefined;
}

function rawProtocolRequestParam(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
  key: string,
): unknown {
  const params = rawProtocolRequest(event)?.params;
  return typeof params === "object" && params !== null ? Reflect.get(params, key) : undefined;
}

function rawProtocolPromptTextBlocks(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): Array<{ type: "text"; text: string }> {
  const prompt = rawProtocolRequestParam(event, "prompt");
  if (!Array.isArray(prompt)) return [];
  return prompt.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
      ? [{ type: "text" as const, text: Reflect.get(block, "text") as string }]
      : [],
  );
}

const makeInstructionCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
  harnessOptions: {
    readonly withMcp?: boolean;
    readonly prepareAttachments?: boolean;
    readonly catalogEndpoint?: string;
    readonly initialNativeThreadId?: string;
    readonly afterSessionStarted?: Effect.Effect<void>;
    readonly beforePromptAcknowledged?: Effect.Effect<void>;
  } = {},
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* mockAgentScript;
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  const instanceId = HarnessInstanceId.make("acp-test-instruction-compaction");
  const threadId = ThreadId.make("thread-acp-instruction-compaction");
  if (harnessOptions.withMcp !== false)
    yield* (yield* McpHarnessSessions.McpHarnessSessions).set({
      environmentId: EnvironmentId.make("environment-acp-instruction-compaction"),
      threadId,
      harnessSessionId: "mcp-session-acp-instruction-compaction",
      harnessInstanceId: instanceId,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer instruction-compaction-token",
      browserToolsAvailable: true,
      ...(harnessOptions.catalogEndpoint === undefined
        ? {}
        : {
            catalogEndpoint: harnessOptions.catalogEndpoint,
            catalogRevision: 7,
            nativeRuntimeId: "native-acp-catalog-runtime",
          }),
    });
  let runtimeStarts = 0;
  let nativeStartup: AcpSessionRuntime.AcpSessionRuntimeStartResult | undefined;
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
  let copilotSessionEvent:
    | ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
    | undefined;
  let duringNextPreparation: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let nextPromptStopReason: "cancelled" | "refusal" | "error" | undefined;
  let duringNextPromptCompletion: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let nextPromptOutcomeFailure: OrchestrationV2HarnessFailure | undefined;
  const prepare = Effect.suspend(() => {
    const during = duringNextPreparation;
    duringNextPreparation = Effect.void;
    return during.pipe(Effect.orDie);
  });
  const adapter = yield* makeAcpAdapter({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpHarnessCapabilities,
      watchPromptOutcome: () =>
        Effect.succeed(() =>
          Effect.sync(() => {
            const failure = nextPromptOutcomeFailure;
            nextPromptOutcomeFailure = undefined;
            return failure === undefined
              ? undefined
              : { failure, threadDisposition: "reusable" as const };
          }),
        ),
      rewriteUserText: (text) =>
        harnessOptions.prepareAttachments ? Effect.succeed(text) : prepare.pipe(Effect.as(text)),
      ...(harnessOptions.prepareAttachments
        ? {
            buildAttachmentPrompt: () => prepare.pipe(Effect.as([])),
          }
        : {}),
      registerExtensions: makeCopilotSubagentRouting().registerExtensions,
      // Routes updates tagged with a Devin subagent context to that child session.
      normalizeSessionUpdate: normalizeDevinSessionUpdate,
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
        wrapRuntime: (runtime) => {
          runtimeStarts += 1;
          return {
            ...runtime,
            start: () =>
              runtime.start().pipe(
                Effect.tap((started) =>
                  Effect.sync(() => {
                    nativeStartup = started;
                  }),
                ),
                Effect.tap(() => harnessOptions.afterSessionStarted ?? Effect.void),
              ),
            // The captured handlers deliver frames between turns, while no prompt is in flight.
            handleSessionUpdate: (next) =>
              Effect.sync(() => {
                sessionUpdate = next;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
            handleExtNotification: (method, payload, next) =>
              Effect.sync(() => {
                if (method === "github.com/copilot/sessionEvent") {
                  copilotSessionEvent = next as typeof copilotSessionEvent;
                }
              }).pipe(Effect.andThen(runtime.handleExtNotification(method, payload, next))),
            // Make compaction during prompt completion deterministic at the adapter boundary.
            prompt: (payload, options) =>
              runtime.prompt(payload, options).pipe(
                Effect.tap(() => runtime.drainEvents),
                Effect.tap(() => {
                  const during = duringNextPromptCompletion;
                  duringNextPromptCompletion = Effect.void;
                  return during;
                }),
                Effect.tap(() => harnessOptions.beforePromptAcknowledged ?? Effect.void),
                Effect.map((result) => {
                  if (nextPromptStopReason === undefined) return result;
                  const stopReason = nextPromptStopReason;
                  nextPromptStopReason = undefined;
                  return { ...result, stopReason };
                }),
              ),
          };
        },
      }),
    },
    selfInvocation,
  });
  const runtimePolicy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    harnessSessionId: HarnessSessionId.make("harness-session-acp-instruction-compaction"),
    ...(harnessOptions.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: harnessOptions.initialNativeThreadId }),
    modelSelection,
    runtimePolicy,
  });
  const harnessThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  let ordinal = 0;
  const sessionId = "mock-session-1";
  const receipts: OrchestrationV2InstructionSnapshot[] = [];
  const runTurn = Effect.fnUntraced(function* (
    messageText: string,
    expectedStatus = "completed",
    instructionSnapshot?: OrchestrationV2InstructionSnapshot,
    attachments: HarnessAdapter.HarnessAdapterTurnInput["message"]["attachments"] = [],
  ) {
    const turnInput = makeTurnInput({
      threadId,
      harnessThread,
      instanceId,
      runtimePolicy,
      now,
      ordinal: ++ordinal,
      messageText,
    });
    yield* runtime.startTurn({
      ...turnInput,
      message: { ...turnInput.message, attachments },
      ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
      onInstructionsApplied: (snapshot) =>
        Effect.sync(() => {
          receipts.push(snapshot);
        }),
    });
    const terminal = yield* runtime.events.pipe(
      Stream.filter((event) => event.type === "turn.terminal"),
      Stream.runHead,
    );
    assert.equal(Option.getOrThrow(terminal).status, expectedStatus);
    while (true) {
      const event = yield* Queue.take(protocolEvents);
      if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
        return rawProtocolPromptTextBlocks(event);
      }
    }
  });
  return Object.assign(runTurn, {
    runTurn,
    idleSessionUpdate: Effect.fnUntraced(function* (update: EffectAcpSchema.SessionUpdate) {
      assert.isDefined(sessionUpdate);
      yield* sessionUpdate({ sessionId, update });
    }),
    reportNextPromptStopped: (stopReason: "cancelled" | "refusal" | "error") =>
      Effect.sync(() => {
        nextPromptStopReason = stopReason;
      }),
    sessionUpdateDuringNextPrompt: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPromptCompletion = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    /** The next prompt stops cleanly, but its outcome check finds a hidden failure. */
    failNextPromptOutcome: (failure: OrchestrationV2HarnessFailure) =>
      Effect.sync(() => {
        nextPromptOutcomeFailure = failure;
      }),
    failNextPreparation: Effect.sync(() => {
      duringNextPreparation = Effect.die(new Error("next-turn preparation failed"));
    }),
    sessionUpdateDuringNextPreparation: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPreparation = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    idleCopilotSessionEvent: Effect.fnUntraced(function* (event: {
      readonly type: string;
      readonly agentId?: string;
      readonly data: Record<string, unknown>;
    }) {
      assert.isDefined(copilotSessionEvent);
      yield* copilotSessionEvent({ sessionId, ...event });
    }),
    receipts,
    protocolEvents,
    threadId,
    runtime,
    harnessThread,
    capabilities: runtime.harnessSession.capabilities,
    runtimeStarts: () => runtimeStarts,
    nativeStartup: () => nativeStartup,
    applied: () => runtime.getAppliedInstructions!({ harnessThread }),
  });
});

const decodeCatalogNativeServers = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      env: Schema.optional(
        Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
      ),
    }),
  ),
);

const decodeCatalogNativeServerNames = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);

const decodeForkCatalogNativeServers = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      env: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
    }),
  ),
);

it.live("does not acknowledge managed instructions for an unchecked superseded prompt", () =>
  Effect.gen(function* () {
    const instanceId = HarnessInstanceId.make("acp-test-superseded-instructions");
    const threadId = ThreadId.make("thread-acp-superseded-instructions");
    const firstStarted = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    let prompts = 0;
    // The superseded prompt hides an upstream failure behind its clean stop.
    let watches = 0;
    const adapter = yield* makeAcpAdapter({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpHarnessCapabilities,
        steersWithPrompt: () => true,
        watchPromptOutcome: () =>
          Effect.sync(() => {
            watches += 1;
            const outcome =
              watches === 1
                ? {
                    failure: {
                      class: "harness_error",
                      message: "Bad Gateway",
                      code: null,
                      retryable: true,
                    } as const,
                    threadDisposition: "reusable" as const,
                  }
                : undefined;
            return () => Effect.succeed(outcome);
          }),
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* mockAgentScript,
          wrapRuntime: (runtime) => ({
            ...runtime,
            prompt: (_payload, promptOptions) =>
              Effect.gen(function* () {
                prompts += 1;
                if (promptOptions?.dispatched) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                if (prompts === 1) {
                  yield* Deferred.succeed(firstStarted, undefined);
                  yield* Deferred.await(releaseFirst);
                }
                return { stopReason: "end_turn" as const };
              }),
          }),
        }),
      },
    });
    const runtimePolicy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      harnessSessionId: HarnessSessionId.make("harness-session-acp-superseded-instructions"),
      modelSelection,
      runtimePolicy,
    });
    const harnessThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const receipts: OrchestrationV2InstructionSnapshot[] = [];
    const turnInput = makeTurnInput({
      threadId,
      harnessThread,
      instanceId,
      runtimePolicy,
      now: yield* DateTime.now,
      ordinal: 1,
    });
    yield* runtime.startTurn({
      ...turnInput,
      instructionSnapshot: {
        configurationHash: "config-1",
        resourceRevision: "resources-1",
        memoryEpoch: 0,
        roleInstructions: "Review the changes and report concrete evidence.",
        toolIds: [],
        skillIds: [],
      },
      onInstructionsApplied: (snapshot) =>
        Effect.sync(() => {
          receipts.push(snapshot);
        }),
    });
    yield* Deferred.await(firstStarted);
    yield* runtime.steerTurn({
      threadId,
      runId: turnInput.runId,
      harnessThread,
      harnessTurnId: (yield* IdAllocator.IdAllocatorV2).derive.harnessTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(
          instanceId,
          `${harnessThread.nativeThreadRef?.nativeId}:turn:1`,
        ),
      }),
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("steer-superseded-instructions"),
        text: "Keep going",
        attachments: [],
      },
    });
    yield* Deferred.succeed(releaseFirst, undefined);
    yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runDrain,
    );
    assert.equal(yield* runtime.getAppliedInstructions!({ harnessThread }), undefined);
    assert.deepEqual(receipts, []);
  }).pipe(Effect.provide(layerTest)),
);

it.live.each([false, true])(
  "installs the catalog beside built-in MCP with native ACP MCP %s",
  (nativeAcpMcp) =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const runTurn = yield* makeInstructionCompactionHarness(
        { XCODEAPP_ACP_MCP_STDIO: "1", ...(nativeAcpMcp ? { XCODEAPP_ACP_MCP_ACP: "1" } : {}) },
        { catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/acp" },
      );
      const request = Option.getOrThrow(
        yield* Stream.fromQueue(runTurn.protocolEvents).pipe(
          Stream.filter(
            (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/new",
          ),
          Stream.runHead,
        ),
      );
      const servers = yield* decodeCatalogNativeServers(
        rawProtocolRequestParam(request, "mcpServers"),
      );
      assert.lengthOf(servers, 2);
      assert.deepEqual(
        servers.map((server) => server.name),
        ["xcode", "xcode_catalog"],
      );
      const catalog = servers[1];
      assert.deepEqual(catalog?.env, [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "XCODEAPP_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:43123/mcp/catalog/acp" },
        { name: "XCODEAPP_ACP_MCP_AUTHORIZATION", value: "Bearer instruction-compaction-token" },
      ]);
      const config = yield* mcpSessions.read(runTurn.threadId);
      assert.strictEqual(yield* mcpSessions.readCatalogEndpointReceipt(runTurn.threadId), config);
      assert.isTrue(runTurn.capabilities.tools.supportsMcpTools);
      yield* runTurn("Report what you can do.");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live.each([false, true])(
  "omits unsupported catalog stdio without breaking ACP chat with native ACP MCP %s",
  (nativeAcpMcp) =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const runTurn = yield* makeInstructionCompactionHarness(
        nativeAcpMcp ? { XCODEAPP_ACP_MCP_ACP: "1" } : {},
        { catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/acp" },
      );
      const request = Option.getOrThrow(
        yield* Stream.fromQueue(runTurn.protocolEvents).pipe(
          Stream.filter(
            (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/new",
          ),
          Stream.runHead,
        ),
      );
      const servers = yield* decodeCatalogNativeServerNames(
        rawProtocolRequestParam(request, "mcpServers"),
      );
      assert.deepEqual(
        servers.map((server) => server.name),
        ["xcode"],
      );
      assert.equal(yield* mcpSessions.readCatalogEndpointReceipt(runTurn.threadId), undefined);
      yield* runTurn("Report what you can do.");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live.each([false, true])(
  "acknowledges the captured ACP fork and load catalog configs with load failure %s",
  (failLoad) =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const runTurn = yield* makeInstructionCompactionHarness(
        {
          XCODEAPP_ACP_MCP_STDIO: "1",
          ...(failLoad ? { XCODEAPP_ACP_FAIL_LOAD_SESSION: "1" } : {}),
        },
        { catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/source" },
      );
      const sourceConfig = (yield* mcpSessions.read(runTurn.threadId))!;
      const targetConfig = {
        ...sourceConfig,
        threadId: ThreadId.make("thread-acp-catalog-fork"),
        harnessSessionId: "mcp-acp-catalog-fork",
        catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/target",
        authorizationHeader: "Bearer catalog-fork-token",
      };
      yield* mcpSessions.set(targetConfig);
      yield* runTurn.runtime.forkThread({
        sourceHarnessThread: runTurn.harnessThread,
        targetThreadId: targetConfig.threadId,
      });
      assert.strictEqual(
        yield* mcpSessions.readCatalogEndpointReceipt(targetConfig.threadId),
        targetConfig,
      );
      const request = Option.getOrThrow(
        yield* Stream.fromQueue(runTurn.protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/fork",
          ),
          Stream.runHead,
        ),
      );
      const servers = yield* decodeForkCatalogNativeServers(
        rawProtocolRequestParam(request, "mcpServers"),
      );
      assert.deepEqual(
        servers.map((server) => server.name),
        ["xcode", "xcode_catalog"],
      );
      for (const server of servers) {
        assert.deepInclude(server.env, {
          name: "XCODEAPP_ACP_MCP_AUTHORIZATION",
          value: targetConfig.authorizationHeader,
        });
      }
      assert.deepInclude(servers[1]!.env, {
        name: "XCODEAPP_ACP_MCP_ENDPOINT",
        value: targetConfig.catalogEndpoint,
      });
      const replacementConfig = { ...sourceConfig, nativeRuntimeId: "rebound-source-runtime" };
      yield* mcpSessions.set(replacementConfig);
      const loaded = yield* runTurn.runtime
        .readThreadSnapshot({ harnessThread: runTurn.harnessThread })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(loaded), failLoad);
      assert.strictEqual(
        yield* mcpSessions.readCatalogEndpointReceipt(runTurn.threadId),
        failLoad ? undefined : replacementConfig,
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("does not acknowledge a catalog config replaced during native ACP startup", () =>
  Effect.gen(function* () {
    const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
    const threadId = ThreadId.make("thread-acp-instruction-compaction");
    const runTurn = yield* makeInstructionCompactionHarness(
      { XCODEAPP_ACP_MCP_STDIO: "1" },
      {
        catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/acp",
        afterSessionStarted: Effect.gen(function* () {
          assert.equal(yield* mcpSessions.readCatalogEndpointReceipt(threadId), undefined);
          const config = (yield* mcpSessions.read(threadId))!;
          yield* mcpSessions.set({ ...config, nativeRuntimeId: "replacement-native-runtime" });
        }),
      },
    );
    assert.equal(yield* mcpSessions.readCatalogEndpointReceipt(threadId), undefined);
    yield* runTurn("Continue ordinary chat.");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("does not acknowledge a catalog when the native ACP install fails", () =>
  Effect.gen(function* () {
    const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
    const threadId = ThreadId.make("thread-acp-instruction-compaction");
    const started = yield* makeInstructionCompactionHarness(
      { XCODEAPP_ACP_MCP_STDIO: "1", XCODEAPP_ACP_FAIL_CREATE_SESSION: "1" },
      { catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/acp" },
    ).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(started));
    assert.equal(yield* mcpSessions.readCatalogEndpointReceipt(threadId), undefined);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("keeps ordinary ACP chat without catalog or authenticated MCP configuration", () =>
  Effect.gen(function* () {
    const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
    const runTurn = yield* makeInstructionCompactionHarness({}, { withMcp: false });
    assert.equal(yield* mcpSessions.readCatalogEndpointReceipt(runTurn.threadId), undefined);
    const request = Option.getOrThrow(
      yield* Stream.fromQueue(runTurn.protocolEvents).pipe(
        Stream.filter(
          (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/new",
        ),
        Stream.runHead,
      ),
    );
    assert.deepEqual(rawProtocolRequestParam(request, "mcpServers"), []);
    assert.isFalse(runTurn.capabilities.tools.supportsMcpTools);
    yield* runTurn("Report a proposal.");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("holds the ACP instruction receipt until native acknowledgment", () =>
  Effect.gen(function* () {
    const promptReturned = yield* Deferred.make<void>();
    const acknowledge = yield* Deferred.make<void>();
    const runTurn = yield* makeInstructionCompactionHarness(
      {},
      {
        beforePromptAcknowledged: Deferred.succeed(promptReturned, undefined).pipe(
          Effect.andThen(Deferred.await(acknowledge)),
        ),
      },
    );
    const toolIds = ["selected-tool"];
    const instructions = {
      configurationHash: "config-ack",
      resourceRevision: "resources-ack",
      memoryEpoch: 0,
      roleInstructions: "Review carefully.",
      toolIds,
      skillIds: [],
    };
    const turn = yield* runTurn("Inspect the diff.", "completed", instructions).pipe(
      Effect.forkChild,
    );
    yield* Deferred.await(promptReturned);
    assert.equal(yield* runTurn.applied(), undefined);
    assert.deepEqual(runTurn.receipts, []);
    const overlapping = yield* runTurn("Wait for the active turn.", "completed", instructions).pipe(
      Effect.exit,
    );
    assert.isTrue(Exit.isFailure(overlapping));
    toolIds.push("not-injected");
    yield* Deferred.succeed(acknowledge, undefined);
    const blocks = yield* Fiber.join(turn);
    assert.include(
      blocks.map((block) => block.text),
      "Review carefully.",
    );
    assert.deepEqual((yield* runTurn.applied())?.toolIds, ["selected-tool"]);
    assert.deepEqual(runTurn.receipts[0]?.toolIds, ["selected-tool"]);
    assert.notInclude(
      blocks.map((block) => block.text).join("\n"),
      "authenticated X Code tool bridge is unavailable",
    );
    assert.equal(runTurn.capabilities.tools.supportsMcpTools, true);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("clears the ACP instruction receipt before failed next-turn preparation", () =>
  Effect.gen(function* () {
    const runTurn = yield* makeInstructionCompactionHarness({});
    const snapshot: OrchestrationV2InstructionSnapshot = {
      configurationHash: "same-config",
      resourceRevision: "same-resources",
      memoryEpoch: 0,
      roleInstructions: "Review carefully.",
      toolIds: [],
      skillIds: [],
    };
    yield* runTurn("Review the diff.", "completed", snapshot);
    assert.deepEqual(yield* runTurn.applied(), snapshot);
    yield* runTurn.failNextPreparation;
    const failed = yield* runTurn("Check the image.", "completed", snapshot).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(failed));
    assert.equal(yield* runTurn.applied(), undefined);
    assert.deepEqual(runTurn.receipts, [snapshot]);
    yield* runTurn("Continue without the image.", "completed", snapshot);
    assert.deepEqual(yield* runTurn.applied(), snapshot);
    assert.deepEqual(runTurn.receipts, [snapshot, snapshot]);
    // The compacted session may no longer hold the delivered instructions.
    yield* runTurn.idleSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "compact-applied",
      status: "completed",
    });
    assert.equal(yield* runTurn.applied(), undefined);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("delivers each managed ACP revision and acknowledges only successful native prompts", () =>
  Effect.gen(function* () {
    const runTurn = yield* makeInstructionCompactionHarness(
      { XCODEAPP_ACP_FAIL_PROMPT_ORDINAL: "3" },
      { withMcp: false },
    );
    const first: OrchestrationV2InstructionSnapshot = {
      configurationHash: "config-1",
      resourceRevision: "resources-1",
      memoryEpoch: 0,
      roleInstructions: "Review the changes and report concrete evidence.",
      toolIds: [],
      skillIds: [],
    };
    const second = {
      ...first,
      configurationHash: "config-2",
      resourceRevision: "resources-2",
      roleInstructions: "Implement the approved fix and report evidence.",
    };
    assert.equal(yield* runTurn.applied(), undefined);
    assert.equal(runTurn.capabilities.tools.supportsMcpTools, false);
    assert.deepEqual(runTurn.capabilities.instructionDelivery, {
      mode: "turn",
      supportsSessionReplacement: true,
    });
    assert.equal(runTurn.capabilities.context.acceptsSystemContext, false);
    const firstBlocks = yield* runTurn("Inspect the diff.", "completed", first);
    assert.include(
      firstBlocks.map((block) => block.text),
      first.roleInstructions,
    );
    assert.include(
      firstBlocks.map((block) => block.text).join("\n"),
      "proposals requiring human confirmation",
    );
    assert.deepEqual(yield* runTurn.applied(), first);
    const secondBlocks = yield* runTurn("Apply the fix.", "completed", second);
    assert.include(
      secondBlocks.map((block) => block.text),
      second.roleInstructions,
    );
    assert.notInclude(
      secondBlocks.map((block) => block.text),
      first.roleInstructions,
    );
    assert.deepEqual(yield* runTurn.applied(), second);
    assert.equal(runTurn.runtimeStarts(), 1);
    yield* runTurn("Try this failed prompt.", "failed", first);
    assert.equal(yield* runTurn.applied(), undefined);
    // Refusals discard the prompt, and errors need a retry.
    for (const stopReason of ["refusal", "error"] as const) {
      yield* runTurn.reportNextPromptStopped(stopReason);
      yield* runTurn(`Prompt stopped by ${stopReason}.`, "failed", first);
      assert.equal(yield* runTurn.applied(), undefined);
    }
    assert.deepEqual(yield* runTurn("  /repro-skill", "completed", second), [
      { type: "text", text: "  /repro-skill" },
    ]);
    assert.equal(yield* runTurn.applied(), undefined);
    yield* runTurn("Resume ordinary chat.");
    assert.equal(yield* runTurn.applied(), undefined);
    // A compaction during the prompt may have dropped the instructions it carried.
    yield* runTurn.sessionUpdateDuringNextPrompt({
      sessionUpdate: "compaction_update",
      compactionId: "compact-during-prompt",
      status: "completed",
    });
    yield* runTurn("Compact while applying the fix.", "completed", second);
    assert.equal(yield* runTurn.applied(), undefined);
    yield* runTurn.failNextPromptOutcome({
      class: "harness_error",
      message: "Bad Gateway",
      code: null,
      retryable: true,
    });
    yield* runTurn("Fail behind a clean stop.", "failed", second);
    assert.equal(yield* runTurn.applied(), undefined);
    yield* runTurn("Apply the fix again.", "completed", second);
    assert.deepEqual(yield* runTurn.applied(), second);
    // A replacement session holds none of the delivered instructions.
    yield* runTurn.runtime.rollbackThread({
      harnessThread: runTurn.harnessThread,
      harnessThreadTurns: [],
      target: {
        type: "thread_start",
        checkpointId: CheckpointId.make("checkpoint-acp-instruction-rollback"),
        appRunOrdinal: 0,
      },
    });
    assert.equal(yield* runTurn.applied(), undefined);
    assert.deepEqual(runTurn.receipts, [first, second, second]);
    assert.isTrue(Object.isFrozen(runTurn.receipts[0]));
    assert.isTrue(Object.isFrozen(runTurn.receipts[0]?.toolIds));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
