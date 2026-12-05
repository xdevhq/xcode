import * as ThreadHistoryArchive from "../ThreadHistoryArchiveService.ts";
import * as ProjectWorkRunAdmission from "../../projectWork/ProjectWorkRunAdmission.ts";
import * as OwnerDeadlineControl from "../OwnerDeadlineControl.ts";
import * as InstructionDelivery from "../InstructionDelivery.ts";
import * as OtelEnvironment from "@xcode/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@xcode/shared/observability";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  ManagedPolicyDocument,
  HarnessDriverKind,
  HarnessReplayTranscript,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import type { MigrationError } from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";

import { checkpointWorkspace } from "@xcode/harness-testing/replayWorkspace";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as CheckpointCaptureService from "../CheckpointCaptureService.ts";
import * as CheckpointService from "../CheckpointService.ts";
import * as CheckpointRollbackService from "../CheckpointRollbackService.ts";
import * as CommandPolicy from "../CommandPolicy.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as ContextHandoffService from "../ContextHandoffService.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as ThreadViewers from "../ThreadViewers.ts";
import * as EventStore from "../EventStore.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionMaintenance from "../ProjectionMaintenance.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as HarnessAdapterRegistry from "../HarnessAdapterRegistry.ts";
import * as HarnessAuthService from "../../harness/HarnessAuthService.ts";
import * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as HarnessContinuationService from "../HarnessContinuationService.ts";
import * as HarnessEventIngestor from "../HarnessEventIngestor.ts";
import * as HarnessInstallationGate from "../../harness/HarnessInstallationGate.ts";
import * as HarnessInstanceRegistry from "../../harness/HarnessInstanceRegistry.ts";
import * as HarnessRuntimeRecoveryService from "../HarnessRuntimeRecoveryService.ts";
import * as HarnessSessionManager from "../HarnessSessionManager.ts";
import * as CommandOutputRecorder from "./CommandOutputRecorder.ts";
import * as HarnessSwitchService from "../HarnessSwitchService.ts";
import * as HarnessTurnControlService from "../HarnessTurnControlService.ts";
import * as HarnessTurnStartService from "../HarnessTurnStartService.ts";
import * as HarnessTurnStartServiceTestkit from "../HarnessTurnStartService.testkit.ts";
import * as McpAppModelContext from "../../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../../preview/PreviewAgentActivity.ts";
import * as RunExecutionService from "../RunExecutionService.ts";
import * as RunFinalizationService from "../RunFinalizationService.ts";
import * as ThreadTitleRegenerationService from "../ThreadTitleRegenerationService.ts";
import * as RuntimePolicy from "../RuntimePolicy.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";
import * as TurnItemPositionStore from "../TurnItemPositionStore.ts";
import * as RuntimeRequestService from "../RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import * as ThreadForkService from "../ThreadForkService.ts";
import { ThreadWorktreeRestore } from "../../workspace/restoreMissingWorktree.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStepError,
  type OrchestratorV2Scenario,
  type OrchestratorV2ScenarioResult,
} from "./OrchestratorScenario.ts";
import { makeHarnessReplayGate, type HarnessReplayGate } from "@xcode/harness-testing/replayGate";

