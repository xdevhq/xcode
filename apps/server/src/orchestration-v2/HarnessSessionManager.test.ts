import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2HarnessCapabilities,
  type OrchestrationV2HarnessSession,
  type OrchestrationV2HarnessThread,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  type HarnessSessionId,
  ThreadId,
  ServerSettingsError,
  type ThreadToolOverrides,
  type McpServerProjectOverrides,
  missingWorkspaceMessage,
  type ServerSettings as ServerSettingsType,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@xcode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpServer } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import { layerServerEnvironment } from "../../testkit/ServerEnvironmentFixtures.ts";
import { applyOrchestrationV2ProjectionEvent } from "../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import { HarnessWorkspaceMissingError } from "../harness/Errors.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as XcodeProjectFileLoader from "../project/XcodeProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as McpHarnessSession from "@xcode/harness-core/server/mcpSession";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { McpCatalogApplicationService } from "../mcp/McpCatalogApplicationService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { codexViewedIdlePolicy, CodexHarnessCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { normalizeCodexThreadLoadModelSelection } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as HarnessAdapterRegistry from "./HarnessAdapterRegistry.ts";
import * as HarnessEventIngestor from "./HarnessEventIngestor.ts";
import * as HarnessInstallationGate from "../harness/HarnessInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as HarnessInstanceRegistry from "../harness/HarnessInstanceRegistry.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import { layerRealGit } from "../../testkit/HarnessTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "harness-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  readonly failures: Queue.Queue<void>;
  readonly pauseRequestWrites?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "harness-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some((event) => event.type === "runtime-request.updated")
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
  readonly resume?: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "harness-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              if (pause.resume === undefined) return yield* Effect.never;
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerReleaseRecordedEventSink = (recorded: Deferred.Deferred<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          delegate
            .write(input)
            .pipe(
              Effect.tap(() =>
                input.events.some(
                  (event) =>
                    event.type === "harness-session.updated" &&
                    (event.payload.status === "stopped" || event.payload.status === "error"),
                )
                  ? Deferred.succeed(recorded, undefined)
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

// Holds the first stopped/error session write before it persists.
const layerPausingReleaseStatusEventSink = (pause: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const releaseStatus = input.events.some(
              (event) =>
                event.type === "harness-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error"),
            );
            if (releaseStatus && (yield* Deferred.succeed(pause.paused, undefined))) {
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfHarnessThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfHarnessThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

interface ToolCallSweepGate {
  readonly arrivals: Queue.Queue<ThreadId>;
  readonly gate: Deferred.Deferred<void>;
}

// Holds every released-tool-call sweep at its first read so a test can count concurrent sweeps.
const layerGatedToolCallSweepProjectionStore = (sweeps: ToolCallSweepGate) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const delegate = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...delegate,
        getThreadRecords: (threadId, fields, filter) =>
          filter?.turnItemTypes?.includes("dynamic_tool") === true &&
          !filter.turnItemTypes.includes("subagent")
            ? Queue.offer(sweeps.arrivals, threadId).pipe(
                Effect.andThen(Deferred.await(sweeps.gate)),
                Effect.andThen(delegate.getThreadRecords(threadId, fields, filter)),
              )
            : delegate.getThreadRecords(threadId, fields, filter),
      });
    }),
  ).pipe(Layer.provide(layerTestStores));

const CodexCapabilities: OrchestrationV2HarnessCapabilities = CodexHarnessCapabilities;
const ExclusiveCapabilities: OrchestrationV2HarnessCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleHarnessThreadsPerSession: false,
  },
};

interface TestHarnessRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<HarnessAdapter.HarnessAdapterEvent, Cause.Done>
  >;
}

const emptyState: TestHarnessRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const modelSelection = {
  instanceId: HarnessInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = HarnessDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies HarnessAdapter.HarnessAdapterRuntimePolicy;

function makeHarnessSession(input: {
  readonly harnessSessionId: HarnessSessionId;
  readonly cwd: string;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2HarnessCapabilities;
}): OrchestrationV2HarnessSession {
  return {
    id: input.harnessSessionId,
    driver: CODEX_DRIVER,
    harnessInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: input.cwd,
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "harness-session-manager",
      }));
    const harnessThreadId = input.idAllocator.derive.harnessThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      harnessInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeHarnessThreadId: harnessThreadId,
      lineage:
        input.delegatedBy === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
          : {
              parentThreadId: input.delegatedBy,
              relationshipToParent: "subagent",
              rootThreadId: input.delegatedBy,
            },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function makeHarnessThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly harnessSessionId: HarnessSessionId;
  readonly now: DateTime.Utc;
  readonly nativeThreadId?: string;
}): OrchestrationV2HarnessThread {
  const nativeThreadId = input.nativeThreadId ?? "native-thread";
  return {
    id: input.idAllocator.derive.harnessThread({
      driver: CODEX_DRIVER,
      nativeThreadId,
    }),
    driver: CODEX_DRIVER,
    harnessInstanceId: modelSelection.instanceId,
    harnessSessionId: input.harnessSessionId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function unimplemented(detail: string) {
  return Effect.fail(
    new HarnessAdapter.HarnessAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

const makeHarnessAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestHarnessRuntimeState>,
  options: {
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2HarnessCapabilities;
    readonly extensionStatuses?: OrchestrationV2HarnessSession["extensionStatuses"];
    readonly startupPhase?: string;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
    >;
    readonly beforeOpen?: (
      input: HarnessAdapter.HarnessAdapterOpenSessionInput,
    ) => Effect.Effect<void>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly canResumeAfterRestart?: boolean;
    readonly runtimeIdleTimeoutMs?: number;
    readonly hangSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void, HarnessAdapter.HarnessAdapterProtocolError>;
    readonly terminateSession?: Effect.Effect<void, HarnessAdapter.HarnessAdapterError>;
    readonly feedbackModes?: Array<string | undefined>;
    readonly prepareCompaction?: HarnessAdapter.HarnessAdapterSessionRuntime["prepareCompaction"];
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, HarnessAdapter.HarnessAdapterProtocolError>;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<HarnessSessionId>;
    readonly runtime?: Partial<HarnessAdapter.HarnessAdapterSessionRuntime>;
  } = {},
) {
  const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (current) => ({
      ...current,
      closeCount: current.closeCount + 1,
    })).pipe(
      Effect.andThen(
        options.unloads === undefined ? Effect.void : Queue.offer(options.unloads, "close"),
      ),
    ),
  );
  // Register after countClose to wedge teardown before its finalizer, matching a provider stream that never yields.
  // A gate holds only the first scope close; later sessions close normally.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.succeed(true)
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(
      Effect.flatMap((first) =>
        options.scopeCloseGate === undefined
          ? Effect.never
          : first
            ? Deferred.await(options.scopeCloseGate)
            : Effect.void,
      ),
    ),
  );
  return HarnessAdapter.HarnessAdapter.of({
    instanceId: HarnessInstanceId.make("codex"),
    driver: CODEX_DRIVER,
    viewedIdlePolicy: codexViewedIdlePolicy,
    requiresInstallationWhileRunning: true,
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<HarnessAdapter.HarnessAdapterEvent, Cause.Done>();
        let session: OrchestrationV2HarnessSession = {
          ...makeHarnessSession({
            harnessSessionId: input.harnessSessionId,
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            now,
            ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
          }),
          ...(options.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: options.extensionStatuses }),
          ...(options.startupPhase === undefined ? {} : { startupPhase: options.startupPhase }),
        };
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.harnessSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }

        const archivedNativeThreadIds = new Set<string | null | undefined>();
        return {
          instanceId: HarnessInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          harnessSessionId: input.harnessSessionId,
          ...(options.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }),
          get harnessSession() {
            return session;
          },
          events: options.failEventStream
            ? Stream.fail(
                new HarnessAdapter.HarnessAdapterEventStreamError({
                  driver: CODEX_DRIVER,
                  harnessSessionId: input.harnessSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                Stream.tap((event) =>
                  Effect.sync(() => {
                    if (event.type === "harness_session.updated") session = event.harnessSession;
                  }),
                ),
                Stream.ensuring(
                  options.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(options.eventStreamsEnded, input.harnessSessionId),
                ),
              ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: options.canResumeAfterRestart }),
          ...(options.runtimeIdleTimeoutMs === undefined
            ? {}
            : { idleTimeoutMs: options.runtimeIdleTimeoutMs }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ensureThread: () => unimplemented("ensureThread unused in test"),
          resumeThread: (threadInput) =>
            Ref.update(state, (current) => ({
              ...current,
              resumeCount: current.resumeCount + 1,
            })).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  archivedNativeThreadIds.delete(
                    threadInput.harnessThread.nativeThreadRef?.nativeId,
                  ),
                ),
              ),
              Effect.as(threadInput.harnessThread),
            ),
          startTurn: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          resumeTurn: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          compactThread: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          ...(options.prepareCompaction === undefined
            ? {}
            : {
                prepareCompaction: options.prepareCompaction,
                applyPreparedCompaction: () => Effect.succeed(null),
                discardPreparedCompaction: () => Effect.void,
              }),
          ...(options.terminateSession === undefined
            ? {}
            : { terminateSession: options.terminateSession }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ harnessThread, archive }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    harnessThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
              Effect.andThen(
                options.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      options.unloads,
                      `${archive === true ? "archive" : "unload"}:${harnessThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive === true ? (options.archive ?? Effect.void) : Effect.void),
              Effect.tap(() =>
                Effect.sync(() => {
                  if (archive === true) {
                    archivedNativeThreadIds.add(harnessThread.nativeThreadRef?.nativeId);
                  }
                }),
              ),
            ),
          isThreadArchived: (harnessThread) =>
            archivedNativeThreadIds.has(harnessThread.nativeThreadRef?.nativeId),
          ...options.runtime,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          // Like Codex, forking an archived source unarchives it.
          forkThread: ({ sourceHarnessThread, targetThreadId }) =>
            Effect.sync(() => {
              archivedNativeThreadIds.delete(sourceHarnessThread.nativeThreadRef?.nativeId);
              return {
                ...sourceHarnessThread,
                appThreadId: targetThreadId,
                nativeThreadRef: null,
              };
            }),
        } satisfies HarnessAdapter.HarnessAdapterSessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestHarnessRuntimeState>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2HarnessCapabilities;
  readonly catalogApplicationLayer?: Layer.Layer<McpCatalogApplicationService>;
  readonly extensionStatuses?: OrchestrationV2HarnessSession["extensionStatuses"];
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
  >;
  readonly beforeOpen?: (
    input: HarnessAdapter.HarnessAdapterOpenSessionInput,
  ) => Effect.Effect<void>;
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly hangSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void, HarnessAdapter.HarnessAdapterProtocolError>;
  readonly terminateSession?: Effect.Effect<void, HarnessAdapter.HarnessAdapterError>;
  readonly feedbackModes?: Array<string | undefined>;
  readonly prepareCompaction?: HarnessAdapter.HarnessAdapterSessionRuntime["prepareCompaction"];
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, HarnessAdapter.HarnessAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<HarnessSessionId>;
  readonly runtime?: Partial<HarnessAdapter.HarnessAdapterSessionRuntime>;
  readonly retired?: Deferred.Deferred<void>;
  readonly superseded?: Deferred.Deferred<void>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly installationGateLayer?: Layer.Layer<HarnessInstallationGate.HarnessInstallationGate>;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
  readonly commandOutputLayer?: Layer.Layer<CommandOutputHub.CommandOutputHub>;
  readonly toolCallSweepGate?: ToolCallSweepGate;
  readonly fileSystemLayer?: Layer.Layer<FileSystem.FileSystem>;
}) {
  const layerConfiguredEventSink =
    input.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
      : input.pauseAttachWrite !== undefined
        ? layerPausingAttachEventSink(input.pauseAttachWrite)
        : input.beforeUnchangedWrite !== undefined
          ? layerBeforeUnchangedWriteEventSink(
              input.beforeUnchangedWrite,
              input.beforeTurnItemsWrite,
            )
          : input.failReleaseEventWrites
            ? layerFailingReleaseEventSink
            : input.releaseRecorded !== undefined
              ? layerReleaseRecordedEventSink(input.releaseRecorded)
              : input.pauseReleaseStatusWrite !== undefined
                ? layerPausingReleaseStatusEventSink(input.pauseReleaseStatusWrite)
                : layerTestEventSink;
  const layerRegistry = Layer.unwrap(
    makeHarnessAdapter(input.state, {
      failEventStream: input.failEventStream ?? false,
      ...(input.normalizeThreadLoadModelSelection === undefined
        ? {}
        : { normalizeThreadLoadModelSelection: input.normalizeThreadLoadModelSelection }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.extensionStatuses === undefined
        ? {}
        : { extensionStatuses: input.extensionStatuses }),
      ...(input.startupPhase === undefined ? {} : { startupPhase: input.startupPhase }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.canResumeAfterRestart === undefined
        ? {}
        : { canResumeAfterRestart: input.canResumeAfterRestart }),
      ...(input.runtimeIdleTimeoutMs === undefined
        ? {}
        : { runtimeIdleTimeoutMs: input.runtimeIdleTimeoutMs }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.terminateSession === undefined ? {} : { terminateSession: input.terminateSession }),
      ...(input.feedbackModes === undefined ? {} : { feedbackModes: input.feedbackModes }),
      ...(input.prepareCompaction === undefined
        ? {}
        : { prepareCompaction: input.prepareCompaction }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.unloads === undefined ? {} : { unloads: input.unloads }),
      ...(input.archive === undefined ? {} : { archive: input.archive }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
      ...(input.scopeCloseGate === undefined ? {} : { scopeCloseGate: input.scopeCloseGate }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
      ...(input.runtime && { runtime: input.runtime }),
    }).pipe(
      Effect.map((adapter) =>
        HarnessAdapterRegistry.layerSingle({
          ...adapter,
          ...(input.retired && { retired: Deferred.await(input.retired) }),
          ...(input.superseded && { superseded: Deferred.await(input.superseded) }),
        }),
      ),
    ),
  );
  const layerConfiguredMcpRegistry =
    input.pauseResolve === undefined
      ? layerTestMcpRegistry
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(XcodeProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const layerTestProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerServerEnvironment),
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerRealGit),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provide(layerTestDatabase),
  );
  const layerHarnessEventIngestorTest = HarnessEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        HarnessInstanceRegistry.layerEmpty,
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(layerRealGit)),
    ),
  );
  const layerCommandOutputHub =
    input.commandOutputLayer ??
    CommandOutputHub.layer.pipe(
      Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
    );
  return Layer.mergeAll(
    layerTestStores,
    layerConfiguredEventSink,
    layerTestProjectService,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    McpHarnessSessions.layer,
    ThreadCommandExecutor.layer,
    AgentPullRequestEnds.layer,
    HarnessSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          AgentPullRequestEnds.layer,
          layerRegistry.pipe(Layer.provideMerge(McpHarnessSessions.layer)),
          layerCommandOutputHub,
          layerConfiguredEventSink,
          IdAllocator.layer,
          layerHarnessEventIngestorTest,
          layerConfiguredMcpRegistry,
          layerTestStores,
          ...(input.catalogApplicationLayer === undefined ? [] : [input.catalogApplicationLayer]),
          input.installationGateLayer ?? HarnessInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          layerTestProjectService,
          ...(input.portDiscoveryLayer === undefined ? [] : [input.portDiscoveryLayer]),
          ...(input.toolCallSweepGate === undefined
            ? []
            : [layerGatedToolCallSweepProjectionStore(input.toolCallSweepGate)]),
          ...(input.fileSystemLayer === undefined ? [] : [input.fileSystemLayer]),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-harness-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

const seedBrowserAccessProject = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-01-01T00:00:00.000Z";
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      sequence: 1,
      occurredAt: at,
      eventId: EventId.make(`project:${projectId}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Browser access project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
  });

