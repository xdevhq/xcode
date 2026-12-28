import * as ExternalNotificationDispatcher from "../notifications/ExternalNotificationDispatcher.ts";
import * as ExternalNotificationGateway from "../notifications/ExternalNotificationGateway.ts";
import * as ExternalNotificationRuntime from "../notifications/ExternalNotificationRuntime.ts";
import * as ExternalNotificationTransport from "../notifications/ExternalNotificationTransport.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ProjectWorkQuery from "../projectWork/ProjectWorkQuery.ts";
import * as ThreadHistoryService from "./ThreadHistoryService.ts";
import * as AssistantEventBus from "../assistants/AssistantEventBus.ts";
import * as AssistantActivity from "../assistants/AssistantActivity.ts";
import * as AssistantThreadOwnerRead from "../assistants/AssistantThreadOwnerRead.ts";
import * as AssistantRosterStream from "../assistants/AssistantRosterStream.ts";
import * as AssistantRoutines from "../assistants/AssistantRoutines.ts";
import * as AssistantRoutineGateway from "../assistants/AssistantRoutineGateway.ts";
import * as AssistantRoutineRepository from "../assistants/AssistantRoutineRepository.ts";
import * as AssistantMemoryGateway from "../assistants/AssistantMemoryGateway.ts";
import * as AssistantMemoryActivity from "../assistants/AssistantMemoryActivity.ts";
import * as AssistantMemoryLayers from "../assistants/AssistantMemoryLayers.ts";
import * as AssistantMemoryRuntime from "../assistants/AssistantMemoryRuntime.ts";
import * as Context from "effect/Context";
import * as AssistantRuntime from "../assistants/AssistantRuntime.ts";
import * as AssistantProvisioning from "../assistants/AssistantProvisioning.ts";
import * as AssistantService from "../assistants/AssistantService.ts";
import * as AssistantOwnership from "../assistants/AssistantOwnership.ts";
import * as AssistantAdmission from "../assistants/AssistantAdmission.ts";
import * as AssistantRepository from "../assistants/AssistantRepository.ts";
import * as AssistantResources from "../assistants/AssistantResources.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Result from "effect/Result";
import * as InstructionDelivery from "./InstructionDelivery.ts";
import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Layer from "effect/Layer";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as HarnessSessionRuntime from "../persistence/HarnessSessionRuntime.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as HarnessAuthService from "../harness/HarnessAuthService.ts";
import * as HarnessInstallationGate from "../harness/HarnessInstallationGate.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as ThreadHistoryArchive from "./ThreadHistoryArchiveService.ts";
import * as ThreadHistoryRecovery from "./ThreadHistoryRecoveryService.ts";
import * as ThreadHistoryRecoveryAssistantPolicy from "./ThreadHistoryRecoveryAssistantPolicy.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as HarnessAdapterRegistry from "./HarnessAdapterRegistry.ts";
import * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as HarnessContinuationService from "./HarnessContinuationService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as HarnessEventIngestor from "./HarnessEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as HarnessRuntimeRecoveryService from "./HarnessRuntimeRecoveryService.ts";
import * as HarnessSwitchService from "./HarnessSwitchService.ts";
import * as HarnessTurnControlService from "./HarnessTurnControlService.ts";
import * as HarnessTurnStartService from "./HarnessTurnStartService.ts";
import {
  layerRestoredWorktreeSetups,
  layerThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ProjectWorkRunAdmission from "../projectWork/ProjectWorkRunAdmission.ts";
import * as ProjectWorkEventBus from "../projectWork/ProjectWorkEventBus.ts";
import * as OwnerDeadlineControl from "./OwnerDeadlineControl.ts";
import * as Effect from "effect/Effect";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";

export const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);

const layerWorkspaceFoldersProvided = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
);

const layerRuntimePolicyProvided = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(layerWorkspaceFoldersProvided),
  Layer.provide(AgentSourceControlEnvironment.layer),
  Layer.provide(ProjectStore.layer),
);

const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provide(layerEventInfrastructure),
);
const layerCommandReceiptStoreProvided = CommandReceiptStore.layerFromApplicationReceipts.pipe(
  Layer.provide(layerEventInfrastructure),
);

const layerStores = Layer.mergeAll(
  layerEventInfrastructure,
  layerEventStoreProvided,
  ProjectStore.layer,
  layerCommandReceiptStoreProvided,
  EffectOutbox.layer,
  TurnItemPositionStore.layer,
);

