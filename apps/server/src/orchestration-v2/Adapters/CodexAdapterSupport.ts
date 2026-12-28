import {
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  type CodexSettings,
  type OrchestrationV2HarnessCapabilities,
  type OrchestrationV2HarnessSession,
  type HarnessInstanceId,
  type ThreadId,
} from "@xcode/contracts";
import type * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import type * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as HarnessEventLoggers from "@xcode/harness-core/server/HarnessEventLoggers";
import { AgentScope } from "@xcode/shared/AgentScope";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

import type * as ServerSettings from "../../serverSettings.ts";
import type { ServerConfig } from "../../config.ts";
import * as PortScanner from "../../preview/PortScanner.ts";

export const CODEX_DRIVER_KIND = HarnessDriverKind.make("codex");
export const CODEX_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CODEX_DRIVER_KIND);

export const codexViewedIdlePolicy = (invalidated: Effect.Effect<void> = Effect.never) => ({
  timeoutMs: 8 * 60 * 1000,
  invalidated,
});

export const CodexHarnessCapabilities = {
  instructionDelivery: { mode: "session", supportsSessionReplacement: true },
  sessions: {
    supportsMultipleHarnessThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsHarnessSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
    canForkFromSubagentThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    activeSteeringDuringCompaction: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: true,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: true,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: true,
    canCloseSubagents: true,
    canForkSubagentThread: true,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: true,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    harnessCanRollbackConversation: true,
    harnessRollbackReturnsSnapshot: true,
    harnessCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2HarnessCapabilities;

export interface CodexAppServerClientOpenInput {
  readonly instanceId: HarnessInstanceId;
  readonly threadId: ThreadId;
  readonly harnessSessionId: OrchestrationV2HarnessSession["id"];
  readonly runtimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
}

export interface CodexAppServerClientFactoryShape {
  readonly open: (input: CodexAppServerClientOpenInput) => Effect.Effect<
    CodexClient.CodexAppServerClient["Service"] & {
      readonly windowsShellThreads?: Effect.Effect<ReadonlyArray<string>>;
      /** Remembers the running program's file. The inner effect tells whether it is gone since. */
      readonly watchProgram?: Effect.Effect<Effect.Effect<boolean>>;
    },
    HarnessAdapter.HarnessAdapterOpenSessionError,
    Scope.Scope
  >;
}

export class CodexAppServerClientFactory extends Context.Service<
  CodexAppServerClientFactory,
  CodexAppServerClientFactoryShape
>()("xcode/orchestration-v2/Adapters/CodexAdapterSupport/CodexAppServerClientFactory") {}

export type CodexAdapterDriverEnv =
  | CodexAppServerClientFactory
  | Digest.Digest
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpHarnessSessions.McpHarnessSessions
  | Path.Path
  | PortScanner.PortDiscovery
  | ServerSettings.ServerSettingsService
  | ServerConfig;

export const layerAppServerClientFactory: Layer.Layer<
  CodexAppServerClientFactory,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | PortScanner.PortDiscovery
  | HarnessEventLoggers.HarnessEventLoggers
> = Layer.effect(
  CodexAppServerClientFactory,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const eventLoggers = yield* HarnessEventLoggers.HarnessEventLoggers;
    const agentScope = yield* AgentScope;
    const portDiscovery = yield* PortScanner.PortDiscovery;

    return CodexAppServerClientFactory.of({
      // `openCodexAppServerClient` owns the `CodexAdapter.open` span.
      open: Effect.fnUntraced(function* (input) {
        const { openCodexAppServerClient } = yield* Effect.tryPromise({
          try: () => import("./CodexAdapter.ts"),
          catch: (cause) =>
            new HarnessAdapter.HarnessAdapterOpenSessionError({
              driver: CODEX_DRIVER_KIND,
              harnessSessionId: input.harnessSessionId,
              cause,
            }),
        });
        return yield* openCodexAppServerClient(input).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(HarnessEventLoggers.HarnessEventLoggers, eventLoggers),
          Effect.provideService(AgentScope, agentScope),
          Effect.provideService(PortScanner.PortDiscovery, portDiscovery),
        );
      }),
    });
  }),
);

export function enabledSkillNames(
  skills: ReadonlyArray<{ readonly name: string; readonly enabled: boolean }>,
): ReadonlySet<string> {
  return new Set(skills.flatMap((skill) => (skill.enabled ? [skill.name] : [])));
}