export function makeReplayServerConfig(
  scenario: string,
): Effect.Effect<
  ServerConfig.ServerConfig["Service"],
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const safeScenario = scenario.replace(/[^a-z0-9_-]+/gi, "-");
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({
      prefix: `xcode-orchestration-v2-replay-${safeScenario}-`,
    });
    const stateDir = path.join(baseDir, "userdata");
    const logsDir = path.join(stateDir, "logs");
    const harnessLogsDir = path.join(logsDir, "provider");
    const terminalLogsDir = path.join(logsDir, "terminals");
    const attachmentsDir = path.join(stateDir, "attachments");
    const environmentThemesDir = path.join(stateDir, "themes");
    const worktreesDir = path.join(baseDir, "worktrees");
    const harnessStatusCacheDir = path.join(baseDir, "caches");

    for (const directory of [
      stateDir,
      logsDir,
      harnessLogsDir,
      terminalLogsDir,
      attachmentsDir,
      environmentThemesDir,
      worktreesDir,
      harnessStatusCacheDir,
    ]) {
      yield* fs.makeDirectory(directory, { recursive: true });
    }

    return {
      logLevel: "Error",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: undefined,
      cwd: process.cwd(),
      baseDir,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: false,
      startupPresentation: "browser",
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      stateDir,
      dbPath: path.join(stateDir, "state.sqlite"),
      keybindingsConfigPath: path.join(stateDir, "keybindings.json"),
      settingsPath: path.join(stateDir, "settings.json"),
      harnessStatusCacheDir,
      worktreesDir,
      worktreeCheckoutCacheDir: path.join(harnessStatusCacheDir, "worktree-checkouts"),
      workflowsDir: path.join(baseDir, "workflows"),
      attachmentsDir,
      browserArtifactsDir: path.join(stateDir, "browser-artifacts"),
      trashDir: path.join(stateDir, "trash"),
      environmentThemesDir,
      logsDir,
      serverLogPath: path.join(logsDir, "server.log"),
      serverTracePath: path.join(logsDir, "server.trace.ndjson"),
      harnessLogsDir,
      harnessEventLogPath: path.join(harnessLogsDir, "events.log"),
      terminalLogsDir,
      anonymousIdPath: path.join(stateDir, "anonymous-id"),
      environmentIdPath: path.join(stateDir, "environment-id"),
      serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      secretsDir: path.join(stateDir, "secrets"),
    };
  });
}

export interface OrchestratorV2HarnessReplayScenario<
  Transcript extends HarnessReplayTranscript = HarnessReplayTranscript,
> extends OrchestratorV2Scenario {
  readonly transcript: Transcript;
  readonly runtimePolicyOverride?: RuntimePolicy.RuntimePolicyV2Override;
}

export interface OrchestratorV2HarnessReplayHarness<
  Transcript extends HarnessReplayTranscript = HarnessReplayTranscript,
  Error = never,
> {
  readonly driver: HarnessDriverKind;
  readonly decodeTranscript: (
    transcript: HarnessReplayTranscript,
  ) => Effect.Effect<Transcript, Error>;
  readonly makeHarnessAdapterRegistryLayer: (
    transcript: Transcript,
    options?: { readonly replayGate?: HarnessReplayGate },
  ) => Layer.Layer<
    HarnessAdapterRegistry.HarnessAdapterRegistryV2,
    Error,
    McpHarnessSessions.McpHarnessSessions
  >;
}

export function runOrchestratorV2HarnessReplayScenario<
  Transcript extends HarnessReplayTranscript,
  Error,
>(
  scenario: OrchestratorV2HarnessReplayScenario<Transcript>,
  harness: OrchestratorV2HarnessReplayHarness<Transcript, Error>,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly managedPolicy?: ManagedPolicyDocument;
    readonly harnessInstances?: Partial<HarnessInstanceRegistry.HarnessInstanceRegistry["Service"]>;
  } = {},
): Effect.Effect<
  OrchestratorV2ScenarioResult,
  | Orchestrator.OrchestratorV2Error
  | OrchestratorV2ScenarioStepError
  | Error
  | MigrationError
  | PlatformError.PlatformError
  | SqlError,
  never
> {
  const replayGate = makeHarnessReplayGate(
    scenario.steps?.flatMap((step) =>
      step.type === "release_replay_gate" || step.type === "release_replay_gate_after_waiting"
        ? [step.label]
        : [],
    ) ?? [],
  );
  const layer = layerHarnessReplay(scenario, harness, {
    ...options,
    replayGate,
  });

  return Effect.gen(function* () {
    const result = yield* runOrchestratorV2Scenario(scenario, { replayGate });
    const recorder = yield* CommandOutputRecorder.CommandOutputRecorder;
    return { ...result, commandOutput: yield* recorder.snapshot };
  }).pipe(Effect.provide(layer));
}

export function layerHarnessReplay<Transcript extends HarnessReplayTranscript, Error>(
  scenario: OrchestratorV2HarnessReplayScenario<Transcript>,
  harness: OrchestratorV2HarnessReplayHarness<Transcript, Error>,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly managedPolicy?: ManagedPolicyDocument;
    readonly replayGate?: HarnessReplayGate;
    readonly harnessInstances?: Partial<HarnessInstanceRegistry.HarnessInstanceRegistry["Service"]>;
  } = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EventSink.EventSinkV2
  | CommandOutputRecorder.CommandOutputRecorder
  | HarnessSessionManager.HarnessSessionManagerV2,
  Error | MigrationError | PlatformError.PlatformError | SqlError