// Settings reads fail after the first `readsBeforeFailure`, as when the secret store can't be read.
const unreadableSettings =
  (readsBeforeFailure: number) => (layer: ReturnType<typeof ServerSettings.layerTest>) =>
    Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const service = yield* ServerSettings.ServerSettingsService;
        let reads = 0;
        return ServerSettings.ServerSettingsService.of({
          ...service,
          getSettings: Effect.suspend(() =>
            reads++ < readsBeforeFailure
              ? service.getSettings
              : Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    operation: "read-secret",
                  }),
                ),
          ),
        });
      }),
    ).pipe(Layer.provide(layer));

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly capabilities?: OrchestrationV2HarnessCapabilities;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly settingsUnreadable?: boolean;
  readonly settingsReadsBeforeFailure?: number;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-harness-session-manager-browser-access");
    const threadId = ThreadId.make("thread-harness-session-manager-browser-access");

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      if (input.projectExists !== false) {
        yield* seedBrowserAccessProject(projectId);
      }
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
            }),
          ],
        });
      }
      yield* manager
        .open({ threadId, harnessSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
          serverSettingsLayer: (input.settingsUnreadable === true ||
            input.settingsReadsBeforeFailure !== undefined
            ? unreadableSettings(input.settingsReadsBeforeFailure ?? 0)
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
              ...(input.disabledAgentMcpServers === undefined
                ? {}
                : { disabledAgentMcpServers: input.disabledAgentMcpServers }),
              ...(input.enableAgentDeviceAccess === undefined
                ? {}
                : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
              ...(input.enableDeviceSupport === undefined
                ? {}
                : { enableDeviceSupport: input.enableDeviceSupport }),
              projectSettingsOverrides: {
                [projectId]: {
                  enableAgentBrowserAccess: input.projectOverride,
                  ...(input.deviceOverride === undefined
                    ? {}
                    : { enableAgentDeviceAccess: input.deviceOverride }),
                  ...(input.projectMcpServers === undefined
                    ? {}
                    : { mcpServers: input.projectMcpServers }),
                },
              },
            }),
          ),
        }),
      ),
    );

    return (yield* Ref.get(mcpConfigs))[0];
  });
}

it.effect("HarnessSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const secondOpenStarted = yield* Deferred.make<void>();
    const releaseOpens = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Effect.gen(function* () {
        const openNumber = yield* Ref.modify(openStartedCount, (count) => [count + 1, count + 1]);
        yield* Deferred.succeed(openNumber === 1 ? firstOpenStarted : secondOpenStarted, undefined);
        yield* Deferred.await(releaseOpens);
      });

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-harness-session-manager-concurrent-a");
      const secondThreadId = ThreadId.make("thread-harness-session-manager-concurrent-b");
      const firstHarnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondHarnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const firstFiber = yield* manager
        .open({
          threadId: firstThreadId,
          harnessSessionId: firstHarnessSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* manager
        .open({
          threadId: secondThreadId,
          harnessSessionId: secondHarnessSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(secondOpenStarted);
      assert.equal(yield* Ref.get(openStartedCount), 2);
      yield* Deferred.succeed(releaseOpens, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.notStrictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("otherWorkingThreads reads only the unfinished runs of threads sharing the process", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const harnessSessionId = idAllocator.derive.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
      });
      const [stopped, finished, working] = ["stopped", "finished", "working"].map((name) =>
        ThreadId.make(`thread-shared-process-${name}`),
      ) as [ThreadId, ThreadId, ThreadId];
      for (const threadId of [stopped, finished, working]) {
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
      }
      const runId = idAllocator.derive.run({ threadId: working, ordinal: 1 });
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId: working }),
            type: "run.created",
            threadId: working,
            runId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: makeRun(working, runId, now, { status: "running" }),
          },
        ],
      });
      // Reading this finished run fails, and an unreadable thread counts as working.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, harness, status, requested_at, payload_json)
        VALUES ('obsolete-run', ${finished}, 1, 'codex', 'completed',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      assert.deepEqual(
        yield* manager.otherWorkingThreads({ harnessSessionId, threadId: stopped }),
        [working],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest({ state }), layerTestDatabase)));
  }),
);

it.effect("HarnessSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<HarnessSessionId>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-harness-session-manager-logout-a");
      const secondThreadId = ThreadId.make("thread-harness-session-manager-logout-b");
      const firstHarnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondHarnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      yield* manager.open({
        threadId: firstThreadId,
        harnessSessionId: firstHarnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        harnessSessionId: secondHarnessSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* manager.closeInstance(modelSelection.instanceId);

      assert.isTrue(Option.isNone(yield* manager.get(firstHarnessSessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(secondHarnessSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      // Like Codex and Claude, the fake adapter never ends its event queue; release must still stop the pump.
      const ended = [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)];
      assert.sameMembers(ended, [firstHarnessSessionId, secondHarnessSessionId]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          eventStreamsEnded,
        }),
      ),
    );
  }),
);

it.effect.each([
  { name: "right after it leaves the live map", pauseWrite: false },
  { name: "while its records are written", pauseWrite: true },
])("a release completes when its caller is interrupted $name", ({ pauseWrite }) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-interrupted-release");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });

      const releasing = yield* manager
        .release({
          harnessSessionId,
          reason: "manual_shutdown",
          ...(pauseWrite
            ? {}
            : {
                // Evaluated as the entry is removed, so the interrupt is pending once it is gone.
                keepIf: Deferred.succeed(paused, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as(false),
                ),
              }),
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(paused);
      // The RPC server interrupts an open request when its client disconnects.
      const interrupting = yield* Fiber.interrupt(releasing).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(interrupting);

      const { harnessSessions } = yield* projectionStore.getThreadRecords(threadId, [
        "harnessSessions",
      ]);
      assert.deepEqual(
        {
          live: yield* manager.isLive(harnessSessionId),
          closeCount: (yield* Ref.get(state)).closeCount,
          statuses: harnessSessions.map((session) => session.status),
        },
        { live: false, closeCount: 1, statuses: ["stopped"] },
      );
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          ...(pauseWrite ? { pauseReleaseStatusWrite: { paused, resume } } : {}),
        }),
      ),
    );
  }),
);

