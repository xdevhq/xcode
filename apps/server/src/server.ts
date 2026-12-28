import * as Queue from "effect/Queue";
import * as ChannelReplies from "./channels/ChannelReplyService.ts";
import * as RepoMergePoller from "./repoEvents/RepoMergePoller.ts";
import * as Scheduler from "./scheduling/Scheduler.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as ThreadChannelReplies from "./orchestration-v2/ChannelThreadReplies.ts";
import * as ChannelWebhookIngress from "./webhooks/ChannelWebhookIngress.ts";
import * as ChannelWebhookVerification from "./webhooks/ChannelWebhookVerification.ts";
import * as ChannelDeliveryStore from "./channels/ChannelDeliveryStore.ts";
import * as ChannelService from "./channels/ChannelService.ts";
import * as GuardedNotificationHttp from "./notifications/GuardedNotificationHttp.ts";
import * as SkillDeployment from "./skills/SkillDeploymentService.ts";
import * as ResourceInstructionComposition from "./orchestration-v2/ResourceInstructionComposition.ts";
import * as SkillCatalog from "./skills/SkillCatalogService.ts";
import * as SkillRepository from "./skills/ManagedSkillRepository.ts";
import * as SkillIndex from "./skills/SkillCatalogIndex.ts";
import * as SkillWatch from "./skills/SkillWatchService.ts";
import * as NativeSkills from "./skills/NativeSkillObservationService.ts";
import * as TextCatalog from "./managedTextResources/ManagedTextResourceCatalogService.ts";
import * as ResourceAuthority from "./ResourceMutationAuthority.ts";
import * as IssueSearch from "./sourceControl/IssueSearchService.ts";
import * as ProjectTerminals from "./terminal/ProjectTerminalService.ts";
import * as ProjectWorkRuntime from "./projectWork/ProjectWorkRuntime.ts";
import * as HarnessEventLoggers from "@xcode/harness-core/server/HarnessEventLoggers";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import { SELF_HOSTED_RELAY_HOOK_INGRESS_PATH } from "@xcode/contracts/selfHostedRelayHooks";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as CiRunWatchReactor from "./orchestration-v2/CiRunWatchReactor.ts";
import * as PullRequestWatchReactor from "./orchestration-v2/PullRequestWatchReactor.ts";
import * as DelegatedTaskQuestionReactor from "./orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
// Effect wraps this raw Node HTTP server after its startup and write-error guards attach.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi, type RepositoryIdentity } from "@xcode/contracts";
import { isAgentMcpServerOff } from "@xcode/shared/agentTools";
import * as FeatureFlags from "@xcode/shared/FeatureFlags";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as KeepAwake from "./background/KeepAwake.ts";
import * as ServerConfig from "./config.ts";
import { attachRelayProofEnvironment } from "./relay/RelayProofEnvironment.ts";
import * as SelfHostedActivityPublisher from "./relay/SelfHostedActivityPublisher.ts";
import * as SelfHostedRelayAdmin from "./relay/SelfHostedRelayAdmin.ts";
import * as SelfHostedRelayAdminHttp from "./relay/SelfHostedRelayAdminHttp.ts";
import * as SelfHostedRelayConnector from "./relay/SelfHostedRelayConnector.ts";
import { resolveServerEnvironmentLabel } from "./environment/ServerEnvironmentLabel.ts";
import { loadSelfHostedRelayConnectorConfig } from "./relay/SelfHostedRelayForwardingConfig.ts";
import { redactWebhookRequestLogs, withRootRequestSpans, withUntracedRequests } from "./http.ts";
import * as ServerHttp from "./http.ts";
import {
  exemptLongUploadsFromRequestTimeout,
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import { claimLoopback, needsLoopbackClaim } from "./loopbackClaim.ts";
import * as Ws from "./ws.ts";
import * as AgentScopeLive from "./process/agentScope.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as HostPtyAdapter from "./terminal/HostPtyAdapter.ts";
import * as PullRequestHttp from "./pullRequest/http.ts";
import * as PreviewHttp from "./preview/http.ts";
import * as ThreadBrowser from "./preview/ThreadBrowser.ts";
import * as SpeechCleanupTagger from "./speech/cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "./speech/SpeechModelStore.ts";
import * as LocalSpeechSynthesis from "./speech/LocalSpeechSynthesis.ts";
import * as MathSpeech from "./speech/MathSpeech.ts";
import * as SpeechAligner from "./speech/SpeechAligner.ts";
import * as SpeechService from "./speech/SpeechService.ts";
import * as CloudSpeech from "./speech/CloudSpeech.ts";
import { speechHttpApiLayer } from "./speech/http.ts";
import * as OpenRouterSignIn from "./speech/OpenRouterSignIn.ts";
import { speechStreamRouteLayer } from "./speech/stream.ts";
import * as SpeechSynthesisStreams from "./speech/synthesisStreams.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as IssueTrackerBindings from "./persistence/IssueTrackerBindings.ts";
import * as IssueTrackerRegistry from "./issue/IssueTrackerRegistry.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as PullRequestFilesViewed from "./persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "./persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as DelegatedTaskAnalytics from "./telemetry/DelegatedTaskAnalytics.ts";
import * as HarnessUsageAnalytics from "./telemetry/HarnessUsageAnalytics.ts";
import * as ModelManifest from "./harness/ModelManifest.ts";
import * as ResetCreditCoordinator from "./harness/resetCreditCoordinator.ts";
import * as EventNdjsonLogger from "./harness/EventNdjsonLogger.ts";
import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as HarnessSecretInputs from "@xcode/harness-core/server/HarnessSecretInputs";
import * as OpenCodeRuntime from "@xcode/harness-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@xcode/harness-opencode/server/OpenCodeServerLedger";
import * as HarnessHostLive from "./harness/HarnessHostLive.ts";
import * as HarnessAutoUpdate from "./harness/HarnessAutoUpdate.ts";
import * as HarnessMaintenanceRunner from "./harness/harnessMaintenanceRunner.ts";
import * as DocumentText from "./harness/DocumentText.ts";
import * as AcpRegistrySupport from "@xcode/harness-acp-registry/server/AcpRegistrySupport";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import { sourceControlDefinitions } from "./sourceControl/sourceControlDefinitions.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import * as HarnessInstanceRegistryHydration from "./harness/HarnessInstanceRegistryHydration.ts";
import * as HarnessHostPathWatcher from "./harness/HarnessHostPathWatcher.ts";
import * as ProjectSettingsOverrideSweep from "./harness/ProjectSettingsOverrideSweep.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as McpCatalogService from "./mcp/McpCatalogService.ts";
import * as McpCatalogApplicationService from "./mcp/McpCatalogApplicationService.ts";
import * as McpCatalogAgentServers from "./mcp/McpCatalogAgentServers.ts";
import * as McpCatalogClientService from "./mcp/McpCatalogClientService.ts";
import * as McpToolsServersMove from "./mcp/McpToolsServersMove.ts";
import * as McpCatalogGateway from "./mcp/McpCatalogGateway.ts";
import * as McpCatalogGatewayHttpServer from "./mcp/McpCatalogGatewayHttpServer.ts";
import * as ProjectMcpProxyRegistry from "./mcp/ProjectMcpProxyRegistry.ts";
import * as ProjectMcpSecretStore from "./mcp/ProjectMcpSecretStore.ts";
import * as ProjectMcpOAuth from "./mcp/ProjectMcpOAuth.ts";
import * as ProjectMcpOAuthHttp from "./mcp/ProjectMcpOAuthHttp.ts";
import * as PeerForwarding from "./peer/PeerForwarding.ts";
import * as RemoteDelegation from "./peer/RemoteDelegation.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerClientPairingHttp from "./peer/http.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as HandoffGit from "./peer/handoff/HandoffGit.ts";
import * as HandoffImport from "./peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerMcpClient from "./peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as McpClientOAuth from "./mcp/McpClientOAuth.ts";
import * as McpCredentialSources from "./mcp/McpCredentialSources.ts";
import * as McpGateway from "./mcp/McpGateway.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as McpServerIcons from "./mcp/McpServerIcons.ts";
import * as McpSignInNotices from "./mcp/McpSignInNotices.ts";
import * as McpGatewayHttp from "./mcp/McpGatewayHttp.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DeviceHubProxy from "./device/DeviceHubProxy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import * as LocalAssetNavigation from "./preview/LocalAssetNavigation.ts";
import * as ServerBrowserStream from "./preview/ServerBrowserStream.ts";
import * as PreviewBrowser from "./preview/PreviewBrowser.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as GitManager from "./git/GitManager.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as HomeWidgets from "./homeWidgets.ts";
import * as Keybindings from "./keybindings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as NativeAppIconResolver from "./assets/NativeAppIconResolver.ts";
import * as AntigravityInstallation from "./harness/AntigravityInstallation.ts";
import * as HarnessInstallation from "./harness/harnessInstallation.ts";
import * as VendorCliInstallation from "./harness/VendorCliInstallation.ts";
import * as CodexInstallation from "./harness/CodexInstallation.ts";
import * as HarnessInstallationGate from "./harness/HarnessInstallationGate.ts";
import * as HarnessInstanceRegistry from "./harness/HarnessInstanceRegistry.ts";
import * as HarnessAdapterRegistry from "./orchestration-v2/HarnessAdapterRegistry.ts";
import * as HarnessRegistry from "./harness/HarnessRegistry.ts";
import * as HarnessUsageLimitsIngestion from "./harness/HarnessUsageLimitsIngestion.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as XcodeProjectFileLoader from "./project/XcodeProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovals from "./workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as WorkspaceTrash from "./workspace/WorkspaceTrash.ts";
import * as WorkspaceAgentChanges from "./workspace/WorkspaceAgentChanges.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "./vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as PullRequestReadCache from "./pullRequest/PullRequestReadCache.ts";
import * as SourceControlRateLimit from "@xcode/source-control-core/server/SourceControlRateLimit";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as Observability from "./observability/Observability.ts";
import * as HeapSnapshot from "./observability/HeapSnapshot.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as HealthTelemetry from "./telemetry/HealthTelemetry.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as AuthHttp from "./auth/http.ts";
import * as ReplayMarkers from "./auth/replayMarkers.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as PluginPackageStore from "./plugins/PluginPackageStore.ts";
import * as PluginService from "./plugins/PluginService.ts";
import * as PluginWorkerSupervisor from "./plugins/PluginWorkerSupervisor.ts";
import * as CodexManagedTokenBroker from "./harness/CodexManagedTokenBroker.ts";
import * as WebhookRoute from "./webhooks/webhookRoute.ts";
import * as RelayDeliveryProof from "./webhooks/RelayDeliveryProof.ts";
import * as McpOAuth from "./auth/McpOAuth.ts";
import * as McpOAuthHttp from "./auth/mcpOAuthHttp.ts";
import { ScheduledTaskWebhookOrigin } from "./scheduledTasks/ScheduledTaskService.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as GuestHttp from "./guest/http.ts";
import { GuestLinkHost } from "./guest/GuestShareService.ts";
import * as LinkThreadHttp from "./peer/linkThreadHttp.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as DesktopAppUpdate from "./desktopUpdate/DesktopAppUpdate.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as HistoryReads from "./diagnostics/HistoryReads.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostConnection from "./host/HostConnection.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as ProcessGroupMetrics from "./resourceTelemetry/ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as AntigravityUsage from "./harness/Drivers/AntigravityUsage.ts";
import * as MuseUsageHome from "@xcode/harness-muse/server/MuseUsageHome";
import * as CursorAccountReader from "@xcode/harness-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@xcode/harness-cursor/server/CursorUsageAccounts";
import * as UsageService from "./usage/UsageService.ts";
import * as CodexUsageHistory from "./usage/CodexUsageHistory.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as WorkflowForge from "./workflows/WorkflowForge.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as IdleCompactionService from "./orchestration-v2/IdleCompactionService.ts";
import { OrchestratorV2 } from "./orchestration-v2/Orchestrator.ts";
import * as BackgroundCompactionService from "./orchestration-v2/BackgroundCompactionService.ts";
import * as ThreadPullRequestService from "./orchestration-v2/ThreadPullRequestService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as RunFinalizationService from "./orchestration-v2/RunFinalizationService.ts";
import * as ProjectionMaintenance from "./orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import { makePersistedServerRuntimeState } from "./serverRuntimeState.ts";
import { closeNonPrivateNetworkConnections, loopbackUrlHostForAddress } from "./startupAccess.ts";
import * as OrchestrationHttp from "./orchestration-v2/http.ts";
import * as ProjectHttp from "./project/http.ts";
import * as NetService from "@xcode/shared/Net";
import { manageTailscaleServe } from "@xcode/tailscale";
import * as ServerActivation from "./serverActivation.ts";
import * as AgentPullRequestEnds from "./orchestration-v2/AgentPullRequestEnds.ts";
import * as HostTimeZone from "./scheduling/HostTimeZone.ts";
import * as WatchWorker from "./process/WatchWorker.ts";
import * as LaunchNotices from "./mcp/LaunchNotices.ts";
import * as CommandRelay from "./mcp/CommandRelay.ts";

// Escaped MCP handoff provenance can exceed find-my-way's 100-character segment default.
export const HTTP_ROUTER_CONFIG = {
  maxParamLength: 512,
} as const;

// Skip Effect's default 20 s grace; WebSocket scope finalizers already close connections gracefully.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const layerResourceAttribution = ResourceAttribution.layer;
const layerApplicationObservability = Observability.layer.pipe(
  Layer.provideMerge(layerResourceAttribution),
);

// Share rotation state so driver loggers cannot race.
const layerHarnessEventLoggers = Layer.effect(
  HarnessEventLoggers.HarnessEventLoggers,
  Effect.gen(function* () {
    const { harnessEventLogPath } = yield* ServerConfig.ServerConfig;
    const attribution = yield* ResourceAttribution.ResourceAttribution;
    const store = yield* EventNdjsonLogger.makeEventNdjsonLogStore(harnessEventLogPath, {
      attribution,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(error.message, { error }).pipe(
          Effect.annotateLogs({ scope: "harness-observability" }),
          Effect.as(undefined),
        ),
      ),
    );
    if (!store) return HarnessEventLoggers.NoOpHarnessEventLoggers;
    yield* Effect.addFinalizer(() => store.close());
    return { native: store.logger("native"), canonical: store.logger("canonical") };
  }),
);

const layerServerSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(ManagedPolicy.layer),
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

const layerHostConnection = HostConnection.layer;
const layerPtyAdapter = HostPtyAdapter.layer.pipe(Layer.provideMerge(layerHostConnection));
const layerNativeTelemetry = NativeTelemetryClient.layer.pipe(
  Layer.provideMerge(layerHostConnection),
);
const layerDesktopTelemetryReceiver = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(layerServerSettings),
);