const layerAssistantPersistence = AssistantRepository.layer;
const layerAssistantRoutinePersistence = AssistantRoutineRepository.layer.pipe(
  Layer.provide(layerAssistantPersistence),
);
export const layerRunAdmission = AssistantAdmission.layer.pipe(
  Layer.provide(layerAssistantRoutinePersistence),
  Layer.provide(
    AssistantResources.layer.pipe(Layer.provide(AssistantMemoryLayers.layerInstructionContext)),
  ),
  Layer.provide(AssistantMemoryLayers.layerInstructionContext),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(
    Layer.mergeAll(layerAssistantPersistence, ProjectionStore.layer, ProjectStore.layer),
  ),
  Layer.provide(
    ProjectWorkRunAdmission.layer.pipe(Layer.provide(ProjectWorkEventBus.ProjectWorkEventBusLive)),
  ),
);
// The server provides this same layer to thread subscriptions; memoized, they share one registry.
export const layerEventSink = EventSink.layerWithAdmission.pipe(
  Layer.provide(
    Layer.mergeAll(layerStores, ProjectionStore.layer, layerRunAdmission, ThreadViewers.layer),
  ),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerStores),
);
const layerLegacyV1ThreadImporterProvided = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(layerEventSink),
);

export const layerProjectService = ProjectService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      ProjectionStore.layer,
      layerEventSink,
      IdAllocator.layer,
      layerLegacyV1ThreadImporterProvided,
    ),
  ),
);

const layerHarnessEventIngestorProvided = HarnessEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer,
    ),
  ),
);

const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
  Layer.provide(Layer.merge(IdAllocator.layer, layerWorkspaceFoldersProvided)),
);
const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
  Layer.provide(AssistantMemoryLayers.layerHandoffEpoch),
  Layer.provide(IdAllocator.layer),
);

// The server provides this same layer to PullRequestWatchReactor; memoized, they share one map.
const layerHarnessSessionManagerProvided = HarnessSessionManager.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AgentPullRequestEnds.layer,
      layerEventSink,
      IdAllocator.layer,
      layerHarnessEventIngestorProvided,
      HarnessInstallationGate.layer,
      ThreadCommandExecutor.layer,
      ThreadViewers.layer,
    ),
  ),
);

const layerHarnessAuthServiceProvided = HarnessAuthService.layer.pipe(
  Layer.provide(Layer.merge(layerHarnessSessionManagerProvided, layerRunAdmission)),
);

const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      McpAppModelContext.layer,
      PreviewAgentActivity.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      ThreadViewers.layer,
      IdAllocator.layer,
      layerHarnessEventIngestorProvided,
      TurnItemPositionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);

const layerInstructionDeliveryProvided = InstructionDelivery.layer.pipe(
  Layer.provide(Layer.mergeAll(layerEventSink, ProjectionStore.layer, IdAllocator.layer)),
);

const layerHarnessTurnStartServiceProvided = HarnessTurnStartService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      BackgroundCompactionService.layer,
      layerContextHandoffServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectStore.layer,
      layerHarnessSessionManagerProvided,
      layerHarnessAuthServiceProvided,
      layerRunExecutionServiceProvided,
      layerInstructionDeliveryProvided,
      layerRunAdmission,
      TurnItemPositionStore.layer,
      // The same instance as thread launch's, which Work's stop consults.
      layerRestoredWorktreeSetups,
    ),
  ),
);

const layerHarnessTurnControlServiceProvided = HarnessTurnControlService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      McpAppModelContext.layer,
      layerHarnessSessionManagerProvided,
      layerRunAdmission,
    ),
  ),
);
const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
  Layer.provide(Layer.merge(layerHarnessSessionManagerProvided, layerRunAdmission)),
);
export const layerHistoryArchive = ThreadHistoryArchive.layer.pipe(
  Layer.provide(ProjectionStore.layer),
  Layer.tap((context) =>
    Context.get(context, ThreadHistoryArchive.ThreadHistoryArchiveService).resumePreparations.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("History archive preparation remains pending.", {
          cause,
        }),
      ),
    ),
  ),
);

const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      layerHistoryArchive,
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      layerHarnessSessionManagerProvided,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
  Layer.provide(layerCheckpointCaptureServiceProvided),
);