it.effect("an update waits for a busy shared runtime to close before replacing its tools", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const backgroundWork = yield* Ref.make(false);
    const gate = yield* HarnessInstallationGate.HarnessInstallationGate;
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-update");
      const harnessSessionId = idAllocator.derive.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const input = { threadId, harnessSessionId, modelSelection, runtimePolicy };
      const runtime = yield* manager.open(input);
      const harnessThread = makeHarnessThread({ idAllocator, threadId, harnessSessionId, now });
      yield* runtime.resumeThread({ harnessThread });
      const updated = yield* Deferred.make<number>();
      const update = yield* manager.holdForTurnStart(
        {
          harnessSessionId,
          harnessThreadId: harnessThread.id,
          runOrdinal: 1,
        },
        Effect.gen(function* () {
          const fiber = yield* gate
            .update(
              [modelSelection.instanceId],
              Effect.gen(function* () {
                yield* Deferred.succeed(updated, (yield* Ref.get(state)).closeCount);
              }),
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));
          assert.isFalse(yield* Deferred.isDone(updated));
          assert.isTrue(yield* manager.isLive(harnessSessionId));
          return fiber;
        }),
      );
      yield* Fiber.join(update);
      assert.equal(yield* Deferred.await(updated), 1);
      const replacement = yield* manager.open(input);
      assert.notStrictEqual(replacement, runtime);
      yield* replacement.resumeThread({ harnessThread });
      assert.equal((yield* Ref.get(state)).resumeCount, 2);
      assert.equal((yield* Ref.get(state)).openCount, 2);

      // A timer that found background work must still wake for a later update.
      yield* Ref.set(backgroundWork, true);
      yield* TestClock.adjust("1 minute");
      assert.isTrue(yield* manager.isLive(harnessSessionId));
      yield* Ref.set(backgroundWork, false);
      yield* gate.update([modelSelection.instanceId], Effect.void);
      assert.equal((yield* Ref.get(state)).closeCount, 2);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hasPendingBackgroundWork: Ref.get(backgroundWork),
          installationGateLayer: Layer.succeed(
            HarnessInstallationGate.HarnessInstallationGate,
            gate,
          ),
        }),
      ),
    );
  }).pipe(Effect.provide(HarnessInstallationGate.layer)),
);

it.effect(
  "an update waiting on background work closes a viewed runtime at the next idle check",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const backgroundWork = yield* Ref.make(true);
      const gate = yield* HarnessInstallationGate.HarnessInstallationGate;
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-update-after-background-work");
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
        yield* runtime.resumeThread({
          harnessThread: makeHarnessThread({ idAllocator, threadId, harnessSessionId, now }),
        });
        const updated = yield* Deferred.make<void>();
        yield* gate
          .update([modelSelection.instanceId], Deferred.succeed(updated, undefined))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* manager.isLive(harnessSessionId));

        // Work that ends without a provider event leaves the next idle check to notice.
        yield* Ref.set(backgroundWork, false);
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(harnessSessionId));
        assert.isTrue(yield* Deferred.isDone(updated));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            hasPendingBackgroundWork: Ref.get(backgroundWork),
            installationGateLayer: Layer.succeed(
              HarnessInstallationGate.HarnessInstallationGate,
              gate,
            ),
          }),
        ),
      );
    }).pipe(Effect.provide(HarnessInstallationGate.layer)),
);

it.effect("HarnessSessionManagerV2 releases sessions when their harness instance retires", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<HarnessSessionId>();
    const retired = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-retired");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
      assert.isTrue(yield* manager.isLive(harnessSessionId));

      yield* Deferred.succeed(retired, undefined);

      assert.equal(yield* Queue.take(eventStreamsEnded), harnessSessionId);
      assert.isFalse(yield* manager.isLive(harnessSessionId));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, eventStreamsEnded, retired })),
    );
  }),
);

it.effect.each([false, true])(
  "a superseded adapter's session finishes its turn, then the next turn reopens (dev server listening: %s)",
  (listening) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const superseded = yield* Deferred.make<void>();
      const eventStreamsEnded = yield* Queue.unbounded<HarnessSessionId>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-superseded");
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const input = { threadId, harnessSessionId, modelSelection, runtimePolicy };
        const runtime = yield* manager.open(input);
        const harnessThread = makeHarnessThread({
          idAllocator,
          threadId,
          harnessSessionId,
          now,
        });
        yield* runtime.resumeThread({ harnessThread });
        yield* manager.holdForTurnStart(
          { harnessSessionId, harnessThreadId: harnessThread.id, runOrdinal: 1 },
          Effect.gen(function* () {
            yield* Deferred.succeed(superseded, undefined);
            assert.isTrue(yield* manager.isLive(harnessSessionId));
          }),
        );
        if (!listening) {
          assert.equal(yield* Queue.take(eventStreamsEnded), harnessSessionId);
          assert.isFalse(yield* manager.isLive(harnessSessionId));
        }
        // A listening dev server pins the session, but the next turn still opens on the new catalog.
        assert.notStrictEqual(yield* manager.open(input), runtime);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            eventStreamsEnded,
            superseded,
            ...(listening && {
              portDiscoveryLayer: PortScanner.layerTestWith({
                hasAgentServerForThreads: () => Effect.succeed(true),
              }),
            }),
          }),
        ),
      );
    }),
);

const NO_MAC = "00:00:00:00:00:00";
it.effect.each<{
  readonly outcome: string;
  readonly address: string | undefined;
  /** Hardware address by IP address of the interfaces that are up after the change. */
  readonly up?: Readonly<Record<string, string>>;
  readonly reopens?: boolean;
  readonly shared?: boolean;
  readonly listening?: boolean;
  readonly unmarked?: boolean;
  readonly wakingUp?: boolean;
  readonly working?: boolean;
  readonly hidden?: boolean;
}>([
  { outcome: "reopens an idle session", address: "192.168.7.5", reopens: true },
  {
    outcome: "reopens an idle session behind a new VPN",
    address: "10.9.0.2",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.9.0.2": NO_MAC },
    reopens: true,
  },
  {
    outcome: "keeps a session whose network is still up",
    address: "10.0.1.3",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.0.1.3": "aa:00:00:00:00:02" },
  },
  { outcome: "keeps a session with a dev server", address: "192.168.7.5", listening: true },
  { outcome: "keeps a session not marked for this", address: "192.168.7.5", unmarked: true },
  { outcome: "keeps a session while offline", address: undefined },
  { outcome: "keeps a session in a sandbox", address: "192.168.7.5", hidden: true },
  { outcome: "keeps a session that just woke up", address: "192.168.7.5", wakingUp: true },
  {
    outcome: "keeps a shared thread that still works",
    address: "192.168.7.5",
    shared: true,
    working: true,
  },
  { outcome: "unloads its own thread from a shared one", address: "192.168.7.5", shared: true },
])("after a network change the next turn $outcome", (row) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const address = yield* Ref.make<string | undefined>("10.0.1.2");
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const harnessSessionId = idAllocator.derive.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
      });
      const start = Effect.fnUntraced(function* (nativeThreadId: string) {
        const threadId = ThreadId.make(`thread-harness-session-manager-${nativeThreadId}`);
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
        const runtime = yield* open;
        const harnessThread = makeHarnessThread({
          idAllocator,
          threadId,
          harnessSessionId,
          now,
          nativeThreadId,
        });
        yield* runtime.resumeThread({ harnessThread });
        return { open, runtime, harnessThread };
      });
      const idle = yield* start("idle");
      const nextTurns = Effect.gen(function* () {
        if (!row.reopens) assert.strictEqual(yield* idle.open, idle.runtime);
        yield* Ref.set(address, row.address);
        assert.equal((yield* idle.open) !== idle.runtime, row.reopens === true);
      });
      if (row.shared) {
        const busy = yield* start("busy");
        yield* manager.holdForTurnStart(
          { harnessSessionId, harnessThreadId: busy.harnessThread.id, runOrdinal: 1 },
          nextTurns,
        );
      } else {
        yield* nextTurns;
      }
      const { unloadedNativeThreadIds } = yield* Ref.get(state);
      assert.deepEqual(unloadedNativeThreadIds, row.shared && !row.working ? ["idle"] : []);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          ...(!row.shared && { capabilities: ExclusiveCapabilities }),
          runtime: {
            ...(!row.unmarked && { releaseOnNetworkChange: Effect.succeed(!row.wakingUp) }),
            ...(row.working && { hasPendingBackgroundWorkForThread: () => Effect.succeed(true) }),
          },
          portDiscoveryLayer: PortScanner.layerTestWith({
            hasAgentServerForThreads: () => Effect.succeed(row.listening === true),
          }),
        }),
      ),
      Effect.provideService(HostProcess.InternetAddress, Ref.get(address)),
      Effect.provideService(HostProcess.NetworkInterfaces, () => {
        if (row.hidden) throw new Error("Unknown system error 97");
        return {
          up: Object.entries(row.up ?? { [row.address ?? ""]: "aa:00:00:00:00:03" }).map(
            ([ip, mac]) => ({
              address: ip,
              mac,
              netmask: "255.255.255.0",
              family: "IPv4" as const,
              internal: false,
              cidr: null,
            }),
          ),
        };
      }),
    );
  }),
);

it.effect(
  "a replaced program reopens a shared session unless another thread is starting on it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const replaced = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        const open = Effect.fnUntraced(function* (name: string) {
          const threadId = ThreadId.make(`thread-harness-session-manager-${name}`);
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          return manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
        });
        const openFirst = Effect.scoped(yield* open("first"));
        const openSecond = yield* open("second");
        const original = yield* openFirst;
        yield* Ref.set(replaced, true);
        const reopened = yield* openFirst;
        assert.notStrictEqual(reopened, original);
        yield* Ref.set(replaced, false);
        yield* Effect.gen(function* () {
          assert.strictEqual(yield* openSecond, reopened);
          yield* Ref.set(replaced, true);
          assert.strictEqual(yield* openFirst, reopened);
        }).pipe(Effect.scoped);
        // The second thread's start ended without a turn.
        assert.notStrictEqual(yield* openFirst, reopened);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            runtime: { programReplaced: Ref.get(replaced) },
          }),
        ),
      );
    }),
);

it.effect("HarnessSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Ref.updateAndGet(openStartedCount, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
        Effect.andThen(Deferred.await(releaseOpen)),
      );

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-single-flight");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      const open = manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const firstFiber = yield* open.pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* open.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(openStartedCount), 1);

      yield* Deferred.succeed(releaseOpen, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.strictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("HarnessSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const holdHandshake = yield* Ref.make(true);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-interrupted-open");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({ threadId, harnessSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      yield* Fiber.interrupt(opening);

      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isTrue(Option.isNone(yield* manager.get(harnessSessionId)));

      yield* Ref.set(holdHandshake, false);
      yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.notEqual(replacementToken, token);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.harnessSessions.at(-1)?.status, "ready");

      yield* manager.close(harnessSessionId);
      assert.isUndefined(yield* registry.resolve(replacementToken!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          beforeOpen: () =>
            Ref.get(holdHandshake).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          spawnBeforeOpen: true,
        }),
      ),
    );
  }),
);