// The launcher reads the receiver optionally, so the dependency has to be provided by hand.
const layerExternalLauncher = ExternalLauncher.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerResourceTelemetry = ResourceTelemetry.layer.pipe(
  Layer.provideMerge(layerNativeTelemetry),
  Layer.provideMerge(layerDesktopTelemetryReceiver),
);

const layerHostPowerMonitor = HostPowerMonitor.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

// A fresh receiver layer would open a second reader on the desktop telemetry fd.
const layerDesktopAppUpdate = DesktopAppUpdate.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerBackground = BackgroundPolicy.layer.pipe(
  Layer.provide(layerHostPowerMonitor),
  Layer.provideMerge(layerServerSettings),
);

const layerUsage = UsageService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AntigravityUsage.layer,
      MuseUsageHome.layer,
      CodexUsageHistory.layer,
      CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
    ).pipe(Layer.provideMerge(HarnessHostLive.layer.pipe(Layer.provide(ServerSecretStore.layer)))),
  ),
  Layer.provide(layerServerSettings),
);

const layerResourceDiagnostics = Layer.mergeAll(
  HostResources.layer.pipe(Layer.provide(layerNativeTelemetry)),
  layerResourceTelemetry,
  ProcessDiagnostics.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessResourceMonitor.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessGroupMetrics.layer.pipe(Layer.provide(layerResourceTelemetry)),
);