const layerOrchestratorProvided = Orchestrator.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      BackgroundCompactionService.layer,
      layerCheckpointServiceProvided,
      CommandPolicy.layer,
      layerStores,
      layerEventSink,
      layerCommandReceiptStoreProvided,
      layerContextHandoffServiceProvided,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      layerHarnessEventIngestorProvided,
      layerHarnessSessionManagerProvided,
      HarnessSwitchService.layer,
      layerRunExecutionServiceProvided,
      ThreadForkService.layer,
    ),
  ),
);

// One scanner serves the wizard's scan and imports, so imports can reuse its candidates.
const layerAgentSessionScannerProvided = AgentSessionScanner.layer.pipe(
  Layer.provide(HarnessSessionRuntime.layer),
);
const layerAgentSessionImporterProvided = AgentSessionImporter.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerAgentSessionScannerProvided,
      layerProjectService,
      layerOrchestratorProvided,
      layerEventSink,
      IdAllocator.layer,
      HarnessSessionRuntime.layer,
      ThreadCommandExecutor.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);

const layerThreadManagementProvided = ThreadManagementService.layerWithLegacyImporter.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerOrchestratorProvided,
      layerLegacyV1ThreadImporterProvided,
      layerCommandReceiptStoreProvided,
      layerHarnessSessionManagerProvided,
    ),
  ),
);
export const layerProjectSetupScriptRunner = ProjectSetupScriptRunner.layer.pipe(
  Layer.provide(layerProjectService),
  // Whether a thread came from a linked environment, which skips setup.
  Layer.provide(ProjectionStore.layer),
);
const layerManagedProjectFoldersProvided = ManagedProjectFolders.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(layerProjectService),
);
const layerThreadLaunchProvided = ThreadLaunchService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerRunAdmission,
      layerRestoredWorktreeSetups,
      layerProjectSetupScriptRunner,
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerCommandReceiptStoreProvided,
      layerEventSink,
      IdAllocator.layer,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerThreadImportProvided = ThreadImportService.layer.pipe(
  Layer.provide(Layer.mergeAll(layerEventSink, layerThreadManagementProvided, layerRunAdmission)),
);
const layerWorkflowsProvided = WorkflowRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      ThreadIssueService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
  // Layers memoize by reference, so these are the links Settings and agents use.
  Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
);
const layerSecretRequestsProvided = SecretRequests.layer.pipe(
  Layer.provide(Layer.merge(layerThreadManagementProvided, layerRunAdmission)),
);
// Cards are shown from /mcp and answered over WebSocket; one instance serializes both.
const layerFeedbackStoreProvided = FeedbackStore.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
const layerScheduledTaskProvided = ScheduledTaskService.layer.pipe(
  Layer.provide(AssistantEventBus.layer),
  Layer.provide(layerOrchestratorProvided),
  Layer.provide(Layer.merge(layerAssistantRoutinePersistence, layerAssistantPersistence)),
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      layerManagedProjectFoldersProvided,
      layerSecretRequestsProvided,
      ProcessRunner.layer,
    ),
  ),
);
const layerThreadWorkspaceServiceProvided = ThreadWorkspaceService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerScheduledTaskProvided,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerHarnessContinuationWorkerProvided = HarnessContinuationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      layerRunAdmission,
      IdAllocator.layer,
      EffectOutbox.layer,
    ),
  ),
);
const layerThreadTitleRegenerationProvided = ThreadTitleRegenerationService.layer.pipe(
  Layer.provide(Layer.merge(layerThreadManagementProvided, ProjectStore.layer)),
);
export const makeOwnerDeadlineStop = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const terminals = yield* TerminalManager.TerminalManager;
  return OwnerDeadlineControl.OwnerDeadlineStop.of({
    stop: Effect.fn("OwnerDeadlineStop.stop")(function* (input) {
      const [stopped, cleaned] = yield* Effect.all(
        [
          orchestrator.stopOwnedRun(input).pipe(Effect.result),
          terminals.closeProjectOwner(input.control).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      if (Result.isFailure(stopped) || Result.isFailure(cleaned))
        return yield* new OwnerDeadlineControl.OwnerDeadlineControlError({
          controlId: input.control.controlId,
          cause: Result.isFailure(stopped)
            ? stopped.failure
            : Result.isFailure(cleaned)
              ? cleaned.failure
              : undefined,
        });
    }),
  });
});
const layerOwnerDeadlineStopProvided = Layer.effect(
  OwnerDeadlineControl.OwnerDeadlineStop,
  makeOwnerDeadlineStop,
).pipe(Layer.provide(layerOrchestratorProvided));
const layerOwnerDeadlineControlProvided = OwnerDeadlineControl.layer.pipe(
  Layer.provide(Layer.merge(layerRunAdmission, layerOwnerDeadlineStopProvided)),
);
const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerOwnerDeadlineControlProvided,
      layerRunFinalizationServiceProvided,
      layerCheckpointRollbackServiceProvided,
      layerHarnessSessionManagerProvided,
      layerHarnessTurnControlServiceProvided,
      layerHarnessTurnStartServiceProvided,
      layerRuntimeRequestServiceProvided,
      layerThreadTitleRegenerationProvided,
      layerThreadManagementProvided,
      layerProjectionMaintenanceProvided,
    ),
  ),
);
const layerEffectWorkerProvided = EffectWorker.layer.pipe(
  Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
);
const layerHarnessRuntimeRecoveryProvided = HarnessRuntimeRecoveryService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      layerEffectWorkerProvided,
      layerStores,
      layerEventSink,
      IdAllocator.layer,
    ),
  ),
);