// regression: an interrupted session start did not clean up
it.effect.each(["start", "resume"] as const)(
  "HarnessSessionManagerV2 keeps a shared session a sibling is busy on when releasing after %s",
  (operation) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const stopping = ThreadId.make("thread-harness-session-manager-release-stopping");
        const sibling = ThreadId.make("thread-harness-session-manager-release-sibling");
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: stopping, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: sibling, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: stopping,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        const startNative = (input: HarnessAdapter.HarnessAdapterTurnInput) => {
          if (operation === "start") return runtime.startTurn(input);
          const { message, ...resumeInput } = input;
          return runtime.resumeTurn!({ ...resumeInput, messageId: message.messageId });
        };
        yield* manager.open({
          threadId: sibling,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        const harnessThreadOf = (threadId: ThreadId) =>
          makeHarnessThread({
            idAllocator,
            threadId,
            harnessSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
        const runId = idAllocator.derive.run({ threadId: sibling, ordinal: 1 });
        yield* startNative({
          appThread: (yield* projectionStore.getThreadProjection(sibling)).thread,
          threadId: sibling,
          runId,
          runOrdinal: 1,
          harnessTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          harnessThread: harnessThreadOf(sibling),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: sibling, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const release = (own: ThreadId) =>
          manager.releaseUnlessBusy({
            harnessSessionId,
            ownHarnessThreadIds: [harnessThreadOf(own).id],
            throughRunOrdinal: 1,
            reason: "manual_shutdown",
          });

        assert.isFalse(yield* release(stopping));
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        assert.isTrue(yield* release(sibling));
        assert.isFalse(yield* manager.isLive(harnessSessionId));

        // A turn that starts on a runtime released meanwhile fails instead of running on it.
        const startOnReleasedRuntime = Effect.gen(function* () {
          const lateRunId = idAllocator.derive.run({ threadId: stopping, ordinal: 1 });
          return yield* Effect.flip(
            startNative({
              appThread: (yield* projectionStore.getThreadProjection(stopping)).thread,
              threadId: stopping,
              runId: lateRunId,
              runOrdinal: 1,
              harnessTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId: lateRunId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId: lateRunId }),
              harnessThread: harnessThreadOf(stopping),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId: stopping, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            }),
          );
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "HarnessAdapterTurnStartError");

        // Nor may it leave its turn busy on a replacement opened under the same id.
        yield* manager.open({
          threadId: sibling,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "HarnessAdapterTurnStartError");
        assert.isTrue(yield* release(sibling));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60 * 60_000 })));
    }),
);

it.effect.each([
  { startMs: 500, expiresDuringAttach: false },
  { startMs: 900, expiresDuringAttach: true },
])(
  "HarnessSessionManagerV2 keeps a shared session live while a second thread attaches at $startMs ms",
  ({ startMs }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const first = ThreadId.make("thread-harness-session-manager-attach-idle-a");
        const second = ThreadId.make("thread-harness-session-manager-attach-idle-b");
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: first, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: second, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: first,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust(startMs);
        yield* Ref.set(armed, true);
        const opening = yield* manager
          .open({ threadId: second, harnessSessionId, modelSelection, runtimePolicy })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);
        yield* TestClock.adjust(200);
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        yield* Deferred.succeed(resume, undefined);
        assert.strictEqual(yield* Fiber.join(opening), runtime);
        assert.isTrue(yield* manager.isLive(harnessSessionId));
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 1_000, pauseAttachWrite: { armed, paused, resume } }),
        ),
      );
    }),
);

it.effect.each([
  { resume: "native resume", supportsNativeResume: true, minutes: 2 },
  { resume: "native resume and a viewer", supportsNativeResume: true, viewed: true, minutes: 8 },
  {
    resume: "native resume, its own process and a viewer",
    supportsNativeResume: true,
    shared: false,
    viewed: true,
    minutes: 8,
  },
  { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
  {
    resume: "turn resume but no restart resume",
    supportsNativeResume: true,
    canResumeAfterRestart: false,
    minutes: 30,
  },
  {
    resume: "restart resume and its own idle timeout",
    supportsNativeResume: true,
    canResumeAfterRestart: true,
    runtimeIdleTimeoutMs: 30 * 60_000,
    minutes: 30,
  },
])(
  "HarnessSessionManagerV2 releases an idle session with $resume after $minutes minutes",
  ({
    supportsNativeResume,
    canResumeAfterRestart,
    runtimeIdleTimeoutMs,
    shared = true,
    viewed,
    minutes,
  }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const capabilities = {
        ...CodexCapabilities,
        sessions: {
          ...CodexCapabilities.sessions,
          supportsMultipleHarnessThreadsPerSession: shared,
        },
        turns: { ...CodexCapabilities.turns, supportsNativeResume },
      };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const threadId = ThreadId.make("thread-default-idle-timeout");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        if (viewed) {
          yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
          const thread = { idAllocator, threadId, harnessSessionId, now: yield* DateTime.now };
          const previous = makeHarnessThread({ ...thread, nativeThreadId: "before-clear" });
          yield* runtime.resumeThread({ harnessThread: previous });
          yield* manager.holdForTurnStart(
            { harnessSessionId, harnessThreadId: previous.id, runOrdinal: 1 },
            Effect.void,
          );
          yield* runtime.resumeThread({ harnessThread: makeHarnessThread(thread) });
        }
        yield* TestClock.adjust(minutes * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        // A settlement sweep must not renew the session's idle timer.
        assert.isTrue(
          Option.isSome(yield* manager.get(harnessSessionId, { touchActivity: false })),
        );
        if (viewed) {
          assert.deepEqual(
            (yield* Ref.get(state)).unloadedNativeThreadIds,
            shared ? ["before-clear"] : [],
          );
        }
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(harnessSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities,
            ...(canResumeAfterRestart === undefined ? {} : { canResumeAfterRestart }),
            ...(runtimeIdleTimeoutMs === undefined ? {} : { runtimeIdleTimeoutMs }),
          }),
        ),
      );
    }),
);

it.effect.each(["completed", "stalled"] as const)(
  "HarnessSessionManagerV2 defers idle release for a background compaction up to the pin limit (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-background-compaction");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        const harnessThread = makeHarnessThread({
          idAllocator,
          threadId,
          harnessSessionId,
          now,
        });
        const preparing = yield* runtime.prepareCompaction!({
          harnessThread,
          modelSelection,
        }).pipe(Effect.scoped, Effect.forkChild);

        yield* Deferred.await(started);
        yield* TestClock.adjust("2 minutes");
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        if (outcome === "completed") {
          yield* Deferred.succeed(finish, undefined);
          const prepared = yield* Fiber.join(preparing);
          // A ready copy is lost with its session, so the pin holds until the copy is discarded.
          yield* TestClock.adjust("2 minutes");
          assert.isTrue(yield* manager.isLive(harnessSessionId));
          yield* runtime.discardPreparedCompaction!(prepared!);
        }
        yield* TestClock.adjust(outcome === "stalled" ? "4 minutes" : "2 minutes");
        assert.isFalse(yield* manager.isLive(harnessSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            maxIdlePinMs: 4 * 60_000,
            prepareCompaction: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({
                  nativeThreadId: "copy",
                  sourceNativeThreadId: "native-thread",
                  cutPoint: "cut",
                }),
              ),
          }),
        ),
      );
    }),
);

it.effect.each(["completed", "interrupted"] as const)(
  "HarnessSessionManagerV2 keeps a session while its baseline waits, then releases it (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-turn-start-waits-on-baseline");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
        const harnessThread = makeHarnessThread({
          idAllocator,
          threadId,
          harnessSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const baselineDone = yield* Deferred.make<void>();
        const baselineStarted = yield* Deferred.make<void>();
        const waiting = yield* manager
          .holdForTurnStart(
            { harnessSessionId, harnessThreadId: harnessThread.id, runOrdinal: 1 },
            Deferred.succeed(baselineStarted, undefined).pipe(
              Effect.andThen(Deferred.await(baselineDone)),
            ),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(baselineStarted);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(harnessSessionId));

        if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
        else {
          yield* Deferred.succeed(baselineDone, undefined);
          yield* Fiber.join(waiting);
        }
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(harnessSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);
it.effect("HarnessSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-shutdown-subscription");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      const bufferedSubscription = yield* runtime.subscribeEvents!();
      const activeSubscription = yield* runtime.subscribeEvents!();
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(harnessSessionId));
      assert.isDefined(adapterQueue);
      yield* Queue.offer(adapterQueue!, {
        type: "harness_session.updated",
        driver: CODEX_DRIVER,
        harnessSession: runtime.harnessSession,
      });
      assert.isTrue(Option.isSome(yield* activeSubscription.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      const exit = yield* bufferedSubscription.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("HarnessSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unloads = yield* Queue.unbounded<string>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-harness-stop");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!();
      const collected = yield* subscription.events.pipe(Stream.runCollect, Effect.forkScoped);
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(harnessSessionId));
      assert.isDefined(adapterQueue);
      const harnessThreadId = idAllocator.derive.harnessThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "harness-stop-thread",
      });
      const harnessTurnId = idAllocator.derive.harnessTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "harness-stop-turn",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        harnessThreadId,
        harnessTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "harness_session.updated",
        driver: CODEX_DRIVER,
        harnessSession: {
          ...runtime.harnessSession,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(adapterQueue!);

      const events = Array.from(yield* Fiber.join(collected));
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn.terminal", "harness_session.updated"],
      );
      assert.equal(yield* Queue.take(unloads), "close");
      assert.isTrue(Option.isNone(yield* manager.get(harnessSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, unloads })));
  }),
);

it.effect(
  "HarnessSessionManagerV2 sweeps a released thread's cut-off tool calls once, not once per subscriber",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const sweeps: ToolCallSweepGate = {
        arrivals: yield* Queue.unbounded<ThreadId>(),
        gate: yield* Deferred.make<void>(),
      };
      const subscriberCount = 4;
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-release-sweep");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "harness-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeHarnessThread({ idAllocator, threadId, harnessSessionId, now }),
            },
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        const consumers = yield* Effect.forEach(Array.from({ length: subscriberCount }), () =>
          runtime.subscribeEvents!().pipe(
            Effect.flatMap((subscription) =>
              subscription.events.pipe(Stream.runDrain, Effect.exit, Effect.forkScoped),
            ),
          ),
        );
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(harnessSessionId));
        assert.isDefined(adapterQueue);
        yield* Queue.offer(adapterQueue!, {
          type: "harness_session.updated",
          driver: CODEX_DRIVER,
          harnessSession: { ...runtime.harnessSession, status: "stopped", updatedAt: now },
        });
        yield* Queue.end(adapterQueue!);
        yield* Effect.forEach(consumers, Fiber.join, { discard: true });
        // Every subscriber has closed, so each post-drain sweep has been started.
        yield* Effect.yieldNow;

        // One sweep for the release records and one post-drain sweep for the single thread.
        const sweepsStarted = yield* Queue.size(sweeps.arrivals);
        yield* Deferred.succeed(sweeps.gate, undefined);
        assert.isAtMost(sweepsStarted, 2);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, toolCallSweepGate: sweeps })),
      );
    }),
);