// NodeServices and NodeHttpServer each output Node's own spawner and file system, so each is
// followed by these.
const layerFileSystem = WatchWorker.layer.pipe(
  Layer.provide(AsarSafeFileSystem.layer),
  Layer.provide(NodeServices.layer),
);

export const layerApplicationHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    // Before binding: a host the policy does not allow must never listen, not even briefly.
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const bindHost = yield* ManagedLimits.checkServerReachability(policy, {
      authPolicy: EnvironmentAuthPolicy.resolveServerAuthPolicy(config),
      host: config.host,
      tailscaleServeEnabled: config.tailscaleServeEnabled,
      privateNetworkOnly: config.privateNetworkOnly,
    });
    yield* ManagedLimits.closeTailscaleServeTo(policy, { host: bindHost, port: config.port });
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    const server = rejectRequestsUntilServing(
      exemptLongUploadsFromRequestTimeout(
        keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
      ),
      () => Ref.getUnsafe(migrationProgress.current),
    );
    if (config.privateNetworkOnly) {
      runSync(closeNonPrivateNetworkConnections(server));
    }
    const connectorPath = yield* Config.String("XCODEAPP_RELAY_CONNECTOR_CONFIG").pipe(
      Config.option,
    );
    let hookAuthority: typeof RelayDeliveryProof.SelfHostedRelayHookAuthority.Service = null;
    let selfHostedRelayHookBaseUrl: string | null = null;
    let guestLinkHost: string | null = null;
    let selfHostedActivityFeed: SelfHostedActivityPublisher.SelfHostedActivityFeedShape | null =
      null;
    const relayReconnects = yield* Queue.sliding<void>(1);
    if (Option.isSome(connectorPath)) {
      const proofPath = yield* Config.String("XCODEAPP_STATIC_RELAY_PROOF_CONFIG").pipe(
        Config.option,
      );
      if (Option.isSome(proofPath)) {
        return yield* new SelfHostedRelayConnector.SelfHostedRelayConnectorError({
          reason: "conflicting_configuration",
        });
      }
      if (!ManagedLimits.allowsRemoteClients(policy)) {
        return yield* ManagedLimits.refuseRemoteClients(
          policy,
          "so the self-hosted relay connector cannot be started",
        );
      }
      const identity = yield* Effect.provide(
        ServerEnvironment.ServerEnvironmentIdentity,
        ServerEnvironment.layerIdentity,
      );
      const environmentId = yield* identity.getEnvironmentId;
      const connector = yield* loadSelfHostedRelayConnectorConfig(
        connectorPath.value,
        environmentId,
      );
      hookAuthority = connector.hookAuthority ?? null;
      guestLinkHost = new URL(connector.publicOrigin).host;
      const hookOrigin = connector.hookAuthority?.hookOrigin;
      if (hookOrigin !== undefined) {
        selfHostedRelayHookBaseUrl =
          hookOrigin +
          SELF_HOSTED_RELAY_HOOK_INGRESS_PATH.replace(
            "/:environmentId/:hookId/:token",
            `/${encodeURIComponent(environmentId)}`,
          );
      }
      yield* SelfHostedRelayConnector.start(server, connector, {
        host: bindHost,
        environmentId,
        onConnected: () => {
          Queue.offerUnsafe(relayReconnects, undefined);
        },
      });
      // The embedded relay host is reached the same way: its own control origin and credential.
      const cwdBaseName = (yield* Path.Path).basename(config.cwd).trim();
      const labelContext = yield* Effect.context<
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >();
      selfHostedActivityFeed = yield* SelfHostedActivityPublisher.start(
        connector,
        resolveServerEnvironmentLabel({ cwdBaseName }).pipe(
          Effect.map((label): string => label.trim() || environmentId),
          Effect.provide(ProcessRunner.layer),
          Effect.provideContext(labelContext),
          Effect.orElseSucceed(() => environmentId),
        ),
      );
    } else {
      yield* attachRelayProofEnvironment(server, {
        host: bindHost,
        environmentIdPath: config.environmentIdPath,
      });
    }
    const layerListen = NodeHttpServer.layer(() => server, {
      host: bindHost,
      port: config.port,
      gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
      // Context takeover stays enabled (ws default) so the compression
      // window is shared across frames — that also makes small frames cheap
      // to compress, so no size threshold is set (ws only honors
      // `threshold` when context takeover is disabled).
      websocket: { perMessageDeflate: true },
    });
    const layerServe = needsLoopbackClaim(yield* HostProcess.Platform, bindHost)
      ? Layer.effectDiscard(Effect.suspend(() => claimLoopback(server))).pipe(
          Layer.provideMerge(layerListen),
        )
      : layerListen;
    return layerServe.pipe(
      Layer.merge(SpawnWorker.layerServer),
      Layer.merge(layerFileSystem),
      Layer.merge(Layer.succeed(RelayDeliveryProof.SelfHostedRelayHookAuthority, hookAuthority)),
      Layer.merge(
        Layer.succeed(
          SelfHostedRelayConnector.SelfHostedRelayHookBaseUrl,
          selfHostedRelayHookBaseUrl,
        ),
      ),
      Layer.merge(
        Layer.succeed(SelfHostedActivityPublisher.SelfHostedActivityFeed, selfHostedActivityFeed),
      ),
      Layer.merge(Layer.succeed(GuestLinkHost, Effect.succeed(guestLinkHost))),
    );
  }),
).pipe(
  Layer.provide(ManagedPolicy.layer),
  // NodeHttpServer.layer also outputs NodeServices, whose spawner would shadow the wrapped one.
  (layer) => ProcessLauncher.layerServer.pipe(Layer.provideMerge(layer)),
);