> {
  const layerRegistry = harness.makeHarnessAdapterRegistryLayer(
    scenario.transcript,
    options.replayGate === undefined ? {} : { replayGate: options.replayGate },
  );
  return layerWithRegistry(scenario, layerRegistry, options);
}

export function layerWithRegistry<Error>(
  scenario: Pick<OrchestratorV2HarnessReplayScenario, "name" | "runtimePolicyOverride">,
  registryLayer: Layer.Layer<
    HarnessAdapterRegistry.HarnessAdapterRegistryV2,
    Error,
    McpHarnessSessions.McpHarnessSessions
  >,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    /** Lets a test hold a projection read open to order concurrent dispatches. */
    readonly wrapProjectionStore?: (
      store: ProjectionStore.ProjectionStoreV2Shape,
    ) => ProjectionStore.ProjectionStoreV2Shape;
    readonly managedPolicy?: ManagedPolicyDocument;
    /** The instances the ingestor reads snapshots from, such as an endpoint behind a hub. */
    readonly harnessInstances?: Partial<HarnessInstanceRegistry.HarnessInstanceRegistry["Service"]>;
  } = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectOutbox.EffectOutboxV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EventSink.EventSinkV2
  | HarnessSessionManager.HarnessSessionManagerV2
  | CommandOutputRecorder.CommandOutputRecorder
  | InstructionDelivery.InstructionDelivery
  | ThreadCommandExecutor.ThreadCommandExecutor,
  Error | MigrationError | PlatformError.PlatformError | SqlError