it.effect("a pull request watch started by the current run counts as a pending wake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
    >([]);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-watch-wake");
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const threadCreated = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });

      yield* eventSink.write({
        events: [
          threadCreated,
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "run.created",
            threadId,
            runId,
            nodeId: idAllocator.derive.rootNode({ runId }),
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: makeRun(threadId, runId, now, { status: "running" }),
          },
        ],
      });
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      const captured = (yield* Ref.get(mcpConfigs))[0];
      assert.isDefined(captured);

      const later = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
      const watch: ThreadPullRequestWatch = {
        startedAt: later,
        headSha: "abc123",
        failedChecks: [],
        passed: false,
        passedChecks: [],
        checksPending: true,
        remarksThrough: later,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const hasPendingWakeWith = Effect.fnUntraced(function* (
        fields: Pick<ThreadPullRequestLink, "watch" | "endedWatch">,
      ) {
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "thread.pull-request-synced",
              threadId,
              occurredAt: now,
              payload: {
                ...threadCreated.payload,
                pullRequests: [
                  {
                    host: "github.com",
                    repository: "xdevhq/xcode",
                    number: 1,
                    url: "https://github.com/xdevhq/xcode/pull/1",
                    source: "agent",
                    linkedAt: later,
                    snapshot: null,
                    stack: null,
                    ...fields,
                  },
                ],
              },
            },
          ],
        });
        return yield* captured!.hasPendingWake!;
      });

      assert.isFalse(yield* hasPendingWakeWith({}));
      assert.isFalse(yield* hasPendingWakeWith({ endedWatch: watch }));
      assert.isTrue(yield* hasPendingWakeWith({ watch }));
      // These can all stop waiting without news, which would leave a paused goal stuck.
      const { checksPending: _unread, ...unreadWatch } = watch;
      for (const silent of [
        { ...watch, checksPending: false },
        unreadWatch,
        { ...watch, checksAwaitedSince: later },
        { ...watch, passed: true, passedChecks: ["test"] },
      ]) {
        assert.isFalse(yield* hasPendingWakeWith({ watch: silent }));
      }
      const untilMerged = { watch: { ...unreadWatch, until: "merged" as const } };
      assert.isTrue(yield* hasPendingWakeWith(untilMerged));

      // The agent merged it itself: the read under way ends the watch without a wake.
      const { byThread } = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      const merged = (number: number) =>
        new Map([["merge", { named: new Set([number]), succeeded: true }]]);
      byThread.set(threadId, merged(1));
      assert.isFalse(yield* hasPendingWakeWith(untilMerged));
      byThread.set(threadId, merged(2));
      assert.isTrue(yield* hasPendingWakeWith(untilMerged));
      byThread.delete(threadId);

      const earlier = DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }));
      const olderWatch = { ...watch, startedAt: earlier };
      assert.isFalse(yield* hasPendingWakeWith({ watch: olderWatch }));
      assert.isTrue(yield* hasPendingWakeWith({ watch: { ...olderWatch, requestedAt: later } }));

      // A goal woken by its own watch waits for it again in the next run.
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "harness-thread.updated",
            threadId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: {
              ...makeHarnessThread({ idAllocator, threadId, harnessSessionId, now }),
              goal: { objective: "Land the PR", status: "active", startedAt: earlier },
            },
          },
        ],
      });
      assert.isTrue(yield* hasPendingWakeWith({ watch: olderWatch }));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect(
  "HarnessSessionManagerV2 issues MCP credentials before opening and revokes them on close",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-mcp");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.threadId, threadId);
        assert.equal(captured?.harnessInstanceId, modelSelection.instanceId);
        assert.equal(captured?.endpoint, "http://127.0.0.1:43123/mcp");
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const resolved = yield* registry.resolve(token!);
        assert.equal(resolved?.thread.threadId, threadId);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["preview", "orchestration", "worktree", "pull-requests", "terminal", "issues"]),
        );

        assert.isFalse(yield* captured!.hasPendingWake!);

        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const nodeId = idAllocator.derive.rootNode({ runId });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRun(threadId, runId, now, { status: "completed" }),
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "subagent.updated",
              threadId,
              nodeId,
              harnessInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId,
                parentNodeId: nodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver: CODEX_DRIVER,
                harnessInstanceId: modelSelection.instanceId,
                harnessThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Delegated work",
                title: null,
                model: null,
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });
        assert.isTrue(yield* captured!.hasPendingWake!);

        yield* manager.close(harnessSessionId);
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "HarnessSessionManagerV2 withholds the preview capability when agent browser access is off",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-no-browser");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.browserToolsAvailable, false);
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token!);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["orchestration", "worktree", "pull-requests", "terminal", "issues"]),
        );

        yield* manager.close(harnessSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            serverSettingsLayer: ServerSettings.layerTest({
              enableAgentBrowserAccess: false,
            }).pipe(Layer.orDie),
          }),
        ),
      );
    }),
);

it.effect("HarnessSessionManagerV2 honors a project browser-access opt-out", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("HarnessSessionManagerV2 terminal detach revokes the thread's MCP credential", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpHarnessSession.McpHarnessSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-terminal-detach");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token!));

      yield* manager.detach({
        harnessSessionId,
        threadId,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      });
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
])(
  "HarnessSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
  ({ normalizeThreadLoadModelSelection }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listening = yield* Ref.make(true);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "harness-session-manager-shared-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "harness-session-manager-shared-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "harness-session-manager-shared-runtime-b",
          projectId,
        });
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const firstHarnessThread = makeHarnessThread({
          idAllocator,
          threadId: firstThreadId,
          harnessSessionId,
          now,
        });
        const secondHarnessThread = makeHarnessThread({
          idAllocator,
          threadId: secondThreadId,
          harnessSessionId,
          now,
          nativeThreadId: "native-thread-second",
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "harness-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstHarnessThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "harness-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.harnessTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                harnessThreadId: firstHarnessThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const firstRuntime = yield* manager.open({
          threadId: firstThreadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        const secondRuntime = yield* manager.open({
          threadId: secondThreadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeSecondThread = secondRuntime.resumeThread({
          harnessThread: secondHarnessThread,
          threadId: secondThreadId,
          modelSelection: {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          runtimePolicy,
        });
        yield* resumeSecondThread;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        let resumeCount = 1;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThread = (yield* projectionStore.getThreadProjection(secondThreadId)).thread;
        const turnEvents = (yield* Ref.get(state)).eventQueues.get(String(harnessSessionId));
        assert.isDefined(turnEvents);
        for (const [index, effort] of ["medium", "high", "medium"].entries()) {
          const selection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: effort }],
          } satisfies ModelSelection;
          yield* secondRuntime.resumeThread({
            harnessThread: secondHarnessThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy,
          });
          const ordinal = index + 1;
          const runId = idAllocator.derive.run({ threadId: secondThreadId, ordinal });
          yield* secondRuntime.startTurn({
            appThread,
            threadId: secondThreadId,
            runId,
            runOrdinal: ordinal,
            harnessTurnOrdinal: ordinal,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            harnessThread: secondHarnessThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({
                threadId: secondThreadId,
                ordinal,
              }),
              text: "turn",
              attachments: [],
            },
            modelSelection: selection,
            runtimePolicy,
          });
          const subscription = yield* secondRuntime.subscribeEvents!();
          const terminal = yield* subscription.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Queue.offer(turnEvents!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            harnessThreadId: secondHarnessThread.id,
            harnessTurnId: idAllocator.derive.harnessTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: `native-effort-turn-${ordinal}`,
            }),
            runOrdinal: ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(terminal);
          if (normalizeThreadLoadModelSelection === undefined && index > 0) resumeCount++;
          assert.equal((yield* Ref.get(state)).resumeCount, resumeCount, `${effort} effort reload`);
        }
        // The viewer returns while a dev server is still keeping both idle timers alive.
        yield* TestClock.adjust("3 minutes");
        yield* (yield* ThreadViewers.ThreadViewers).view(secondThreadId);
        yield* Ref.set(listening, false);
        yield* TestClock.adjust("3 minutes");
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, resumeCount);
        yield* secondRuntime.resumeThread({
          harnessThread: secondHarnessThread,
          threadId: secondThreadId,
          modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        const subscribe = firstRuntime.subscribeEvents;
        assert.isDefined(subscribe);
        if (subscribe === undefined) return;
        const firstSubscription = yield* subscribe();
        const secondSubscription = yield* subscribe();
        const queue = (yield* Ref.get(state)).eventQueues.get(String(harnessSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "harness_session.updated",
          driver: CODEX_DRIVER,
          harnessSession: firstRuntime.harnessSession,
        });
        const received = yield* Effect.all([
          firstSubscription.events.pipe(Stream.runHead),
          secondSubscription.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(received.every(Option.isSome));
        assert.isTrue(
          received.every(
            (event) => Option.isSome(event) && event.value.type === "harness_session.updated",
          ),
        );

        yield* manager.detach({ harnessSessionId, threadId: secondThreadId });
        yield* manager.open({
          threadId: secondThreadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

        const reloadCases = [
          {
            name: "other model options",
            harnessThread: secondHarnessThread,
            selection: {
              ...modelSelection,
              options: [{ id: "serviceTier", value: "priority" }],
            },
            policy: runtimePolicy,
          },
          {
            name: "runtime policy",
            harnessThread: secondHarnessThread,
            selection: modelSelection,
            policy: { ...runtimePolicy, interactionMode: "plan" },
          },
        ] satisfies ReadonlyArray<{
          name: string;
          harnessThread: OrchestrationV2HarnessThread;
          selection: ModelSelection;
          policy: HarnessAdapter.HarnessAdapterRuntimePolicy;
        }>;
        for (const { name, harnessThread, selection, policy } of reloadCases) {
          const before = (yield* Ref.get(state)).resumeCount;
          yield* secondRuntime.resumeThread({
            harnessThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy: policy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, before + 1, `${name} did not reload`);
        }

        // Undecodable, so a detach that reads finished turns fails to interrupt the running one.
        yield* sql`INSERT INTO orchestration_v2_projection_harness_turns
          (harness_turn_id, thread_id, harness_thread_id, node_id, ordinal, status, payload_json)
          VALUES ('finished-turn', ${firstThreadId}, ${firstHarnessThread.id}, 'finished-node', 0,
            'completed', '{}')`;
        yield* manager.detach({ harnessSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(harnessSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);

        yield* manager.detach({ harnessSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          Layer.merge(
            layerTest({
              state,
              ...(normalizeThreadLoadModelSelection === undefined
                ? {}
                : { normalizeThreadLoadModelSelection }),
              portDiscoveryLayer: PortScanner.layerTestWith({
                hasAgentServerForThreads: () => Ref.get(listening),
              }),
              serverSettingsLayer: ServerSettings.layerTest(),
            }),
            layerTestDatabase,
          ),
        ),
      );
    }),
);

it.effect(
  "HarnessSessionManagerV2 rejects a second thread when the harness runtime is exclusive",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "harness-session-manager-exclusive-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "harness-session-manager-exclusive-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "harness-session-manager-exclusive-runtime-b",
          projectId,
        });
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });

        yield* manager.open({
          threadId: firstThreadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        const error = yield* manager
          .open({
            threadId: secondThreadId,
            harnessSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "HarnessSessionOpenError");
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect.each([
  { kind: "exclusive", capabilities: ExclusiveCapabilities, reopen: true },
  { kind: "shared", capabilities: CodexCapabilities, reopen: false },
])("handles a workspace change for $kind sessions", ({ capabilities, reopen }) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped();
    yield* Effect.gen(function* () {
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("thread-relocated-workspace");
      const harnessSessionId = idAllocator.derive.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      const input = { threadId, harnessSessionId, modelSelection, runtimePolicy };
      const original = yield* manager.open(input);
      const moved = { ...input, runtimePolicy: { ...runtimePolicy, cwd } };
      const error = yield* manager
        .open({ ...moved, expectedDriver: HarnessDriverKind.make("antigravity") })
        .pipe(Effect.flip);
      assert.equal(error._tag, "HarnessSessionOpenError");
      assert.strictEqual(yield* manager.open(input), original);
      if (reopen) {
        const harnessThread = makeHarnessThread({
          idAllocator,
          threadId,
          harnessSessionId,
          now: yield* DateTime.now,
        });
        const busy = yield* manager.holdForTurnStart(
          { harnessSessionId, harnessThreadId: harnessThread.id, runOrdinal: 1 },
          manager.open(moved).pipe(Effect.flip),
        );
        assert.instanceOf(busy, HarnessSessionManager.HarnessSessionOpenError);
        assert.include(String(busy.cause), "busy in the previous working directory");
        assert.strictEqual(yield* manager.open(input), original);
      }
      const replacement = yield* manager.open(moved);
      assert.equal(replacement !== original, reopen);
      assert.equal(replacement.harnessSession.cwd, reopen ? cwd : runtimePolicy.cwd);
      assert.strictEqual(yield* manager.open(moved), replacement);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, capabilities })));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make(`thread-${workspaceState}-workspace`);
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const error = yield* manager
          .open({
            threadId,
            harnessSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, HarnessWorkspaceMissingError);
        assert.equal(error.message, missingWorkspaceMessage(cwd));
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Option.isNone(yield* manager.get(harnessSessionId)));
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).harnessSessions,
          [],
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("issues X Code's checklist only to harnesses without a checklist of their own", () =>
  Effect.gen(function* () {
    const native = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
    });
    assert.isFalse(native?.capabilities?.has("checklist"));
    const withoutChecklist = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      capabilities: {
        ...CodexCapabilities,
        planning: { ...CodexCapabilities.planning, emitsTodoList: false },
      },
    });
    assert.isTrue(withoutChecklist?.capabilities?.has("checklist"));
  }),
);

it.effect.each([false, true])(
  "replaces a session-scoped instruction process before a changed next turn (resume=%s)",
  (resume) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const opened: Array<HarnessAdapter.HarnessAdapterOpenSessionInput> = [];
      const snapshot = {
        configurationHash: "config-a",
        resourceRevision: "role-a",
        memoryEpoch: 0,
        roleInstructions: "Investigate the code",
        toolIds: [],
        skillIds: [],
      };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const threadId = ThreadId.make("instruction-replacement");
        const now = yield* DateTime.now;
        const harnessSessionId = yield* ids.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const first = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: snapshot,
        });
        const reused = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: { ...snapshot },
        });
        assert.strictEqual(reused, first);
        const replacement = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: {
            ...snapshot,
            resourceRevision: "role-b",
            roleInstructions: "Review the code",
          },
          initialNativeThreadId: "old-native-thread",
          resumeFromSession: first.harnessSession,
        });
        assert.notStrictEqual(replacement, first);
        assert.equal(replacement.instructionRevisionReplaced, true);
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.equal(opened[1]?.instructionSnapshot?.roleInstructions, "Review the code");
        assert.equal(opened[1]?.initialNativeThreadId, undefined);
        assert.equal(opened[1]?.resumeFromSession, undefined);
        const retry = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: {
            ...snapshot,
            resourceRevision: "role-b",
            roleInstructions: "Review the code",
          },
        });
        assert.strictEqual(retry, replacement);
        assert.equal(retry.instructionRevisionReplaced, true);
        yield* retry.ensureThread({ threadId, modelSelection, runtimePolicy }).pipe(Effect.ignore);
        assert.equal(retry.instructionRevisionReplaced, true);
        const runId = ids.derive.run({ threadId, ordinal: 1 });
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const turnInput = {
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          harnessTurnOrdinal: 1,
          attemptId: ids.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: ids.derive.rootNode({ runId }),
          harnessThread: makeHarnessThread({
            idAllocator: ids,
            threadId,
            harnessSessionId,
            now,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* ids.allocate.message({ threadId, ordinal: 1 }),
            text: "Review",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        } satisfies HarnessAdapter.HarnessAdapterTurnInput;
        if (resume) {
          const { message, ...resumeInput } = turnInput;
          yield* retry.resumeTurn!({ ...resumeInput, messageId: message.messageId });
        } else {
          yield* retry.startTurn(turnInput);
        }
        assert.equal(retry.instructionRevisionReplaced, undefined);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: {
              ...CodexCapabilities,
              instructionDelivery: { mode: "session", supportsSessionReplacement: true },
            },
            beforeOpen: (input) =>
              Effect.sync(() => {
                opened.push(input);
              }),
          }),
        ),
      );
    }),
);