const layerPlatformServices = DocumentText.layer.pipe(
  Layer.provideMerge(ProcessLauncher.layerServer),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SpawnWorker.layerServer, layerFileSystem),
  ),
);

const layerPersistence = Layer.empty.pipe(Layer.provideMerge(SqlitePersistence.layerConfig));

const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer));

const layerSourceControlProviderRegistry = SourceControlProviderRegistry.layer.pipe(
  Layer.provideMerge(SourceControlBuiltInDrivers.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerRepositoryIdentityResolver = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.gen(function* () {
    const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    return yield* RepositoryIdentityResolver.make({
      refine: Effect.fn(function* (identity: RepositoryIdentity) {
        const claimed = identity.provider !== undefined && identity.provider !== "unknown";
        for (const { kind } of sourceControlDefinitions.definitions) {
          // A host refines only identities it claimed or no host did, so others stay unloaded.
          if (claimed && kind !== identity.provider) continue;
          const provider = yield* registry.get(kind);
          if (provider.refineRepositoryIdentity === undefined) continue;
          const refined = yield* provider.refineRepositoryIdentity({
            identity,
            resolveContext: (input) =>
              registry.resolveHandle(input).pipe(Effect.map((handle) => handle.context)),
          });
          if (refined !== identity) return refined;
        }
        return identity;
      }),
    });
  }),
).pipe(Layer.provide(layerSourceControlProviderRegistry), Layer.provide(ProcessRunner.layer));

const layerPullRequestService = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  Layer.provide(PullRequestFilesViewed.layer),
  Layer.provide(PullRequestReadCache.layer),
  Layer.provide(layerSourceControlProviderRegistry),
  Layer.provide(SourceControlRateLimit.layer),
);

// Both read the one registry, so a standalone tracker connected in Settings is the same
// instance the listing reads through.
const layerIssueService = Layer.merge(IssueService.layer, IssueTrackerConnections.layer).pipe(
  Layer.provide(Layer.merge(IssueTrackerRegistry.layer, IssueTrackerBindings.layer)),
);

// One instance serves MCP link calls and refreshes snapshots on thread events.
const layerThreadIssueService = ThreadIssueService.layer;

const layerGitManager = GitManager.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
  Layer.provide(layerPullRequestService.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
  Layer.provideMerge(
    RuntimeLayer.layerProjectSetupScriptRunner.pipe(
      Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
    ),
  ),
  Layer.provideMerge(WorktreeSetupTracker.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(TextGeneration.layer.pipe(Layer.provide(layerSourceControlProviderRegistry))),
);

const layerGit = Layer.empty.pipe(
  Layer.provideMerge(layerGitManager),
  Layer.provideMerge(GitVcsDriver.layer),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(layerGit),
);

const layerSourceControlRepositoryService = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
);

const layerProjectCloneTracker = ProjectCloneTracker.layer.pipe(
  Layer.provide(layerSourceControlRepositoryService),
);

const layerKnownWorkspaces = KnownWorkspaces.layer.pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(GitVcsDriver.layer),
);

const layerReview = ReviewService.layer.pipe(
  Layer.provideMerge(layerKnownWorkspaces),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerVcs = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(layerVcsDriverRegistry))),
  Layer.provideMerge(layerGitWorkflow),
  Layer.provideMerge(layerReview),
  Layer.provideMerge(layerSourceControlRepositoryService),
  Layer.provideMerge(
    SourceControlSignIn.layer.pipe(Layer.provide(layerSourceControlProviderRegistry)),
  ),
  Layer.provideMerge(layerProjectCloneTracker),
  Layer.provideMerge(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(layerGitWorkflow),
      // The orchestration runtime also consumes the broadcaster (run
      // finalization), so the policy cannot read the store from the runtime's
      // output.
      Layer.provide(
        VcsStatusBroadcaster.layerAutoPullPolicy.pipe(Layer.provide(ProjectStore.layer)),
      ),
    ),
  ),
);

const layerCheckpointStore = CheckpointStore.layer.pipe(Layer.provide(layerVcsDriverRegistry));

const layerPortScanner = PortScanner.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(layerBackground),
);

const layerTerminal = TerminalManager.layer(
  HarnessInstanceRegistryHydration.deriveHarnessInstanceConfigMap,
).pipe(
  Layer.provide(layerPtyAdapter),
  Layer.provide(layerPortScanner),
  Layer.provide(layerNativeTelemetry),
);

const layerPreview = Layer.empty.pipe(
  Layer.provideMerge(PreviewTunnel.layer),
  Layer.provideMerge(PreviewManager.layer),
  Layer.provideMerge(layerPortScanner),
);

const layerDevice = DeviceService.layer.pipe(
  Layer.provide(layerServerSettings),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NetService.layer),
);

const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(layerWorkspaceEntries),
  Layer.provide(layerKnownWorkspaces),
);

const layerWorkspace = Layer.mergeAll(
  WorkspacePaths.layer,
  layerWorkspaceEntries,
  layerWorkspaceFileSystem,
  WorkspaceAgentChanges.layer.pipe(
    Layer.provide(ProjectionStoreV2.layer),
    Layer.provide(layerKnownWorkspaces),
    Layer.provide(layerVcsDriverRegistry),
  ),
  WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
  ),
);

const layerProjectFaviconResolver = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(XcodeProjectFileLoader.layer),
);