const layerMcpAppRequestsProvided = McpAppRequests.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layer,
      layerOrchestratorProvided,
      layerThreadManagementProvided,
      layerHarnessSessionManagerProvided,
    ),
  ),
);

const layerMcpSignInProvided = McpSignIn.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      layerHarnessSessionManagerProvided,
      McpSignInNotices.layer.pipe(Layer.provide(Layer.merge(layerEventSink, IdAllocator.layer))),
    ),
  ),
);

/**
 * The orchestration graph over the services it reads and drives but does not own: harness
 * adapters and their continuation queue, runtime policy, projections, command output, text
 * generation, and worktree restore.
 * Production provides them with `layerLeaves`; tests provide their own, so both run this graph.
 */
export const layerCore = Layer.mergeAll(
  DelegateLaunches.layer,
  BackgroundCompactionService.layer,
  layerOrchestratorProvided,
  layerMcpAppRequestsProvided,
  layerMcpSignInProvided,
  layerThreadManagementProvided,
  layerEffectWorkerProvided,
  layerHarnessSessionManagerProvided,
  layerHarnessAuthServiceProvided,
  layerHarnessRuntimeRecoveryProvided,
  layerProjectionMaintenanceProvided,
  layerLegacyV1ThreadImporterProvided,
  layerHarnessContinuationWorkerProvided,
  layerThreadTitleRegenerationProvided,
);

const layerAssistantRuntime = AssistantRuntime.layer.pipe(
  Layer.provide(AssistantThreadOwnerRead.layer),
  Layer.provide(AssistantEventBus.layer),
  Layer.provide(layerAssistantRoutinePersistence),
  Layer.provide(ProjectWorkEventBus.ProjectWorkEventBusLive),
  Layer.provideMerge(
    AssistantService.layer.pipe(
      Layer.provideMerge(
        AssistantProvisioning.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerManagedProjectFoldersProvided,
              layerThreadLaunchProvided,
              layerThreadManagementProvided,
            ).pipe(Layer.provideMerge(layerProjectService)),
          ),
        ),
      ),
    ),
  ),
  Layer.provideMerge(AssistantOwnership.layer),
  Layer.provideMerge(layerAssistantPersistence),
  Layer.provide(layerThreadManagementProvided),
  Layer.tap((context) =>
    Effect.catch(Context.get(context, AssistantRuntime.AssistantRuntime).recover(), (cause) =>
      Effect.logWarning("Assistant startup reconciliation remains unavailable.", { cause }),
    ),
  ),
);

export const layerAssistantMemoryGateway = AssistantMemoryGateway.layer.pipe(
  Layer.provide(AssistantEventBus.layer),
  Layer.provideMerge(AssistantMemoryLayers.layer),
  Layer.provide(AssistantMemoryActivity.layer),
);

const layerHistoryRecovery = ThreadHistoryRecovery.layer.pipe(
  Layer.provide(
    ThreadHistoryRecoveryAssistantPolicy.layer.pipe(
      Layer.provide(AssistantMemoryLayers.layerHandoffEpoch),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      layerHistoryArchive,
      // oxlint-disable-next-line effecttsgo/layer-merge-all-with-dependencies -- thread management brings its own projection store
      ProjectionStore.layer,
      ProjectStore.layer,
      layerThreadManagementProvided,
    ),
  ),
);

const layerHistory = ThreadHistoryService.layer.pipe(
  Layer.provide(Layer.merge(layerHistoryArchive, layerHistoryRecovery)),
);