it.effect(
  "blocks instruction revision replacement while another logical thread owns the process",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const snapshot = {
        configurationHash: "config-a",
        resourceRevision: "role-a",
        memoryEpoch: 0,
        roleInstructions: "Investigate",
        toolIds: [],
        skillIds: [],
      };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const firstThread = ThreadId.make("instruction-owner");
        const secondThread = ThreadId.make("instruction-other");
        const now = yield* DateTime.now;
        const harnessSessionId = yield* ids.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId: firstThread,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: firstThread, now }),
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: secondThread, now }),
          ],
        });
        yield* manager.open({
          threadId: firstThread,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: snapshot,
        });
        const ordinary = yield* Effect.result(
          manager.open({
            threadId: secondThread,
            harnessSessionId,
            modelSelection,
            runtimePolicy,
          }),
        );
        assert.equal(ordinary._tag, "Failure");
        yield* manager.open({
          threadId: secondThread,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: snapshot,
        });
        const changed = yield* Effect.result(
          manager.open({
            threadId: firstThread,
            harnessSessionId,
            modelSelection,
            runtimePolicy,
            instructionSnapshot: { ...snapshot, resourceRevision: "role-b" },
          }),
        );
        assert.equal(changed._tag, "Failure");
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: {
              ...CodexCapabilities,
              instructionDelivery: { mode: "session", supportsSessionReplacement: true },
              sessions: {
                ...CodexCapabilities.sessions,
                supportsMultipleHarnessThreadsPerSession: true,
              },
            },
          }),
        ),
      );
    }),
);

it.effect("keeps an external runtime live when explicit termination is unconfirmed", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const threadId = ThreadId.make("unconfirmed-external-termination");
      const now = yield* DateTime.now;
      const harnessSessionId = yield* ids.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
      });
      yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
      assert.equal((yield* Effect.result(manager.close(harnessSessionId)))._tag, "Failure");
      assert.equal(yield* manager.isLive(harnessSessionId), true);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          terminateSession: unimplemented("Native termination was not confirmed"),
        }),
      ),
    );
  }),
);

it.effect("a delayed failed-runtime release cannot replace a successor session generation", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const closingReached = yield* Deferred.make<void>();
    const resumeClose = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("delayed-old-runtime-release");
      const now = yield* DateTime.now;
      const harnessSessionId = yield* ids.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
      });
      const first = yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      const releasing = yield* manager
        .release({ harnessSessionId, reason: "runtime_error", detail: "Old process failed" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(closingReached);
      const successor = yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      assert.notEqual(
        successor.harnessSession.instructionRuntimeId,
        first.harnessSession.instructionRuntimeId,
      );
      yield* Deferred.succeed(resumeClose, undefined);
      yield* Fiber.join(releasing);
      const current = (yield* projectionStore.getThreadProjection(threadId)).harnessSessions.find(
        (session) => session.id === harnessSessionId,
      );
      assert.equal(current?.instructionRuntimeId, successor.harnessSession.instructionRuntimeId);
      assert.equal(current?.status, "ready");
      assert.equal(current?.lastError, null);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hangSessionScopeClose: true,
          scopeCloseReached: closingReached,
          scopeCloseGate: resumeClose,
        }),
      ),
    );
  }),
);

it.effect("a delayed logical-thread attachment cannot rewind a successor generation", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const armed = yield* Ref.make(false);
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("delayed-attach-origin");
      const secondThreadId = ThreadId.make("delayed-attach-target");
      const now = yield* DateTime.now;
      const harnessSessionId = yield* ids.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: secondThreadId, now }),
        ],
      });
      const first = yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* Ref.set(armed, true);
      const attaching = yield* first
        .ensureThread({
          threadId: secondThreadId,
          title: "second",
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(paused);
      yield* manager.release({ harnessSessionId, reason: "runtime_error" });
      const successor = yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(attaching);
      const current = (yield* store.getThreadProjection(threadId)).harnessSessions.find(
        (s) => s.id === harnessSessionId,
      );
      assert.equal(current?.instructionRuntimeId, successor.harnessSession.instructionRuntimeId);
      assert.isTrue(Option.isSome(yield* manager.get(harnessSessionId)));
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60000, pauseAttachWrite: { armed, paused, resume } }),
      ),
    );
  }),
);

it.effect.each(["session", "turn", "irreplaceable"] as const)(
  "catalog revision drift is handled by the provider's MCP delivery mode: %s",
  (deliveryMode) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const restart = yield* Ref.make(false);
      const calls: string[] = [];
      const coordinator = Layer.mock(McpCatalogApplicationService)({
        setUndecidedHandler: () => undefined,
        requiresRestart: () => Ref.get(restart),
        prepareNativeRuntime: () =>
          Ref.set(restart, false).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                calls.push("stage");
              }),
            ),
          ),
        drain: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const configs = yield* McpHarnessSessions.McpHarnessSessions;
        const threadId = ThreadId.make("catalog-replacement");
        const now = yield* DateTime.now;
        const harnessSessionId = yield* ids.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const first = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        const firstConfig = yield* configs.read(threadId);
        yield* Ref.set(restart, true);
        const next = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        if (deliveryMode !== "session") {
          assert.strictEqual(next, first);
          assert.equal((yield* Ref.get(state)).openCount, 1);
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          assert.deepEqual(calls, ["stage", "native-open"]);
          assert.strictEqual(yield* configs.read(threadId), firstConfig);
          return;
        }
        assert.notStrictEqual(next, first);
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.deepEqual(calls, ["stage", "native-open", "stage", "native-open"]);
        assert.notEqual(
          (yield* configs.read(threadId))?.harnessSessionId,
          firstConfig?.harnessSessionId,
        );
        assert.equal(
          yield* registry.resolve(firstConfig!.authorizationHeader.replace(/^Bearer\s+/, "")),
          undefined,
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60000,
            catalogApplicationLayer: coordinator,
            ...(deliveryMode !== "session"
              ? {
                  capabilities: {
                    ...CodexCapabilities,
                    tools: {
                      ...CodexCapabilities.tools,
                      ...(deliveryMode === "turn" ? { appliesMcpCatalogOnTurn: true } : {}),
                    },
                    instructionDelivery: { mode: "turn", supportsSessionReplacement: false },
                  },
                }
              : {}),
            beforeOpen: () =>
              Effect.sync(() => {
                calls.push("native-open");
              }),
          }),
        ),
      );
    }),
);