const layerServerEnvironment = ServerEnvironment.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(layerServerSettings),
);

// Exposes the store too: asset delivery resolves panel files through it.
const layerPlugins = PluginService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
  Layer.provideMerge(PluginWorkerSupervisor.layer),
  Layer.provideMerge(PluginPackageStore.layer),
  Layer.provide(ServerSecretStore.layer),
);

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(layerPersistence),
  Layer.provide(layerServerEnvironment),
  Layer.provide(ServerSecretStore.layer),
);

const layerScheduledTaskWebhookOrigin = Layer.effect(
  ScheduledTaskWebhookOrigin,
  Effect.gen(function* () {
    const selfHostedRelayHookBaseUrl = yield* SelfHostedRelayConnector.SelfHostedRelayHookBaseUrl;
    return Effect.succeed({ relayHookBaseUrl: null, selfHostedRelayHookBaseUrl });
  }),
);

const layerMcpSignInNotices = McpSignInNotices.layer.pipe(
  Layer.provide(
    Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
  ),
);

const layerMcpCatalogRuntime = McpCatalogApplicationService.layer.pipe(
  Layer.provide(layerMcpSignInNotices),
  Layer.provideMerge(
    McpCatalogGateway.layer.pipe(Layer.provideMerge(ProjectMcpProxyRegistry.layer)),
  ),
  Layer.provideMerge(ProjectMcpOAuth.layer),
  Layer.provideMerge(McpCredentialSources.layer),
  Layer.provideMerge(ProjectMcpSecretStore.layer),
  Layer.provideMerge(McpCatalogService.layer),
  Layer.tap((context) =>
    Context.get(context, McpCatalogApplicationService.McpCatalogApplicationService).recover(),
  ),
);

const layerSkillRepository = SkillRepository.layer;
const layerSkillIndex = SkillIndex.layer.pipe(Layer.provide(layerSkillRepository));
const layerSkillWatch = SkillWatch.layer.pipe(
  Layer.provide(layerSkillIndex),
  Layer.provide(layerSkillRepository),
);
const layerSkillCatalog = SkillCatalog.layer.pipe(
  Layer.provide(NativeSkills.layer),
  Layer.provide(layerSkillWatch),
  Layer.provide(layerSkillIndex),
  Layer.provide(layerSkillRepository),
);

const layerTaskFolders = TaskFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      TaskFolderStore.layer,
      LayoutCommandApprovals.layer,
      ManagedPolicy.layer,
      ProjectStore.layer,
      ProjectionStoreV2.layer,
      VcsProcess.layer,
    ),
  ),
  Layer.provide(layerGitWorkflow),
);

const layerChannels = ChannelService.layer.pipe(
  Layer.provideMerge(Layer.merge(ChannelDeliveryStore.layer, ChannelWebhookVerification.layer)),
  Layer.provide(GuardedNotificationHttp.layer),
  Layer.tap((context) => Context.get(context, ChannelService.ChannelService).start),
);

const layerRepoMergePoller = RepoMergePoller.layer.pipe(
  Layer.tap((context) => Context.get(context, RepoMergePoller.RepoMergePoller).start),
  Layer.provide(
    Layer.effect(
      RepoMergePoller.RepoMergeTriggers,
      Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        return {
          listProjectIds: tasks
            .listRepoMergeProjectIds()
            .pipe(
              Effect.mapError(
                (cause) =>
                  new RepoMergePoller.RepoMergePollError({ operation: "tasks-list", cause }),
              ),
            ),
          record: Effect.fn("RepositoryMergeTriggers.record")((event) =>
            tasks
              .recordRepoMerge(event)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new RepoMergePoller.RepoMergePollError({ operation: "tasks-record", cause }),
                ),
              ),
          ),
        };
      }),
    ),
  ),
  Layer.provide(Scheduler.layer),
  Layer.provide(layerPullRequestService),
);