> {
  const layerServerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    makeReplayServerConfig(scenario.name).pipe(Effect.orDie),
  ).pipe(Layer.provide(NodeServices.layer));
  // A thread without a worktree would otherwise fall back to process.cwd(), so checkpoints
  // would run git against the checkout running the tests and race its other users.
  const layerScenarioWorkspacePolicy = Layer.effect(
    RuntimePolicy.RuntimePolicyV2,
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace(
        scenario.name.replace(/[^a-z0-9_-]+/gi, "-"),
      ).pipe(Effect.orDie);
      return {
        resolve: (input) =>
          Effect.succeed({
            runtimeMode: input.thread.runtimeMode,
            interactionMode: input.thread.interactionMode,
            cwd: input.thread.worktreePath ?? workspace,
          }),
      };
    }),
  );
  const layerRuntimeBase =
    scenario.runtimePolicyOverride === undefined
      ? layerScenarioWorkspacePolicy
      : RuntimePolicy.layerWithOverride(scenario.runtimePolicyOverride).pipe(
          Layer.provide(layerScenarioWorkspacePolicy),
        );
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
  // Share one continuation queue across adapters, orchestrator, and worker through layer memoization.
  const layerContinuationRequests =
    options.runContinuationWorker === true ? HarnessContinuationRequests.layer : Layer.empty;
  const layerProvidedRegistry = registryLayer.pipe(
    Layer.provide(Layer.merge(layerContinuationRequests, McpHarnessSessions.layer)),
  );
  const layerServerSettings = Layer.unwrap(
    Effect.map(ManagedPolicy.fromDocument("/test/policy.json", options.managedPolicy), (policy) =>
      ServerSettings.layerTest(
        {
          responseStreamingMode: "turn",
          ...(options.continueThreadsAfterServerUpdate === undefined
            ? {}
            : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
        },
        policy.summary,
      ),
    ),
  ).pipe(Layer.orDie);
  const layerEffectOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const wrapProjectionStore = options.wrapProjectionStore;
  const layerProjectionStore =
    wrapProjectionStore === undefined
      ? ProjectionStore.layer
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            return wrapProjectionStore(yield* ProjectionStore.ProjectionStoreV2);
          }),
        ).pipe(Layer.provide(ProjectionStore.layer));
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    layerProjectionStore,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    layerEffectOutboxProvided,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(Layer.merge(layerDatabase, NodeCrypto.layer)));
  const layerRunAdmission = ProjectWorkRunAdmission.layer.pipe(Layer.provide(layerDatabase));
  const layerEventSinkProvided = EventSink.layerWithAdmission.pipe(
    Layer.provide(
      Layer.mergeAll(layerStores, layerDatabase, layerRunAdmission, ThreadViewers.layer),
    ),
  );
  const layerRuntime = RuntimePolicy.layerEnforcingCeiling.pipe(
    Layer.provide(Layer.merge(layerRuntimeBase, layerServerSettings)),
  );
  const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
    Layer.provide(layerDatabase),
  );
  const layerHarnessEventIngestorProvided = HarnessEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(HarnessInstanceRegistry.HarnessInstanceRegistry)(
          options.harnessInstances ?? { getInstance: () => Effect.undefined },
        ),
        layerStores,
        layerEventSinkProvided,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        GitVcsDriver.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerServerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointStore,
        IdAllocator.layer,
        WorkspaceFolders.layer.pipe(
          Layer.provide(layerStores),
          Layer.provide(TaskFolderStore.layer.pipe(Layer.provide(layerDatabase))),
        ),
      ),
    ),
  );
  const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
    Layer.provide(IdAllocator.layer),
  );
  const layerPersistence = Layer.mergeAll(
    layerStores,
    layerEventSinkProvided,
    layerCommandReceiptStoreProvided,
    IdAllocator.layer,
    layerHarnessEventIngestorProvided,
  );
  const layerCommandOutputHubProvided = CommandOutputRecorder.layer.pipe(
    Layer.provide(Layer.merge(layerEventSinkProvided, layerStores)),
  );
  const layerHarnessSessionManagerProvided = HarnessSessionManager.layerWithOptions({
    configureMcp: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCommandOutputHubProvided,
        layerProvidedRegistry,
        layerEventSinkProvided,
        IdAllocator.layer,
        McpHarnessSessions.layer,
        McpSessionRegistryTestkit.layer,
        layerHarnessEventIngestorProvided,
        layerStores,
        HarnessInstallationGate.layer,
      ),
    ),
  );
  const layerHarnessSwitchServiceProvided = HarnessSwitchService.layer.pipe(
    Layer.provide(layerProvidedRegistry),
  );
  const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        PreviewAgentActivity.layer,
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerHarnessEventIngestorProvided,
        layerServerSettings,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerInstructionDeliveryProvided = InstructionDelivery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerDatabase, layerStores, layerEventSinkProvided, IdAllocator.layer),
    ),
  );
  const layerHarnessTurnStartServiceProvided = HarnessTurnStartService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerContextHandoffServiceProvided,
        layerInstructionDeliveryProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerStores,
        layerHarnessSessionManagerProvided,
        Layer.mock(HarnessAuthService.HarnessAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        layerRunExecutionServiceProvided,
        layerRunAdmission,
        layerRuntime,
        layerServerConfig,
        layerServerSettings,
        Layer.mock(ThreadWorktreeRestore)({ takeRecreated: () => Effect.undefined }),
      ),
    ),
  );
  const layerHarnessTurnControlServiceProvided = HarnessTurnControlService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSinkProvided,
        McpAppModelContext.layerEmpty,
        layerStores,
        layerHarnessSessionManagerProvided,
        layerRunAdmission,
      ),
    ),
  );
  const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerStores, layerHarnessSessionManagerProvided, layerRunAdmission),
    ),
  );
  const layerArchive = ThreadHistoryArchive.layer.pipe(
    Layer.provide(Layer.mergeAll(layerDatabase, layerStores, layerCheckpointStore)),
  );
  const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerArchive,
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerStores,
        layerHarnessSessionManagerProvided,
        ThreadCommandExecutor.layer,
        layerRuntime,
        layerServerConfig,
        layerServerSettings,
      ),
    ),
  );
  const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
    Layer.provide(Layer.merge(layerCheckpointCaptureServiceProvided, layerStores)),
  );
  const layerThreadTitleRegenerationTest = Layer.succeed(
    ThreadTitleRegenerationService.ThreadTitleRegenerationService,
    ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
      execute: Effect.fn("ThreadTitleRegenerationService.execute")(function () {
        return Effect.void;
      }),
    }),
  );
  const layerOrchestratorProvided = Orchestrator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointServiceProvided,
        CommandPolicy.layer,
        layerContextHandoffServiceProvided,
        layerPersistence,
        layerProvidedRegistry,
        layerContinuationRequests,
        layerRuntime,
        layerHarnessSessionManagerProvided,
        layerHarnessSwitchServiceProvided,
        layerRunExecutionServiceProvided,
        layerServerSettings,
        TaskFolderStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadForkService.layer,
      ),
    ),
  );
  const layerThreadManagementProvided = Layer.unwrap(
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: orchestrator.dispatch,
        getThreadRecords: orchestrator.getThreadRecords,
        getThreadProjection: orchestrator.getThreadProjection,
        stopExactRun: orchestrator.stopExactRun,
        recoverDelegatedTask: orchestrator.recoverDelegatedTask,
        cancelDelegatedTask: orchestrator.cancelDelegatedTask,
        delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
        streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
      });
    }),
  ).pipe(Layer.provide(layerOrchestratorProvided));
  const layerContinuationWorkerProvided =
    options.runContinuationWorker === true
      ? HarnessContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerContinuationRequests,
              layerThreadManagementProvided,
              layerRunAdmission,
              IdAllocator.layer,
            ),
          ),
        )
      : Layer.empty;
  const layerOwnerDeadlineStop = Layer.effect(
    OwnerDeadlineControl.OwnerDeadlineStop,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return OwnerDeadlineControl.OwnerDeadlineStop.of({
        stop: Effect.fn("OwnerDeadlineControl.OwnerDeadlineStop.stop")((input) =>
          orchestrator.stopOwnedRun(input).pipe(
            Effect.mapError(
              (cause) =>
                new OwnerDeadlineControl.OwnerDeadlineControlError({
                  controlId: input.control.controlId,
                  cause,
                }),
            ),
          ),
        ),
      });
    }),
  ).pipe(Layer.provide(layerOrchestratorProvided));
  const layerOwnerDeadline = OwnerDeadlineControl.layer.pipe(
    Layer.provide(Layer.merge(layerRunAdmission, layerOwnerDeadlineStop)),
  );
  const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOwnerDeadline,
        layerRunFinalizationServiceProvided,
        layerCheckpointRollbackServiceProvided,
        layerHarnessSessionManagerProvided,
        layerHarnessTurnControlServiceProvided,
        layerHarnessTurnStartServiceProvided,
        layerRuntimeRequestServiceProvided,
        layerThreadTitleRegenerationTest,
        layerServerSettings,
        layerThreadManagementProvided,
        layerStores,
        ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
      ),
    ),
  );
  const layerEffectWorkerProvided = EffectWorker.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
  );
  const layerReplayRuntime = Layer.mergeAll(
    layerInstructionDeliveryProvided,
    layerEffectOutboxProvided,
    layerOrchestratorProvided,
    layerHarnessSessionManagerProvided,
    layerEffectWorkerProvided,
    layerEventSinkProvided,
    layerContinuationWorkerProvided,
    layerCommandOutputHubProvided,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provide(HarnessTurnStartServiceTestkit.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  if (options.runEffectWorker === false) {
    return layerReplayRuntime;
  }
  // Build recovery before runtime so it commits before the effect worker claims work.
  const layerStartupRecovery: Layer.Layer<
    never,
    MigrationError | PlatformError.PlatformError | SqlError
  > =
    options.recoverOnStartup === true
      ? Layer.effectDiscard(
          HarnessRuntimeRecoveryService.HarnessRuntimeRecoveryService.use(
            (recovery) => recovery.recover,
          ).pipe(Effect.orDie),
        ).pipe(
          Layer.provide(HarnessRuntimeRecoveryService.layer),
          Layer.provide(
            Layer.mergeAll(
              layerStores,
              layerEventSinkProvided,
              IdAllocator.layer,
              layerServerSettings,
            ),
          ),
        )
      : Layer.empty;
  return Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.recoverDelegatedTasks;
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
      return orchestrator;
    }),
  ).pipe(Layer.provideMerge(layerReplayRuntime), Layer.provide(layerStartupRecovery));
}