it.effect.each([false, true])(
  "catalog drift keeps a sibling-owned native runtime and its messages (instruction drift %s)",
  (changeInstructions) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const restart = yield* Ref.make(false);
      const prepared = yield* Ref.make<
        ReadonlyArray<{ readonly threadId: ThreadId; readonly runtimeId: string }>
      >([]);
      const coordinator = Layer.mock(McpCatalogApplicationService)({
        setUndecidedHandler: () => undefined,
        requiresRestart: () => Ref.get(restart),
        prepareNativeRuntime: ({ threadId, runtimeId }) =>
          Ref.update(prepared, (all) => [...all, { threadId, runtimeId }]),
        drain: () => Effect.void,
      });
      const snapshot = {
        configurationHash: "a",
        resourceRevision: "a",
        memoryEpoch: 0,
        roleInstructions: "Investigate",
        toolIds: [],
        skillIds: [],
      };
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const firstThread = ThreadId.make("catalog-owner");
        const siblingThread = ThreadId.make("catalog-sibling");
        const now = yield* DateTime.now;
        const harnessSessionId = yield* ids.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId: firstThread,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: firstThread, now }),
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: siblingThread, now }),
          ],
        });
        yield* manager.open({
          threadId: firstThread,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: snapshot,
        });
        yield* manager.open({
          threadId: siblingThread,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
          instructionSnapshot: snapshot,
        });
        // A thread that joins a running process needs its own server list too.
        const [first, sibling, ...rest] = yield* Ref.get(prepared);
        assert.deepEqual([first?.threadId, sibling?.threadId], [firstThread, siblingThread]);
        assert.equal(sibling?.runtimeId, first?.runtimeId);
        assert.isEmpty(rest);
        yield* Ref.set(restart, true);
        const changed = yield* manager
          .open({
            threadId: firstThread,
            harnessSessionId,
            modelSelection,
            runtimePolicy,
            instructionSnapshot: changeInstructions
              ? { ...snapshot, resourceRevision: "b" }
              : snapshot,
          })
          .pipe(Effect.exit);
        assert.equal(changed._tag, changeInstructions ? "Failure" : "Success");
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60000,
            catalogApplicationLayer: coordinator,
            capabilities: {
              ...CodexCapabilities,
              instructionDelivery: { mode: "session", supportsSessionReplacement: true },
              sessions: {
                ...CodexCapabilities.sessions,
                supportsMultipleHarnessThreadsPerSession: true,
              },
            },
          }),
        ),
      );
    }),
);

it.effect.each(["interrupt", "finish"] as const)(
  "superseded native candidate %s preserves a successful successor's MCP identity and receipt",
  (completion) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const candidateStarted = yield* Deferred.make<void>();
      const candidateResume = yield* Deferred.make<void>();
      let blockedId: HarnessSessionId | undefined;
      const coordinator = Layer.mock(McpCatalogApplicationService)({
        setUndecidedHandler: () => undefined,
        requiresRestart: () => Effect.succeed(false),
        prepareNativeRuntime: () => Effect.void,
        drain: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const configs = yield* McpHarnessSessions.McpHarnessSessions;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const threadId = ThreadId.make("catalog-rollback");
        const now = yield* DateTime.now;
        const firstId = yield* ids.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        const candidateId = yield* ids.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        const successorId = yield* ids.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        blockedId = candidateId;
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        yield* manager.open({
          threadId,
          harnessSessionId: firstId,
          modelSelection,
          runtimePolicy,
        });
        const candidate = yield* manager
          .open({ threadId, harnessSessionId: candidateId, modelSelection, runtimePolicy })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(candidateStarted);
        yield* manager.open({
          threadId,
          harnessSessionId: successorId,
          modelSelection,
          runtimePolicy,
        });
        const successor = yield* configs.read(threadId);
        assert.ok(successor);
        yield* configs.acknowledgeCatalogEndpoint(successor);
        if (completion === "interrupt") yield* Fiber.interrupt(candidate);
        else {
          yield* Deferred.succeed(candidateResume, undefined);
          assert.equal((yield* Fiber.join(candidate))._tag, "Failure");
        }
        assert.strictEqual(yield* configs.read(threadId), successor);
        assert.strictEqual(yield* configs.readCatalogEndpointReceipt(threadId), successor);
        assert.ok(yield* registry.resolve(successor.authorizationHeader.replace(/^Bearer\s+/, "")));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60000,
            catalogApplicationLayer: coordinator,
            beforeOpen: (input) =>
              input.harnessSessionId === blockedId
                ? Deferred.succeed(candidateStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(candidateResume)),
                  )
                : Effect.void,
          }),
        ),
      );
    }),
);

it.effect("rejects a workspace on a disconnected drive before opening a harness session", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped();
    // Windows answers stat on a disconnected mapped drive with errno UNKNOWN, not ENOENT.
    const layerDisconnectedDrive = Layer.succeed(FileSystem.FileSystem, {
      ...fileSystem,
      stat: (path) =>
        path === cwd
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "stat",
                pathOrDescriptor: path,
              }),
            )
          : fileSystem.stat(path),
    });
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("thread-disconnected-workspace");
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      const result = yield* manager
        .open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd },
        })
        .pipe(Effect.result);
      assert.equal((yield* Ref.get(state)).openCount, 0);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, HarnessWorkspaceMissingError);
      }
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, fileSystemLayer: layerDisconnectedDrive }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("HarnessSessionManagerV2 withholds device tools while device support is off", () =>
  Effect.gen(function* () {
    const global = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      global?.capabilities?.has("device"),
      "global agent device access granted device tools with device support off",
    );
    const project = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      project?.capabilities?.has("device"),
      "project agent device access granted device tools with device support off",
    );
    const missingProject = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
      projectExists: false,
    });
    assert.isFalse(
      missingProject?.capabilities?.has("device"),
      "agent device access granted device tools with device support off for a missing project",
    );
  }),
);

// regression: the four-hour idle pin cap killed background work that dies with its process
it.effect(
  "HarnessSessionManagerV2 defers idle release while an attached thread has a listening agent server, and releases on stop or detach",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listeningThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const eventStreamsEnded = yield* Queue.unbounded<HarnessSessionId>();
      const portDiscoveryLayer = PortScanner.layerTestWith({
        hasAgentServerForThreads: (threadIds) =>
          Ref.get(listeningThreads).pipe(
            Effect.map((active) => [...threadIds].some((id) => active.has(id))),
            Effect.tap((found) => Queue.offer(probes, found)),
          ),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "harness-session-manager-dev-server-pin",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "harness-session-manager-dev-server-pin",
          projectId,
        });
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });

        const nextIdleCheck = TestClock.adjust("1 minute").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
            ),
          ),
        );

        // Stays alive across idle checks even past maxIdlePinMs while the dev server listens.
        for (let minute = 0; minute < 5; minute += 1) {
          assert.equal(yield* nextIdleCheck, "probed");
        }
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        // Once the dev server stops, the next idle check releases the session.
        yield* Ref.set(listeningThreads, new Set());
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* Queue.take(eventStreamsEnded), harnessSessionId);
        assert.isFalse(yield* manager.isLive(harnessSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        // Explicit detach (settle/archive) still releases immediately even while a server listens.
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        yield* manager.detach({ harnessSessionId, threadId, detail: "Thread settled." });
        assert.isFalse(yield* manager.isLive(harnessSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            maxIdlePinMs: 2 * 60_000,
            backgroundTasksEndWithProcess: false,
            eventStreamsEnded,
            portDiscoveryLayer,
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect(
  "HarnessSessionManagerV2 defers idle release while a delegated task will still wake the thread",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const probes = yield* Queue.unbounded<void>();
      const eventStreamsEnded = yield* Queue.unbounded<HarnessSessionId>();

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-delegate-pin");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const nodeId = idAllocator.derive.rootNode({ runId });
        const writeTask = Effect.fnUntraced(function* (status: "running" | "completed") {
          const done = status === "completed";
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "subagent.updated",
                threadId,
                nodeId,
                harnessInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: nodeId,
                  threadId,
                  runId,
                  parentNodeId: nodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  harnessInstanceId: modelSelection.instanceId,
                  harnessThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Delegated work",
                  title: null,
                  model: null,
                  ...(done
                    ? { completionDelivery: { state: "delivered", observedByRunId: null } }
                    : {}),
                  status,
                  result: done ? "Done." : null,
                  startedAt: now,
                  completedAt: done ? now : null,
                  updatedAt: now,
                },
              },
            ],
          });
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRun(threadId, runId, now, { status: "completed" }),
            },
          ],
        });
        yield* writeTask("running");
        yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });

        const nextIdleCheck = TestClock.adjust("30 minutes").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
            ),
          ),
        );
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* nextIdleCheck, "probed");
        assert.isTrue(yield* manager.isLive(harnessSessionId));

        yield* writeTask("completed");
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* Queue.take(eventStreamsEnded), harnessSessionId);
        assert.isFalse(yield* manager.isLive(harnessSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            canResumeAfterRestart: true,
            runtimeIdleTimeoutMs: 30 * 60_000,
            backgroundTasksEndWithProcess: false,
            hasPendingBackgroundWork: Queue.offer(probes, undefined).pipe(Effect.as(false)),
            eventStreamsEnded,
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect("HarnessSessionManagerV2 refreshes a pinned idle session on command_output.delta", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const probes = yield* Queue.unbounded<boolean>();
    const appended = yield* Queue.unbounded<string>();
    const eventStreamsEnded = yield* Queue.unbounded<HarnessSessionId>();
    const hasPendingBackgroundWork = Queue.offer(probes, true).pipe(Effect.as(true));
    const commandOutputLayer = Layer.succeed(CommandOutputHub.CommandOutputHub, {
      append: ({ chunk }) => Queue.offer(appended, chunk).pipe(Effect.asVoid),
      finish: () => Effect.void,
      subscribe: () => Stream.empty,
      withLiveOutput: Effect.succeed,
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "harness-session-manager-delta-pin",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "harness-session-manager-delta-pin",
        projectId,
      });
      const harnessSessionId = yield* idAllocator.allocate.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
        threadId,
      });
      const itemId = idAllocator.derive.turnItemFromHarnessItem({
        driver: CODEX_DRIVER,
        nativeItemId: "sh_long",
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
      const events = (yield* Ref.get(state)).eventQueues.get(String(harnessSessionId))!;
      const emitDelta = (chunk: string) =>
        Queue.offer(events, {
          type: "command_output.delta",
          driver: CODEX_DRIVER,
          threadId,
          itemId,
          chunk,
        }).pipe(Effect.andThen(Queue.take(appended)));
      const nextIdleCheck = TestClock.adjust("1 minute").pipe(
        Effect.andThen(
          Effect.raceFirst(
            Queue.take(probes).pipe(Effect.as("probed" as const)),
            Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
          ),
        ),
      );

      // Delta output refreshes a pinned idle session so active background shells stay live past maxIdlePinMs.
      for (const chunk of ["step 1\n", "step 2\n", "step 3\n"]) {
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* emitDelta(chunk), chunk);
      }
      assert.isTrue(yield* manager.isLive(harnessSessionId));

      // Once silent for maxIdlePinMs, the pin expires and releases the session.
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* Queue.take(eventStreamsEnded), harnessSessionId);
      assert.isFalse(yield* manager.isLive(harnessSessionId));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          capabilities: ExclusiveCapabilities,
          idleTimeoutMs: 60_000,
          maxIdlePinMs: 2 * 60_000,
          backgroundTasksEndWithProcess: false,
          hasPendingBackgroundWork,
          eventStreamsEnded,
          commandOutputLayer,
        }),
      ),
      Effect.scoped,
    );
  }),
);