const layerAssistantActivity = AssistantActivity.layer.pipe(
  Layer.provide(layerAssistantPersistence),
);
const layerAssistantRosterStream = AssistantRosterStream.layer.pipe(
  Layer.provideMerge(layerAssistantActivity),
  Layer.provide(AssistantEventBus.layer),
  Layer.provide(layerEventSink),
);
const layerAssistantRoutines = AssistantRoutines.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerAssistantPersistence,
      layerAssistantRoutinePersistence,
      layerScheduledTaskProvided,
      layerThreadManagementProvided,
    ),
  ),
);
const layerAssistantRoutineGateway = AssistantRoutineGateway.layer.pipe(
  Layer.provideMerge(layerAssistantRoutines),
  Layer.provideMerge(layerAssistantPersistence),
  Layer.provide(AssistantEventBus.layer),
);

const layerExternalNotifications = ExternalNotificationRuntime.layer.pipe(
  Layer.provideMerge(
    ExternalNotificationGateway.layer.pipe(
      Layer.provide(AuthSessions.layer),
      Layer.provideMerge(
        ExternalNotificationDispatcher.layer.pipe(
          Layer.provide(ExternalNotificationTransport.layer),
        ),
      ),
    ),
  ),
  Layer.provide(ProjectWorkQuery.ProjectWorkQueryLive.pipe(Layer.provide(ProjectStore.layer))),
  Layer.provide(ProjectWorkEventBus.ProjectWorkEventBusLive),
  Layer.provide(layerOrchestratorProvided),
  Layer.tap(
    (context) =>
      Context.get(context, ExternalNotificationRuntime.ExternalNotificationRuntime).start,
  ),
);

const layerLeaves = Layer.mergeAll(
  HarnessAdapterRegistry.layerFromHarnessInstanceRegistry,
  // The adapters' drivers take this same layer, so memoization shares one queue.
  HarnessContinuationRequests.layer,
  layerRuntimePolicyProvided,
  ProjectionStore.layer,
  CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer))),
  TextGeneration.layer.pipe(Layer.provide(HarnessInstallationGate.layer)),
  // Terminal launch restores through it, so turn start still runs setup.
  layerThreadWorktreeRestore,
);

export const layer = layerCore.pipe(Layer.provideMerge(layerLeaves));

export const layerScheduledTask = layerScheduledTaskProvided.pipe(Layer.provide(layerLeaves));

export const layerProduction = Layer.mergeAll(
  layerExternalNotifications,
  layerHistory,
  layerAssistantRosterStream,
  layerAssistantRoutineGateway,
  layerHistoryArchive,
  ThreadHistoryArchive.layerPurgedThreadReleaseWorker.pipe(Layer.provide(layerHistoryArchive)),
  layerHistoryRecovery,
  layerAssistantMemoryGateway,
  AssistantMemoryRuntime.workerLayer.pipe(
    Layer.provideMerge(AssistantMemoryLayers.layer),
    Layer.provide(AssistantMemoryActivity.layer),
    Layer.provide(layerEventSink),
  ),
  layerAssistantRuntime,
  layerCommandReceiptStoreProvided,
  WorktreeBranchSync.layer.pipe(Layer.provide(layerThreadManagementProvided)),
  layerCore,
  layerManagedProjectFoldersProvided,
  layerThreadLaunchProvided,
  layerThreadImportProvided,
  layerScheduledTaskProvided,
  layerWorkflowsProvided,
  layerThreadWorkspaceServiceProvided,
  layerSecretRequestsProvided,
  layerFeedbackStoreProvided,
  GuestShareService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
  UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(Layer.merge(layerThreadManagementProvided, layerOrchestratorProvided)),
  ),
  layerAgentSessionScannerProvided,
  layerAgentSessionImporterProvided,
  EffectOutbox.layerPruneWorker.pipe(Layer.provide(EffectOutbox.layer)),
).pipe(
  Layer.provide(
    ResourceCleanupService.layer.pipe(
      Layer.provide(Layer.merge(layerScheduledTaskProvided, layerHistoryArchive)),
    ),
  ),
  Layer.provideMerge(layerLeaves),
  Layer.provideMerge(layerProjectService),
  Layer.provide(Scheduler.layer),
  Layer.provideMerge(layerEventInfrastructure),
  Layer.provideMerge(layerRunAdmission),
  Layer.provideMerge(layerInstructionDeliveryProvided),
);