const layerOrchestrationV2Runtime = RuntimeLayer.layerProduction.pipe(
  Layer.provideMerge(layerServerEnvironment),
  Layer.provideMerge(layerMcpCatalogRuntime),
  Layer.provide(
    WorkflowForge.layer.pipe(
      Layer.provide(layerIssueService),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
  Layer.provide(UsageLimitSources.layerResetFallback),
  Layer.provide(layerTaskFolders),
  Layer.provide(layerScheduledTaskWebhookOrigin),
  Layer.provide(HarnessUsageAnalytics.layer),
  Layer.provide(layerCheckpointStore),
  Layer.provide(layerGitWorkflow),
  Layer.provide(
    RunFinalizationService.layerObserver.pipe(
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
);

const layerOrchestrationApplication = Layer.merge(
  CheckpointDiffQuery.layer,
  NativeChildWorkQuery.layer,
).pipe(Layer.provideMerge(layerCheckpointStore), Layer.provideMerge(layerOrchestrationV2Runtime));

const layerThreadSettlementWorker = Layer.effectDiscard(
  ThreadSettlementService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService), Layer.provide(ProjectionStoreV2.layer));

const layerIdleCompactionWorker = Layer.effectDiscard(
  IdleCompactionService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerBackgroundCompactionWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const service = yield* BackgroundCompactionService.make;
    yield* service.start(orchestrator.streamReactorEvents("withTurnItems"));
  }),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerThreadPullRequestWorker = Layer.effectDiscard(
  ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService));

const layerHarnessInstallationRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const antigravity = yield* AntigravityInstallation.AntigravityInstallation;
    const codex = yield* CodexInstallation.CodexInstallation;
    const instances = yield* HarnessInstanceRegistry.HarnessInstanceRegistry;
    const harnesses = yield* HarnessRegistry.HarnessRegistry;
    yield* Stream.merge(
      antigravity.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
      codex.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
    ).pipe(
      Stream.runForEach((state) =>
        instances.listInstances.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries.filter((instance) => instance.driverKind === state.driver),
              (instance) => harnesses.refreshInstance(instance.instanceId),
              { discard: true },
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

// The desktop app and the background service start the server again after it exits.
const layerServerRestart = Layer.effect(
  DatabaseStorage.ServerRestart,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    // As in runServerCommand, only the desktop app passes a bootstrap token; `serve --mode desktop` by hand has no supervisor.
    const desktopLaunched = config.mode === "desktop" && config.desktopBootstrapToken !== undefined;
    if (!desktopLaunched && !launcher.managed) return null;
    // Stop as a SIGTERM would: runMain's listener interrupts the server, so its shutdown path runs.
    return Effect.sync(() => void process.emit("SIGTERM"));
  }),
);

const layerRuntimeCoreDependenciesBase = Layer.mergeAll(
  layerRepoMergePoller,
  AgentAwarenessRelay.layer,
  HarnessHostPathWatcher.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
  HostTimeZone.layer,
  layerThreadSettlementWorker,
  layerIdleCompactionWorker,
  StorageCleanup.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStoreV2.layer,
        ThreadCommandExecutor.layer,
        RuntimeLayer.layerEventSink,
        IdAllocator.layer,
      ),
    ),
  ),
  WorkspaceTrash.layerSweeper,
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(layerServerRestart),
  ),
  layerThreadPullRequestWorker,
  KeepAwake.layer,
  DelegatedTaskAnalytics.layer,
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PullRequestSyncReactor.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* CiRunWatchReactor.CiRunWatchReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provide(CiRunWatchReactor.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestWatchReactor.PullRequestWatchReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provide(PullRequestWatchReactor.layer),
    Layer.provide(AgentPullRequestEnds.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      yield* service.start();
    }),
  ).pipe(Layer.provide(DelegatedTaskQuestionReactor.layer), Layer.provide(ProjectionStoreV2.layer)),
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* (yield* OrchestrationMilestones.OrchestrationMilestones).start();
    }),
  ).pipe(Layer.provide(OrchestrationMilestones.layer), Layer.provide(ProjectionStoreV2.layer)),
  HarnessUsageLimitsIngestion.layer,
  layerHarnessInstallationRefresh,
  HarnessInstallation.layer,
  ReplayMarkers.layer,
  Layer.effectDiscard(ProjectSettingsOverrideSweep.sweep),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const sessions = yield* McpHarnessSessions.McpHarnessSessions;
      // A removed or disabled server won't start again to report recovery.
      const changes = yield* settings.subscribeChanges;
      let previous = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      yield* changes.pipe(
        Stream.runForEach((current) => {
          const before = previous;
          previous = current;
          return sessions.clearStartupFailures(({ name, definedBy, projectId }) => {
            if (definedBy === "agent") return isAgentMcpServerOff(current, name);
            if (before === undefined) return false;
            const config = (value: typeof current) =>
              projectId === null
                ? value.mcpServers[name]
                : value.projectSettingsOverrides[projectId]?.mcpServers?.[name];
            return JSON.stringify(config(before)) !== JSON.stringify(config(current));
          });
        }),
        Effect.forkScoped,
      );
    }),
  ),
)
  .pipe(
    Layer.provideMerge(ThreadChannelReplies.layer),
    Layer.provideMerge(layerOrchestrationApplication),
    Layer.provideMerge(layerChannels),
    Layer.provideMerge(
      ResourceInstructionComposition.layer.pipe(Layer.provideMerge(layerSkillCatalog)),
    ),
    // One hub, which the feeders above and the workflow store inside the runtime publish to.
    Layer.provideMerge(MilestoneHub.layer),
    Layer.provideMerge(Layer.merge(layerTaskFolders, LayoutCommandApprovalWrites.layer)),
  )
  .pipe(
    Layer.provideMerge(RuntimeLayer.layerEventInfrastructure),
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectStore.layer,
        ProjectionStoreV2.layer,
        ThreadSearch.layer,
        PendingSettleScripts.layer,
      ),
    ),
    Layer.provideMerge(SecretCheck.layer),
    Layer.provideMerge(SecretResolver.layer),
    // Above the settings it writes when a theme is applied.
    Layer.provideMerge(Layer.merge(EnvironmentTheme.layer, HomeWidgets.layer)),
    Layer.provideMerge(layerServerSettings),
    Layer.provideMerge(layerSourceControlProviderRegistry),
    Layer.provideMerge(layerGit),
    Layer.provideMerge(layerVcs),
    Layer.provideMerge(Layer.mergeAll(layerTerminal, layerPreview, layerDevice)),
    Layer.provideMerge(HistoryReads.layer.pipe(Layer.provideMerge(layerPersistence))),
    Layer.provideMerge(Layer.mergeAll(Keybindings.layer, UsageLimitSources.layer)),
    Layer.provideMerge(HarnessRegistry.layer),
    Layer.provideMerge(
      HarnessInstanceRegistryHydration.layer.pipe(
        Layer.provide(SqlitePersistence.layerConfig),
        Layer.provide(layerNativeTelemetry),
      ),
    ),
    // One gate for the server, below hydration so the Claude adapter sees it: layers memoize by
    // reference, so the runtime layer shares it.
    Layer.provideMerge(HarnessInstallationGate.layer),
    // Provider hydration builds the Claude runner, which reports agents to the same scanner the
    // terminal and preview layers share.
    Layer.provideMerge(layerPortScanner),
    Layer.provideMerge(
      Layer.mergeAll(
        AntigravityInstallation.AntigravityInstallation.layer.pipe(
          Layer.provide(layerServerSettings),
        ),
        CodexInstallation.CodexInstallation.layer,
        VendorCliInstallation.layer,
      ),
    ),
  );

const layerRuntimeCoreDependencies = layerRuntimeCoreDependenciesBase.pipe(
  Layer.provideMerge(layerPtyAdapter),
  Layer.provideMerge(AcpRegistrySupport.layerFromHost.pipe(Layer.provide(HarnessHostLive.layer))),
  Layer.provideMerge(
    Layer.mergeAll(
      layerHarnessEventLoggers,
      ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
      ResetCreditCoordinator.layer,
      HarnessLatestVersions.layer,
      McpHarnessSessions.layer,
      HarnessSecretInputs.layer,
    ),
  ),
  Layer.provideMerge(
    OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            return OpenCodeServerLedger.layer({ stateDir: config.stateDir });
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerWorkspace),
  Layer.provideMerge(layerPlugins),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(Layer.mergeAll(NativeAppIconResolver.layer, layerProjectFaviconResolver)),
  Layer.provideMerge(layerRepositoryIdentityResolver),
  Layer.provideMerge(CodexManagedTokenBroker.layer),
  Layer.provideMerge(layerServerEnvironment),
  Layer.provideMerge(layerAuth),
  Layer.provideMerge(Layer.mergeAll(AssetSigner.layer, WorkspacePreviewRevisions.layer)),
  Layer.provideMerge(ServerSecretStore.layer),
);