it.effect(
  "HarnessSessionManagerV2 archives a delivered delegated child only once across parent detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread-harness-session-manager-archive-once-parent");
        const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        const childThreadId = ThreadId.make("thread-harness-session-manager-archive-once-child");
        const childRunId = idAllocator.derive.run({ threadId: childThreadId, ordinal: 1 });
        const taskId = idAllocator.derive.rootNode({ runId: childRunId });
        const forkThreadId = ThreadId.make("thread-harness-session-manager-archive-once-fork");
        const childHarnessThread = makeHarnessThread({
          idAllocator,
          threadId: childThreadId,
          harnessSessionId,
          now,
          nativeThreadId: "native-archive-once-child",
        });
        const childCreated = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId: childThreadId,
          now,
          delegatedBy: parentThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
            {
              ...childCreated,
              payload: { ...childCreated.payload, forkedFrom: { type: "node", nodeId: taskId } },
            },
            yield* makeThreadCreatedEvent({ idAllocator, threadId: forkThreadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
              type: "harness-thread.updated",
              threadId: childThreadId,
              occurredAt: now,
              payload: childHarnessThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
              type: "subagent.updated",
              threadId: parentThreadId,
              nodeId: taskId,
              harnessInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                origin: "app_owned",
                createdBy: "agent",
                driver: CODEX_DRIVER,
                harnessInstanceId: modelSelection.instanceId,
                harnessThreadId: childHarnessThread.id,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Delegated work",
                title: null,
                model: null,
                completionDelivery: { state: "delivered", observedByRunId: null },
                status: "completed",
                result: "Done.",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });

        // Each parent detach (settle, release, handoff) walks the parent's delegated children.
        const archivesOfChild = Effect.gen(function* () {
          yield* manager.open({
            threadId: parentThreadId,
            harnessSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.detach({ harnessSessionId, threadId: parentThreadId });
          return (yield* Queue.clear(unloads)).filter(
            (unload) => unload === "archive:native-archive-once-child",
          ).length;
        });
        assert.equal(yield* archivesOfChild, 1);
        // Codex already moved the rollout to archived_sessions; a second
        // thread/archive fails with "no rollout found for thread id".
        assert.equal(yield* archivesOfChild, 0);

        // A native fork of the archived child unarchives it; the next detach archives it again.
        const session = yield* manager.open({
          threadId: forkThreadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* session.forkThread({
          sourceHarnessThread: childHarnessThread,
          targetThreadId: forkThreadId,
        });
        assert.equal(yield* archivesOfChild, 1);
        assert.equal(yield* archivesOfChild, 0);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
    }),
);

it.effect(
  "HarnessSessionManagerV2 archives a settled child delegated from a linked environment",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-linked-child");
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
        yield* eventSink.write({
          events: [
            {
              ...created,
              payload: {
                ...created.payload,
                // The parent thread and its task record exist only in the linked environment.
                delegatedFrom: {
                  environmentId: EnvironmentId.make("linked-environment"),
                  threadId: ThreadId.make("thread-parent-in-linked-environment"),
                  title: "Parent",
                },
                settledOverride: "settled",
                settledAt: now,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "harness-thread.updated",
              threadId,
              occurredAt: now,
              payload: makeHarnessThread({
                idAllocator,
                threadId,
                harnessSessionId,
                now,
                nativeThreadId: "native-linked-child",
              }),
            },
          ],
        });
        yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
        yield* manager.detach({ harnessSessionId, threadId });
        assert.deepEqual(yield* Queue.clear(unloads), ["archive:native-linked-child"]);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
    }),
);

it.effect(
  "HarnessSessionManagerV2 archives an unsettled child of a linked environment only once its run ends",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-linked-child-run");
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
        yield* eventSink.write({
          events: [
            {
              ...created,
              payload: {
                ...created.payload,
                delegatedFrom: {
                  environmentId: EnvironmentId.make("linked-environment"),
                  threadId: ThreadId.make("thread-parent-in-linked-environment"),
                  title: "Parent",
                },
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "harness-thread.updated",
              threadId,
              occurredAt: now,
              payload: makeHarnessThread({
                idAllocator,
                threadId,
                harnessSessionId,
                now,
                nativeThreadId: "native-linked-child",
              }),
            },
          ],
        });
        for (const [status, unload] of [
          ["running", "unload:native-linked-child"],
          ["completed", "archive:native-linked-child"],
        ] as const) {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: status === "running" ? "run.created" : "run.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: makeRun(threadId, runId, now, { status }),
              },
            ],
          });
          yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
          yield* manager.detach({ harnessSessionId, threadId });
          assert.deepEqual(yield* Queue.clear(unloads), [unload]);
        }
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
    }),
);

it.effect(
  "HarnessSessionManagerV2 marks a shared session stopped after its last thread idle-unloads",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      const deferOnce = yield* Ref.make(true);
      const releaseRecorded = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-shared-idle-stop");
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const harnessThread = makeHarnessThread({
          idAllocator,
          threadId,
          harnessSessionId,
          now,
          nativeThreadId: "native-shared-idle-stop",
        });
        const runtime = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.resumeThread({ harnessThread });
        yield* manager.holdForTurnStart(
          { harnessSessionId, harnessThreadId: harnessThread.id, runOrdinal: 1 },
          Effect.void,
        );
        const liveStart = yield* projectionStore.getThreadProjection(threadId);
        const liveStartSequence = yield* eventStore.latestSequence({ threadId });
        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "unload:native-shared-idle-stop");
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), [threadId]);
        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "close");
        assert.isFalse(yield* manager.isLive(harnessSessionId));
        yield* Deferred.await(releaseRecorded);
        assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), []);
        const liveEvents = yield* eventStore
          .read({ threadId, afterSequence: liveStartSequence })
          .pipe(Stream.runCollect);
        const live = liveEvents.reduce<typeof liveStart | null>(
          (projection, stored) => applyOrchestrationV2ProjectionEvent(projection, stored.event),
          liveStart,
        );
        assert.deepEqual(
          live?.harnessSessions,
          (yield* projectionStore.getThreadProjection(threadId)).harnessSessions,
        );
        assert.deepEqual(live?.harnessSessions, []);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            unloads,
            hasPendingBackgroundWork: Ref.getAndSet(deferOnce, false),
            releaseRecorded,
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect(
  "HarnessSessionManagerV2 marks a shared session stopped after its last thread detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-harness-session-manager-shared-detach-stop");
        const harnessSessionId = idAllocator.derive.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          harnessSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.resumeThread({
          harnessThread: makeHarnessThread({
            idAllocator,
            threadId,
            harnessSessionId,
            now,
            nativeThreadId: "native-shared-detach-stop",
          }),
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, harnessSessionId }),
              type: "harness-session.detached",
              threadId,
              driver: runtime.driver,
              harnessInstanceId: runtime.instanceId,
              occurredAt: now,
              payload: { harnessSessionId, detachedAt: now, reason: "client-requested" },
            },
          ],
        });
        yield* manager.detach({ harnessSessionId, threadId });
        assert.isTrue(yield* manager.isLive(harnessSessionId));
        yield* manager.release({ harnessSessionId, reason: "manual_shutdown" });
        assert.isFalse(yield* manager.isLive(harnessSessionId));
        assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), []);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).harnessSessions,
          [],
        );
        const events = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
        assert.notInclude(
          events.flatMap(({ event }) =>
            event.type === "harness-session.detached" ? [event.payload.reason] : [],
          ),
          "Idle thread unloaded from the shared harness session.",
        );
      }).pipe(Effect.provide(layerTest({ state })), Effect.scoped);
    }),
);

it.effect("HarnessSessionManagerV2 sends the feedback mode with every turn it submits", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const feedbackModes: Array<string | undefined> = [];
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-harness-session-manager-feedback-mode");
      const harnessSessionId = idAllocator.derive.harnessSession({
        harnessInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        harnessSessionId,
        modelSelection,
        runtimePolicy,
      });
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const messageId = yield* idAllocator.allocate.message({ threadId, ordinal: 1 });
      const turn = {
        appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
        threadId,
        runId,
        runOrdinal: 1,
        harnessTurnOrdinal: 1,
        attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
        rootNodeId: idAllocator.derive.rootNode({ runId }),
        harnessThread: makeHarnessThread({ idAllocator, threadId, harnessSessionId, now }),
        modelSelection,
        runtimePolicy,
      };
      const message = {
        createdBy: "user",
        creationSource: "web",
        messageId,
        text: "start",
        attachments: [],
      } as const;
      yield* runtime.startTurn({ ...turn, message });
      yield* runtime.resumeTurn!({ ...turn, messageId });
      yield* runtime.compactThread!({ ...turn, message });
      assert.deepEqual(feedbackModes, ["auto", "auto", "auto"]);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          feedbackModes,
          serverSettingsLayer: ServerSettings.layerTest({ agentFeedback: { mode: "auto" } }),
        }),
      ),
      Effect.scoped,
    );
  }),
);

it.effect(
  "HarnessSessionManagerV2 records work in both the roster and a turn item once on runtime_error",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const manager = yield* HarnessSessionManager.HarnessSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-release-work-note");
        const harnessSessionId = yield* idAllocator.allocate.harnessSession({
          harnessInstanceId: modelSelection.instanceId,
          threadId,
        });
        const harnessThread = {
          ...makeHarnessThread({
            idAllocator,
            threadId,
            harnessSessionId,
            now,
            nativeThreadId: "native-release-work-note",
          }),
          pendingBackgroundTasks: [
            {
              taskId: "bg-task",
              nativeItemId: "call-bg",
              description: "Background work",
              kind: "command" as const,
              awaited: true as const,
            },
          ],
        };
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const laterRunId = idAllocator.derive.run({ threadId, ordinal: 2 });
        const itemId = idAllocator.derive.turnItemFromHarnessItem({
          driver: CODEX_DRIVER,
          nativeItemId: "call-bg",
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                harnessInstanceId: modelSelection.instanceId,
                modelSelection,
                harnessThreadId: harnessThread.id,
                userMessageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            // A later run takes the recovery note; the item's run still owns the work.
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId: laterRunId,
              occurredAt: now,
              payload: {
                id: laterRunId,
                threadId,
                ordinal: 2,
                harnessInstanceId: modelSelection.instanceId,
                modelSelection,
                harnessThreadId: harnessThread.id,
                userMessageId: yield* idAllocator.allocate.message({ threadId, ordinal: 2 }),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "harness-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              harnessInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: harnessThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "turn-item.updated",
              threadId,
              runId,
              driver: CODEX_DRIVER,
              harnessInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                harnessThreadId: harnessThread.id,
                harnessTurnId: null,
                nativeItemRef: {
                  driver: CODEX_DRIVER,
                  nativeId: "call-bg",
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: 1,
                type: "command_execution",
                status: "running",
                title: "Background work",
                input: "node verify.mjs",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });

        const workCancelled = yield* eventSink
          .stream({ threadId, eventType: "run.background-work-cancelled" })
          .pipe(Stream.runHead, Effect.forkScoped);

        yield* manager.open({ threadId, harnessSessionId, modelSelection, runtimePolicy });
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(harnessSessionId));
        assert.isDefined(adapterQueue);
        // Ending the event stream without harness_session.updated(stopped) triggers runtime_error release.
        yield* Queue.end(adapterQueue!);

        const event = yield* Fiber.join(workCancelled);
        assert.isTrue(Option.isSome(event));
        const projection = yield* projectionStore.getThreadProjection(threadId);
        assert.deepEqual(projection.runs[1]?.restartCancelledBackgroundWork, [
          { kind: "shell", label: "node verify.mjs", id: itemId, awaited: true, runId },
        ]);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })), Effect.scoped);
    }),
);