const layerRuntimeDependencies = layerRuntimeCoreDependencies.pipe(
  Layer.provideMerge(layerUsage),
  Layer.provideMerge(layerBackground),
  // The same layer the event sink uses; memoized, subscriptions and batch ranking share it.
  Layer.provideMerge(ThreadViewers.layer),
  Layer.provideMerge(layerResourceDiagnostics),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(TriageService.layer.pipe(Layer.provide(GitVcsDriver.layer))),
  // Layers memoize by reference, so this is the same policy the settings layer reads.
  // The event loop monitor reports stalls to analytics, so it is built over it.
  Layer.provideMerge(
    Layer.merge(
      EventLoopMonitor.layer,
      // The receiver is the one the other layers share: a layer is built once per reference.
      HealthTelemetry.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
    ).pipe(
      Layer.provideMerge(
        AnalyticsService.layer.pipe(
          Layer.provide(ManagedPolicy.layer),
          Layer.provide(layerServerSettings),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerExternalLauncher),
  Layer.provideMerge(RemoteOpenTargets.layer.pipe(Layer.provide(ProcessRunner.layer))),
  Layer.provideMerge(DirectEndpoints.layer.pipe(Layer.provide(layerServerEnvironment))),
  Layer.provideMerge(ServerLifecycleEvents.layer),
  Layer.provideMerge(
    SelfHostedRelayAdmin.layer.pipe(
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(FetchHttpClient.layer),
    ),
  ),
  // GitVcsDriver.layer is memoized and some of its build sites live outside this file, so the
  // fetch interval goes in context here, before the first build captures it.
  Layer.provideMerge(VcsAutomaticFetchInterval.layer.pipe(Layer.provide(layerServerSettings))),
  Layer.provide(NetService.layer),
);

const layerCommandReadiness = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) =>
      startup.awaitCommandReady.pipe(Effect.orDie, Effect.andThen(httpEffect)),
    ),
  { global: true },
);

/** Client transports accept their services from the caller; startup owns no native work here. */
export const makeClientApplicationRoutes = Layer.mergeAll;
export const layerClientWebSocketRoutes = Ws.layer;

export const serveClientApplication = HttpRouter.serve;

const layerMakeRoutes = Layer.mergeAll(
  makeClientApplicationRoutes(
    Layer.mergeAll(
      HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
        Layer.provide(AuthHttp.layer),
        Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
        Layer.provide(
          PeerClientPairingHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer)),
        ),
        Layer.provide(OrchestrationHttp.layer),
        Layer.provide(PullRequestHttp.layer),
        Layer.provide(PreviewHttp.layer.pipe(Layer.provide(ThreadBrowser.layer))),
        Layer.provide(ProjectHttp.layer),
        Layer.provide(speechHttpApiLayer),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(
          WebhookRoute.layer.pipe(
            Layer.provide(RelayDeliveryProof.layer),
            Layer.provide(ChannelWebhookIngress.layer),
            Layer.provide(
              ChannelReplies.layer.pipe(
                Layer.tap(
                  (context) => Context.get(context, ChannelReplies.ChannelReplyService).start,
                ),
              ),
            ),
          ),
        ),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provide(ServerHttp.layerApiBodyLimit),
      ),
      ServerHttp.layerOtlpTracesProxyRoute,
      ServerHttp.layerDesktopReadinessProofRoute,
      ServerHttp.layerAssetRoute,
      ServerHttp.layerAttachmentUploadRoute,
      SelfHostedRelayAdminHttp.layer,
      LinkThreadHttp.layer,
      DeviceHubProxy.layer,
      ServerBrowserStream.routeLayer.pipe(Layer.provide(LocalAssetNavigation.layer)),
      PreviewTunnel.routeLayer,
      McpCatalogGatewayHttpServer.layer,
      ProjectMcpOAuthHttp.layer,
    ),
    GuestHttp.layer,
    ServerHttp.layerStaticAndDevRoute,
    layerClientWebSocketRoutes,
    speechStreamRouteLayer,
    SpeechSynthesisStreams.speechSynthesisAudioRouteLayer,
  ),
  McpGatewayHttp.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectionStoreV2.layer, layerMcpSignInNotices)),
  ),
  McpHttpServer.layer.pipe(
    Layer.provide(HarnessAdapterRegistry.layerFromHarnessInstanceRegistry),
    Layer.provide(McpOAuth.layerMcpClientAuthenticator),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  // Follows delegated tasks running in linked environments, including after a restart.
  Layer.effectDiscard(
    RemoteDelegation.RemoteDelegation.pipe(Effect.flatMap((remote) => remote.start())),
  ),
  // Runs moves that waited for a turn to end, and settles any a restart cut short.
  Layer.effectDiscard(
    ThreadHandoff.ThreadHandoff.pipe(Effect.flatMap((handoff) => handoff.start_())),
  ),
  Layer.effectDiscard(McpToolsServersMove.follow.pipe(Effect.forkScoped)),
  // Shares the WebSocket's HarnessMaintenanceRunner, so its updates queue behind manual ones.
  HarnessAutoUpdate.layer,
)
  .pipe(
    Layer.provide(McpCatalogAgentServers.layer.pipe(Layer.provideMerge(McpToolsServersMove.layer))),
    Layer.provide(McpCatalogClientService.layer),
    Layer.provide(ProjectTerminals.ProjectTerminalServiceLive),
    Layer.provide(IssueSearch.layer),
    Layer.provide(ResourceAuthority.layer),
    Layer.provide(TextCatalog.layer),
    Layer.provide(SkillDeployment.layer),
  )
  .pipe(
    Layer.provide(
      PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer)),
    ),
    Layer.provide(ProjectWorkRuntime.executionLayer),
    // delegate_task to a linked environment, from /mcp and the follower above, and what
    // xcode_thread_launch owes its caller when the launch ends.
    Layer.provide(
      Layer.merge(
        RemoteDelegation.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
        LaunchNotices.layer,
      ),
    ),
    // Links agents ask for: shown in a thread from /mcp, answered over WebSocket.
    Layer.provide(PeerLinkRequests.layer),
    Layer.provide(
      Layer.merge(
        ThreadHandoff.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
        HandoffImport.layer,
      ).pipe(Layer.provideMerge(HandoffGit.layer)),
    ),
    // Share the service so HTTP/WS clients single-flight reads and invalidate each other's cached patches.
    Layer.provide(layerPullRequestService),
    Layer.provide(layerThreadIssueService),
    Layer.provide(layerIssueService),

    // The same activity instance RunExecutionService reports to, by layer memoization.
    Layer.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(Layer.merge(DesktopBrowserChannel.layer, PreviewAgentActivity.layer)),
      ),
    ),
    Layer.provide(PreviewBrowser.layer),
    // Links to other environments, shared by clients (WebSocket) and agents (/mcp).
    Layer.provide(
      Layer.mergeAll(PeerForwarding.layer, PeerThreadRelay.layer, PeerClientPairing.layer).pipe(
        Layer.provideMerge(PeerMcpClient.layer),
        Layer.provideMerge(PeerLinks.layer),
      ),
    ),
    // Grouped because `.pipe` is only typed up to 20 steps.
    Layer.provide(
      SpeechSynthesisStreams.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SpeechService.layer.pipe(
              Layer.provide(layerServerSettings),
              Layer.provide(SpeechCleanupTagger.layer),
            ),
            SpeechAligner.layer.pipe(Layer.provideMerge(LocalSpeechSynthesis.layer)),
            MathSpeech.layer,
          ).pipe(Layer.provide(SpeechModelStore.layer)),
        ),
      ),
    ),
    Layer.provide(
      OpenRouterSignIn.layer.pipe(
        Layer.provideMerge(CloudSpeech.layer.pipe(Layer.provide(SecretResolver.layer))),
      ),
    ),
    Layer.provide(layerServerSettings),
    Layer.provide(PreviewAutomationBroker.layer),
    Layer.provide(
      ServerSelfUpdate.layer.pipe(
        Layer.provide(layerDesktopAppUpdate),
        Layer.provide(ServerSecretStore.layer),
        Layer.provideMerge(ServerSelfUpdate.layerRefusedUpdates),
      ),
    ),
    Layer.provide(HarnessMaintenanceRunner.layer),
    Layer.provide(layerCommandReadiness),
    Layer.provide(ServerHttp.layerBrowserApiCors),
    Layer.provide(ServerHttp.layerHttpCompression),
  );

/** `serverStartup.ts` provides the ownership and prepares the environment these services copy. */
export const layerApplication = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const ownership = yield* ServerOwnership.ServerOwnership;
    const activation = yield* Deferred.make<void>();
    const awaitActivation = Deferred.await(activation);
    const layerActivation = Layer.succeed(ServerActivation.ServerActivation, awaitActivation);
    const runtimeStateParked = yield* Deferred.make<void>();
    const tailscaleParked = yield* Deferred.make<void>();
    const tailscaleServePublished = yield* Deferred.make<boolean>();
    const routesReady = yield* Deferred.make<void>();
    const layerLauncher = ServiceLauncherClient.layer;

    const layerHttpListening = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
      }),
    );
    const layerDesktopReadySignal = Layer.effectDiscard(
      Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
        yield* startup.awaitCommandReady.pipe(
          Effect.andThen(receiver.announceServerReady),
          Effect.ignore,
          Effect.forkScoped,
        );
      }),
    );
    const layerRuntimeState = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* Deferred.succeed(runtimeStateParked, undefined).pipe(Effect.orDie);
        yield* awaitActivation;
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) {
          return;
        }

        const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
        const state = yield* makePersistedServerRuntimeState({
          config,
          port: address.port,
          serviceManaged: launcher.managed,
          managedPolicy: yield* ManagedPolicy.loadedPolicy(yield* ManagedPolicy.ManagedPolicy),
        });
        yield* ownership
          .publish(state)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to persist server runtime state", { cause }),
            ),
          );
      }),
    );
    const layerTailscaleServe = config.tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.gen(function* () {
            yield* Deferred.succeed(tailscaleParked, undefined).pipe(Effect.orDie);
            yield* awaitActivation;
            yield* Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return false;
              }
              return yield* manageTailscaleServe({
                localPort: address.port,
                servePort: config.tailscaleServePort,
                localHost: loopbackUrlHostForAddress(address),
              });
            }).pipe(
              Effect.onExit((exit) =>
                Deferred.succeed(tailscaleServePublished, Exit.isSuccess(exit) && exit.value),
              ),
            );
          }),
        ).pipe(Layer.provide(NetService.layer))
      : Layer.empty;
    const layerRuntimeServices = ServerRuntimeStartup.layerWithOptions({
      activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
      awaitTailscaleServePublished: Deferred.await(tailscaleServePublished),
      awaitAuxiliaryParked: Effect.all(
        [
          Deferred.await(runtimeStateParked),
          Deferred.await(routesReady),
          ...(config.tailscaleServeEnabled ? [Deferred.await(tailscaleParked)] : []),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
    }).pipe(Layer.provideMerge(layerRuntimeDependencies), Layer.provide(layerLauncher));

    const layerRoutes = serveClientApplication(layerMakeRoutes.pipe(Layer.provide(layerLauncher)), {
      disableLogger: !config.logWebSocketEvents,
      middleware: redactWebhookRequestLogs,
      routerConfig: HTTP_ROUTER_CONFIG,
    }).pipe(
      withUntracedRequests,
      withRootRequestSpans,
      Layer.tap(() => Deferred.succeed(routesReady, undefined).pipe(Effect.orDie)),
    );
    const relayOptions = config.selfHostedRelay;
    const layerRelay =
      relayOptions === undefined
        ? Layer.empty
        : Layer.unwrap(
            Effect.gen(function* () {
              if (relayOptions.forwardingConfigPath !== undefined) {
                const policy = yield* ManagedPolicy.ManagedPolicy;
                if (!ManagedLimits.allowsRemoteClients(policy)) {
                  return yield* ManagedLimits.refuseRemoteClients(
                    policy,
                    "so self-hosted relay forwarding cannot listen",
                  );
                }
              }
              const { layerHosted } = yield* Effect.promise(
                () => import("./relay/SelfHostedRelayApplication.ts"),
              );
              const relayAdmin = yield* SelfHostedRelayAdmin.SelfHostedRelayAdmin;
              return layerHosted({
                ...relayOptions,
                onListening: (relay, bootstrapOwner) =>
                  relayAdmin
                    .attachEmbedded(relay, bootstrapOwner)
                    .pipe(
                      Effect.catch(() =>
                        Effect.logWarning("Could not link this environment to its embedded relay"),
                      ),
                    ),
              });
            }),
          ).pipe(Layer.provide(ManagedPolicy.layer));
    const layerServerApplication = Layer.mergeAll(
      // Discard unused forks before runtime shutdown closes the harness connections.
      layerBackgroundCompactionWorker,
      layerRoutes,
      layerHttpListening,
      layerDesktopReadySignal,
      layerRuntimeState.pipe(Layer.provide(layerLauncher)),
      HeapSnapshot.layer,
    );

    return layerServerApplication.pipe(
      Layer.provide(layerRelay),
      Layer.provideMerge(layerRuntimeServices),
      // Serve and session recovery can shut down together while the HTTP listener still owns its port.
      Layer.merge(layerTailscaleServe),
      // One gateway for the sessions that route through it and the /mcp/up route that serves them.
      Layer.provideMerge(
        CommandRelay.layer.pipe(
          Layer.provideMerge(McpGateway.layer),
          Layer.provideMerge(McpClientOAuth.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        ),
      ),
      Layer.provideMerge(AgentMcpServers.layer.pipe(Layer.provide(layerServerSettings))),
      Layer.provideMerge(McpServerIcons.layer),
      Layer.provideMerge(McpSessionRegistry.layer.pipe(Layer.provide(layerServerEnvironment))),
      Layer.provide(layerActivation),
      Layer.provideMerge(
        Layer.merge(
          layerApplicationHttpServer.pipe(Layer.provide(layerActivation)),
          ServiceLauncherClient.layerReportTrialMigrations,
        ),
      ),
      Layer.provide(layerApplicationObservability),
      Layer.provide(DatabaseMigrationProgress.layer),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(AgentScopeLive.layer),
      Layer.provideMerge(layerPlatformServices),
      Layer.provideMerge(FeatureFlags.layer),
    );
  }),
);
