import { instructionDeliveryDecision } from "./InstructionDelivery.ts";
import { freezeInstructionSnapshot } from "@xcode/harness-core/server/instructionSnapshot";
import { AgentScope } from "@xcode/shared/AgentScope";
import * as KeyedLock from "@xcode/shared/KeyedLock";
import { resolveProjectSettings } from "@xcode/shared/projectSettings";
import {
  CommandId,
  isOrchestrationV2WorkActive,
  ModelSelection,
  type OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2HarnessSession,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  type RunId,
  ThreadId,
  type OrchestrationV2TurnItem,
  type HarnessThreadId,
  type OrchestrationV2InstructionSnapshot,
  type HarnessTurnId,
} from "@xcode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  harnessSessionsTotal,
  harnessTurnDuration,
  harnessTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import { HarnessWorkspaceMissingError } from "../harness/Errors.ts";
import * as HarnessInstallationGate from "../harness/HarnessInstallationGate.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import {
  EMPTY_MCP_HARNESS_SESSION_TOOLS,
  type McpHarnessSessionTools,
} from "@xcode/harness-core/server/mcpSession";
import * as HostProcess from "@xcode/shared/HostProcess";
import { agentTools, resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { McpCatalogApplicationService } from "../mcp/McpCatalogApplicationService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  awaitingHarnessThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
} from "./RestartBackgroundNote.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessEventIngestor from "./HarnessEventIngestor.ts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import { makeHarnessFailure } from "@xcode/harness-core/server/failure";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@xcode/harness-core/server/subagentProjection";
import * as HarnessAdapterRegistry from "./HarnessAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
// Without native resume, a released session comes back as a summary of the thread, so it stays longer.
const NO_NATIVE_RESUME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
export const HARNESS_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (harnessThreadId: HarnessThreadId) => `${harnessThreadId}#`;
const busyTurnKey = (harnessThreadId: HarnessThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(harnessThreadId)}${runOrdinal}`;
interface OwnBusyTurns {
  readonly harnessThreadIds: ReadonlyArray<HarnessThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.harnessThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const HARNESS_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type HarnessErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type HarnessRetryItem = HarnessErrorItem & {
  readonly harnessTurnId: HarnessTurnId;
  readonly harnessThreadId: HarnessThreadId;
  readonly retry: NonNullable<HarnessErrorItem["retry"]>;
};
/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;
const WORKING_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
export const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

export const HarnessSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type HarnessSessionReleaseReason = typeof HarnessSessionReleaseReason.Type;

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

export class HarnessSessionOpenError extends Schema.TaggedError<HarnessSessionOpenError>()(
  "HarnessSessionOpenError",
  {
    instanceId: HarnessInstanceId,
    harnessSessionId: HarnessSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.harnessSessionId}.`;
  }
}

export class HarnessSessionLookupError extends Schema.TaggedError<HarnessSessionLookupError>()(
  "HarnessSessionLookupError",
  {
    harnessSessionId: HarnessSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.harnessSessionId}.`;
  }
}

export class HarnessSessionCloseError extends Schema.TaggedError<HarnessSessionCloseError>()(
  "HarnessSessionCloseError",
  {
    harnessSessionId: HarnessSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.harnessSessionId}.`;
  }
}

export class HarnessSessionReleaseError extends Schema.TaggedError<HarnessSessionReleaseError>()(
  "HarnessSessionReleaseError",
  {
    harnessSessionId: HarnessSessionId,
    reason: HarnessSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.harnessSessionId}.`;
  }
}

export class HarnessSessionActivityError extends Schema.TaggedError<HarnessSessionActivityError>()(
  "HarnessSessionActivityError",
  {
    harnessSessionId: HarnessSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.harnessSessionId}.`;
  }
}

export const HarnessSessionManagerV2Error = Schema.Union([
  HarnessSessionOpenError,
  HarnessWorkspaceMissingError,
  HarnessSessionLookupError,
  HarnessSessionCloseError,
  HarnessSessionReleaseError,
  HarnessSessionActivityError,
]);
export type HarnessSessionManagerV2Error = typeof HarnessSessionManagerV2Error.Type;

export interface HarnessSessionManagerV2Shape {
  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
    readonly threadId: ThreadId;
    readonly harnessSessionId: HarnessSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: HarnessAdapter.HarnessAdapterV2RuntimePolicy;
    readonly expectedDriver?: HarnessDriverKind;
    readonly resumeFromSession?: OrchestrationV2HarnessSession;
    readonly initialNativeThreadId?: string;
    readonly initialHarnessItemIdentityVersion?: 2;
  }) => Effect.Effect<HarnessAdapter.HarnessAdapterV2SessionRuntime, HarnessSessionManagerV2Error>;
  /** Refuses, before any workspace change, a session `open` would refuse for its driver. */
  readonly checkCompatible: (input: {
    readonly harnessSessionId: HarnessSessionId;
    readonly instanceId: HarnessInstanceId;
    readonly expectedDriver: HarnessDriverKind;
  }) => Effect.Effect<void, HarnessSessionOpenError>;
  readonly get: (
    harnessSessionId: HarnessSessionId,
  ) => Effect.Effect<
    Option.Option<HarnessAdapter.HarnessAdapterV2SessionRuntime>,
    HarnessSessionManagerV2Error
  >;
  readonly isLive: (harnessSessionId: HarnessSessionId) => Effect.Effect<boolean>;
  readonly close: (
    harnessSessionId: HarnessSessionId,
  ) => Effect.Effect<void, HarnessSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: HarnessInstanceId,
  ) => Effect.Effect<void, HarnessSessionManagerV2Error>;
  readonly release: (input: {
    readonly harnessSessionId: HarnessSessionId;
    readonly reason: HarnessSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<void, HarnessSessionManagerV2Error>;
  readonly detach: (input: {
    readonly harnessSessionId: HarnessSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
    readonly handoffHarnessThread?: OrchestrationV2HarnessThread;
  }) => Effect.Effect<void, HarnessSessionManagerV2Error>;
  /**
   * Releases the session unless, at the moment of removal, a turn is busy on it other than one
   * of `ownHarnessThreadIds` from a run up to `throughRunOrdinal`. Checked atomically with turn
   * starts. Succeeds with whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly harnessSessionId: HarnessSessionId;
    readonly ownHarnessThreadIds: ReadonlyArray<HarnessThreadId>;
    readonly throughRunOrdinal: number;
    /** Keeps the session when it succeeds with true, checked atomically with the removal. */
    readonly keepIf?: Effect.Effect<boolean>;
    readonly reason: HarnessSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, HarnessSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly harnessSessionId: HarnessSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Forgets that the thread has this provider thread loaded, so its next resume reaches the
   * adapter. Leaves the attachment, idle unload and MCP credential alone, unlike detach.
   */
  readonly forgetLoadedHarnessThread: (input: {
    readonly harnessSessionId: HarnessSessionId;
    readonly threadId: ThreadId;
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: HarnessAdapter.HarnessAdapterV2RuntimePolicy;
  }) => Effect.Effect<void>;
  /** The thread's latest predicted next prompt, then each replacement. */
  readonly subscribePromptSuggestion: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2PromptSuggestion>;
}

export class HarnessSessionManagerV2 extends Context.Service<
  HarnessSessionManagerV2,
  HarnessSessionManagerV2Shape
>()("xcode/orchestration-v2/HarnessSessionManager/HarnessSessionManagerV2") {}

interface LiveSessionEntry {
  readonly instructionSnapshot?: OrchestrationV2InstructionSnapshot;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly loadedHarnessThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  /** null marks an unknown catalog; undefined means MCP refresh is not configured. */
  readonly openedWithLinkedEnvironments: boolean | null | undefined;
  readonly linkedEnvironmentsByThread: ReadonlyMap<ThreadId, boolean | null>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleHarnessThreads: boolean;
  readonly runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime;
  readonly exposedRuntime: HarnessAdapter.HarnessAdapterV2SessionRuntime;
  readonly eventSubscribers: Ref.Ref<
    ReadonlyMap<number, Queue.Queue<HarnessSessionEventSignal, Cause.Done>>
  >;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  /** Increases with every open, so a late release can tell a replacement took its session id. */
  readonly openGeneration: number;
  readonly idleGeneration: number;
  readonly busyTurns: ReadonlySet<string>;
  readonly idleFiber: Fiber.Fiber<void, never> | null;
  readonly pinnedSinceMs: number | null;
  /** Keyed by native thread: a fresh session leaves the replaced one to unload on its own timer. */
  readonly idleThreadUnloads: ReadonlyMap<HarnessThreadId, IdleThreadUnload>;
}

interface IdleThreadUnload {
  readonly threadId: ThreadId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

type HarnessSessionEventSignal =
  | { readonly type: "event"; readonly event: HarnessAdapter.HarnessAdapterV2Event }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<HarnessAdapter.HarnessAdapterV2Error>;
    };

export interface HarnessSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly configureMcp?: boolean;
}

function releaseStatusFor(
  reason: HarnessSessionReleaseReason,
): OrchestrationV2HarnessSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: HarnessSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

function sessionKey(harnessSessionId: HarnessSessionId): string {
  return String(harnessSessionId);
}

function sessionScopedArtifactThreadId(
  event: HarnessAdapter.HarnessAdapterV2Event,
): ThreadId | undefined {
  switch (event.type) {
    case "harness_thread.updated":
      return event.sessionScoped === true
        ? (event.harnessThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.harnessTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "turn_item.updated":
      if (event.turnItem.type === "command_execution")
        return event.sessionScoped === true ? event.turnItem.threadId : undefined;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function harnessThreadRuntimeKey(
  harnessThread: Parameters<
    HarnessAdapter.HarnessAdapterV2SessionRuntime["resumeThread"]
  >[0]["harnessThread"],
): string {
  const nativeThreadRef = harnessThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(harnessThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function isLoadKeyFor(
  loadKey: string | undefined,
  harnessThread: Parameters<typeof harnessThreadRuntimeKey>[0],
): boolean {
  return (
    loadKey === undefined ||
    (JSON.parse(loadKey) as { harnessThread: string }).harnessThread ===
      harnessThreadRuntimeKey(harnessThread)
  );
}

function harnessThreadLoadKey(input: {
  readonly runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime;
  readonly harnessThread: Parameters<
    HarnessAdapter.HarnessAdapterV2SessionRuntime["resumeThread"]
  >[0]["harnessThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: HarnessAdapter.HarnessAdapterV2RuntimePolicy;
}): string {
  const modelSelection =
    input.modelSelection === undefined
      ? undefined
      : (input.runtime.normalizeThreadLoadModelSelection?.(input.modelSelection) ??
        input.modelSelection);
  return JSON.stringify({
    harnessThread: harnessThreadRuntimeKey(input.harnessThread),
    modelSelection: modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
  });
}

export const layerWithOptions = (
  options: HarnessSessionManagerV2LayerOptions = {},
): Layer.Layer<
  HarnessSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpHarnessSessions.McpHarnessSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | HarnessEventIngestor.HarnessEventIngestorV2
  | HarnessAdapterRegistry.HarnessAdapterRegistryV2
  | HarnessInstallationGate.HarnessInstallationGate
> =>
  Layer.effect(
    HarnessSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* HarnessAdapterRegistry.HarnessAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const mcpCatalogApplications = yield* Effect.serviceOption(McpCatalogApplicationService);
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
      const withEnvironmentReferences = Effect.fn(
        "HarnessSessionManagerV2.withEnvironmentReferences",
      )(function* (threadId: ThreadId, tools: McpHarnessSessionTools) {
        const names = environmentReferenceNames(tools.servers);
        if (names.length === 0) return tools;
        const environment = yield* HostProcess.Environment;
        // Read each time, so a token rotated in the shell profile reaches the next session.
        const unset = names.filter((name) => environment[name] === undefined);
        const shell: Partial<Record<string, string>> =
          unset.length === 0 || Option.isNone(spawner)
            ? {}
            : yield* readLoginShellVariables(unset).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
              );
        const expanded = expandEnvironmentReferences(
          tools.servers,
          (name) => environment[name] ?? shell[name],
        );
        if (expanded.missing.length > 0) {
          yield* Effect.logWarning("Left out MCP servers whose environment variables aren't set.", {
            threadId,
            missing: expanded.missing,
          });
        }
        return agentTools(expanded.servers, tools.disabledSkills);
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const promptSuggestionStore = yield* SubscriptionRef.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
      >(new Map());
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const harnessEventIngestor = yield* HarnessEventIngestor.HarnessEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const agentScope = yield* AgentScope;
      const installationGate = yield* HarnessInstallationGate.HarnessInstallationGate;
      // Labs flag, read live: Codex per turn (its shared session outlives a toggle), Claude per query.
      // Unreadable settings keep it off.
      const promptSuggestionsEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.promptSuggestionsEnabled),
            Effect.orElseSucceed(() => false),
          );
      // Read per turn, so the feedback instruction follows the setting without a restart.
      const agentFeedbackMode = Option.isNone(serverSettings)
        ? Effect.succeed("off" as const)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.agentFeedback.mode),
            Effect.orElseSucceed(() => "off" as const),
          );
      const agentAccessSettings = Effect.fn("HarnessSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId) {
          if (Option.isNone(serverSettings))
            return {
              browser: true,
              device: false,
              tools: EMPTY_MCP_HARNESS_SESSION_TOOLS,
            };
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            const thread = yield* projectionStore.getThread(threadId);
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                  // Project tool settings are keyed by id, so they apply without the project.
                  tools: yield* withEnvironmentReferences(
                    threadId,
                    resolveAgentTools(settings, thread.projectId, thread.toolOverrides),
                  ),
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              browser: effective.enableAgentBrowserAccess,
              device: settings.enableDeviceSupport && effective.enableAgentDeviceAccess,
              tools: yield* withEnvironmentReferences(
                threadId,
                resolveAgentTools(settings, thread.projectId, thread.toolOverrides),
              ),
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "Could not resolve agent access; withholding browser, device and user MCP servers.",
                  { threadId, cause },
                );
                // Servers can be withheld, but skills belong to the provider: every skill still
                // known to be off stays off.
                const lastKnown = (yield* mcpSessions.read(threadId))?.tools?.disabledSkills ?? [];
                const threadOff = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) =>
                    Object.entries(thread.toolOverrides?.skills ?? {}).flatMap(([name, on]) =>
                      on ? [] : [name],
                    ),
                  ),
                  Effect.orElseSucceed(() => []),
                );
                return {
                  browser: false,
                  device: false,
                  tools: agentTools([], [...lastKnown, ...threadOff]),
                };
              }),
            ),
          );
        },
      );
      const readLinkedEnvironments = Effect.gen(function* () {
        if (options.configureMcp === false || Option.isNone(serverSettings)) return undefined;
        return yield* serverSettings.value.getSettings.pipe(
          Effect.map((settings) => settings.linkedEnvironmentsEnabled),
          Effect.orElseSucceed(() => null),
        );
      });
      const layerScope = yield* Effect.scope;
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<HarnessSessionId>();
      const openGenerations = yield* Ref.make(0);
      /** Kept until the latest open records its release, so an older release still sees it was replaced. */
      const latestOpenGeneration = new Map<string, number>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
      }) => `${input.harnessSessionId}\u0000${input.threadId}`;
      const idleTimeoutFor = (runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime) =>
        Math.max(
          1,
          options.idleTimeoutMs ??
            (runtime.harnessSession.capabilities.turns.supportsNativeResume === true
              ? DEFAULT_IDLE_TIMEOUT_MS
              : NO_NATIVE_RESUME_IDLE_TIMEOUT_MS),
        );
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      interface PreparedMcpCredential {
        readonly mcpCredentialId: string | undefined;
        readonly issued: boolean;
      }
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
      };
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
      const prepareMcpSession = (
        threadId: ThreadId,
        harnessInstanceId: HarnessInstanceId,
        freshNativeRuntime = false,
      ): Effect.Effect<PreparedMcpCredential> =>
        options.configureMcp === false
          ? mcpSessions
              .clear(threadId)
              .pipe(Effect.as<PreparedMcpCredential>({ mcpCredentialId: undefined, issued: false }))
          : mcpPrepareLock.withLock(
              threadId,
              Effect.gen(function* () {
                // Live providers build MCP clients once; reuse credentials across workspace handoffs.
                const {
                  browser: browserToolsAvailable,
                  device: deviceToolsAvailable,
                  tools,
                } = yield* agentAccessSettings(threadId);
                const capabilities = new Set<
                  import("../mcp/McpInvocationContext.ts").McpCapability
                >(["orchestration", "worktree", "pull-requests", "issues"]);
                if (browserToolsAvailable) capabilities.add("preview");
                if (deviceToolsAvailable) capabilities.add("device");
                // A harness whose agent keeps its own checklist never sees X Code's: one list per thread.
                const nativeChecklist = yield* registry.get(harnessInstanceId).pipe(
                  Effect.flatMap((adapter) => adapter.getCapabilities()),
                  Effect.map((harnessCapabilities) => harnessCapabilities.planning.emitsTodoList),
                  Effect.orElseSucceed(() => true),
                );
                if (!nativeChecklist) capabilities.add("checklist");
                const backgroundWait = yield* registry.get(harnessInstanceId).pipe(
                  Effect.flatMap((adapter) => adapter.getCapabilities()),
                  Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
                  Effect.option,
                );
                if (Option.getOrElse(backgroundWait, () => false)) {
                  capabilities.add("background-wait");
                }
                const subagent = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
                  Effect.orElseSucceed(() => false),
                );
                const existing = yield* mcpSessions.read(threadId);
                if (existing !== undefined && !freshNativeRuntime) {
                  // Reserve before the async resolve so a release cannot
                  // revoke the credential between validation and reservation.
                  reserveMcpCredential(threadId, existing.harnessSessionId);
                  const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                  // Interrupted resolution must release the reservation before the caller learns of it.
                  const resolved = yield* mcpSessionRegistry
                    .resolve(rawToken)
                    .pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.harnessSessionId),
                        ),
                      ),
                    );
                  if (
                    resolved !== undefined &&
                    resolved.thread.threadId === threadId &&
                    resolved.thread.harnessInstanceId === harnessInstanceId &&
                    resolved.capabilities.has("preview") === browserToolsAvailable &&
                    resolved.capabilities.has("device") === deviceToolsAvailable &&
                    resolved.capabilities.has("checklist") === capabilities.has("checklist") &&
                    // A failed capability read cannot tell that the live credential is wrong.
                    (Option.isNone(backgroundWait) ||
                      resolved.capabilities.has("background-wait") === backgroundWait.value) &&
                    // A credential issued while the lineage read failed is replaced once it works.
                    (resolved.thread.subagent === true) === subagent
                  ) {
                    // The credential stays; the user's tools are re-read on
                    // every prepare so a reopened process picks up an edit.
                    yield* mcpSessions.set({ ...existing, tools });
                    return { mcpCredentialId: existing.harnessSessionId, issued: false };
                  }
                  dropMcpCredentialReservation(threadId, existing.harnessSessionId);
                }
                if (!freshNativeRuntime) yield* mcpSessionRegistry.revokeThread(threadId);
                const credential = yield* mcpSessionRegistry.issue({
                  threadId,
                  harnessInstanceId,
                  browserToolsAvailable,
                  capabilities,
                  subagent,
                });
                yield* mcpSessions.set({
                  ...credential.config,
                  tools,
                  hasPendingWake: projectionStore
                    .getThreadRecords(threadId, ["runs", "subagents"])
                    .pipe(
                      Effect.map(delegatedTaskWillWake),
                      Effect.orElseSucceed(() => false),
                    ),
                });
                reserveMcpCredential(threadId, credential.config.harnessSessionId);
                return { mcpCredentialId: credential.config.harnessSessionId, issued: true };
              }),
            );
      const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
        mcpCredentialId === undefined
          ? mcpPrepareLock.withLock(
              threadId,
              mcpSessionRegistry
                .revokeThread(threadId)
                .pipe(Effect.tap(() => mcpSessions.clear(threadId))),
            )
          : mcpSessionRegistry
              .revokeHarnessSession(mcpCredentialId)
              .pipe(
                Effect.tap(() =>
                  mcpSessions.replaceIfCurrent({ threadId, harnessSessionId: mcpCredentialId }),
                ),
              );

      const subscriberReleaseCleanup = new WeakMap<
        Queue.Queue<HarnessSessionEventSignal, Cause.Done>,
        Effect.Effect<void>
      >();

      const publishToSubscribers = (
        subscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<HarnessSessionEventSignal, Cause.Done>>
        >,
        signal: HarnessSessionEventSignal,
      ) =>
        Ref.get(subscribers).pipe(
          Effect.flatMap((current) =>
            Effect.forEach(current.values(), (queue) => Queue.offer(queue, signal), {
              discard: true,
            }),
          ),
        );

      const failSubscribers = Effect.fn("HarnessSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<HarnessAdapter.HarnessAdapterV2Error>,
        detachedThreadId?: ThreadId,
      ) {
        const error = new HarnessAdapter.HarnessAdapterEventStreamError({
          driver: entry.runtime.driver,
          harnessSessionId: entry.runtime.harnessSessionId,
          raisedByXcode: true,
          ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(
          subscribers.values(),
          (queue) => {
            subscriberReleaseCleanup.set(queue, afterDrain);
            return Queue.offer(queue, {
              type: "failure",
              cause: cause ?? Cause.fail(error),
            });
          },
          { discard: true },
        );
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery.
      const interruptSubscribers = Effect.fn("HarnessSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          yield* Effect.forEach(
            subscribers.values(),
            (queue) => Queue.clear(queue).pipe(Effect.andThen(Queue.interrupt(queue))),
            { discard: true },
          );
        },
      );

      // Server shutdown intentionally clears them; a harness-announced Stop
      // must let consumers drain them before the stream completes.
      const endSubscribers = Effect.fn("HarnessSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(
          subscribers.values(),
          (queue) => {
            subscriberReleaseCleanup.set(queue, afterDrain);
            return Queue.end(queue);
          },
          { discard: true },
        );
      });

      const cancelIdleFiber = (fiber: Fiber.Fiber<void, never> | null) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeHarnessSessionEvents = Effect.fn(
        "HarnessSessionManager.writeHarnessSessionEvents",
      )(function* (input: {
        readonly runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "harness-session.attached" | "harness-session.updated";
        readonly payload: OrchestrationV2HarnessSession;
        readonly advanceRuntime?: true;
        readonly onlyIf?: Effect.Effect<boolean>;
      }) {
        const now = yield* DateTime.now;
        const events = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({
                threadId,
                harnessSessionId: input.runtime.harnessSessionId,
              }),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              harnessInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload: input.payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (events.length > 0) {
          yield* eventSink.write({
            events,
            ...(input.advanceRuntime === true
              ? { advanceHarnessSessionRuntime: input.runtime.harnessSessionId }
              : {}),
            ...(input.advanceRuntime === true ||
            input.runtime.harnessSession.instructionRuntimeId === undefined
              ? {}
              : {
                  expectedHarnessSessionRuntime: {
                    harnessSessionId: input.runtime.harnessSessionId,
                    runtimeId: input.runtime.harnessSession.instructionRuntimeId,
                  },
                }),
            ...(input.onlyIf === undefined ? {} : { onlyIf: input.onlyIf }),
          });
        }
      });

      const writeIdleDetachEvent = Effect.fn("HarnessSessionManager.writeIdleDetachEvent")(
        function* (input: {
          readonly runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime;
          readonly threadId: ThreadId;
        }) {
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({
                  threadId: input.threadId,
                  harnessSessionId: input.runtime.harnessSessionId,
                }),
                type: "harness-session.detached",
                threadId: input.threadId,
                driver: input.runtime.driver,
                harnessInstanceId: input.runtime.instanceId,
                occurredAt: now,
                payload: {
                  harnessSessionId: input.runtime.harnessSessionId,
                  detachedAt: now,
                  reason: "Idle thread unloaded from the shared provider session.",
                },
              },
            ],
          });
        },
      );

      const writeReleasedSessionEvents = Effect.fn(
        "HarnessSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: HarnessSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const {
          startupPhase: _startupPhase,
          startupPhaseThreadId: _startupPhaseThreadId,
          ...harnessSession
        } = input.entry.runtime.harnessSession;
        const payload: OrchestrationV2HarnessSession = {
          ...harnessSession,
          status: releaseStatusFor(input.reason),
          ...(harnessSession.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        // The scope close runs outside the open lock, so the id may have reopened meanwhile. The
        // projection keeps one status per session id: only the latest open records its release,
        // checked in the write transaction so a replacement's status cannot commit in between.
        const key = sessionKey(input.entry.runtime.harnessSessionId);
        const isLatestOpen = Effect.sync(
          () => latestOpenGeneration.get(key) === input.entry.openGeneration,
        );
        yield* writeHarnessSessionEvents({
          runtime: input.entry.runtime,
          threadIds: input.entry.attachedThreadIds,
          type: "harness-session.updated",
          payload,
          onlyIf: isLatestOpen,
        });
        // Compare and clear in one step: a replacement may publish its generation if this fiber yields.
        yield* Effect.sync(() => {
          if (latestOpenGeneration.get(key) === input.entry.openGeneration) {
            latestOpenGeneration.delete(key);
          }
        });
      });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "HarnessSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: HarnessSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) {
        const harnessSessionId = input.entry.runtime.harnessSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of releasedThreadIds(input)) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.harnessSessionId === harnessSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          if (releasedRequests.length === 0) continue;
          const records = yield* projectionStore.getThreadRecords(
            threadId,
            ["nodes", "turnItems"],
            {
              nodeIds: releasedRequests.map((request) => request.nodeId),
              turnItemRequestIds: releasedRequests.map((request) => request.id),
              turnItemTypes: ["approval_request", "user_input_request"],
            },
          );
          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event({
                threadId,
                harnessSessionId,
              }),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = records.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  harnessSessionId,
                }),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = records.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  harnessSessionId,
                }),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      // Read the session's provider threads as soon as it leaves the live map, before a
      // replacement reports its own tasks. Keep OpenCode's background work: its background
      // subagents share a server and can outlive the session.
      const readReleasedHarnessThreads = Effect.fn(
        "HarnessSessionManager.readReleasedHarnessThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: HarnessSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const harnessSessionId = input.entry.runtime.harnessSessionId;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            const projection = yield* projectionStore.getThreadRecords(threadId, [
              "harnessThreads",
            ]);
            const sessionThreads = projection.harnessThreads.filter(
              (harnessThread) => harnessThread.harnessSessionId === harnessSessionId,
            );
            // Read before subscribers fail: a run's consumer may end this work first.
            const openItems =
              input.reason === "runtime_error" && sessionThreads.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: lostWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            for (const harnessThread of sessionThreads) {
              const noteLostWork =
                input.reason === "runtime_error" && harnessThread.ownerNodeId === null;
              released.push({
                threadId,
                harnessSessionId,
                harnessThreadId: harnessThread.id,
                driver: harnessThread.driver,
                taskIds: new Set(
                  (harnessThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                ),
                lostTasks: noteLostWork ? (harnessThread.pendingBackgroundTasks ?? []) : [],
                lostItems: noteLostWork
                  ? openItems.filter(
                      (item) =>
                        item.harnessThreadId === harnessThread.id &&
                        (item.type !== "subagent" || item.origin === "harness_native"),
                    )
                  : [],
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.harness-session-release-roster-read-failed", {
                harnessSessionId: input.entry.runtime.harnessSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedHarnessThread = Effect.Success<
        ReturnType<typeof readReleasedHarnessThreads>
      >[number];

      // Dead processes cannot report task endings; stale rosters keep threads Waiting.
      const writeReleasedRosterEvents = Effect.fn(
        "HarnessSessionManager.writeReleasedRosterEvents",
      )(function* ({
        threadId,
        harnessSessionId,
        harnessThreadId,
        taskIds,
      }: ReleasedHarnessThread) {
        if (taskIds.size === 0) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          const projection = yield* projectionStore.getThreadRecords(threadId, ["harnessThreads"]);
          const harnessThread = projection.harnessThreads.find(
            (candidate) => candidate.id === harnessThreadId,
          );
          const tasks = harnessThread?.pendingBackgroundTasks ?? [];
          const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
          if (harnessThread === undefined || remaining.length === tasks.length) return;
          const now = yield* DateTime.now;
          const { committed } = yield* eventSink.writeIfHarnessThreadUnchanged({
            expected: harnessThread,
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, harnessSessionId }),
                type: "harness-thread.updated",
                threadId,
                driver: harnessThread.driver,
                harnessInstanceId: harnessThread.harnessInstanceId,
                occurredAt: now,
                payload: {
                  ...harnessThread,
                  pendingBackgroundTasks: remaining,
                  updatedAt: now,
                },
              },
            ],
          });
          if (committed) return;
        }
        yield* Effect.logWarning("orchestration-v2.harness-session-release-roster-conflict", {
          harnessSessionId,
          harnessThreadId,
        });
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "HarnessSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedHarnessThread, releasedAt: DateTime.Utc) {
        const { threadId, harnessSessionId, harnessThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedToolCallTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.harnessThreadId === harnessThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, harnessSessionId }),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, harnessSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.harness-session-release-tool-call-conflict", {
          harnessSessionId,
          harnessThreadId,
          openToolCalls: pending.length,
        });
      });

      // Background native subagents die with the process too, often after their run completed,
      // so run finalization does not end them. One started or resumed after the release belongs
      // to a replacement session.
      const writeReleasedSubagentEvents = Effect.fn(
        "HarnessSessionManager.writeReleasedSubagentEvents",
      )(function* (released: ReleasedHarnessThread, releasedAt: DateTime.Utc) {
        const { threadId, harnessSessionId, harnessThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              omitSettledSubagents: true,
              turnItemTypes: ["subagent"],
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = subagents.filter((subagent) => {
            if (
              subagent.origin !== "harness_native" ||
              subagent.driver !== driver ||
              !isOrchestrationV2WorkActive(subagent.status) ||
              DateTime.isGreaterThan(subagent.startedAt ?? subagent.updatedAt, releasedAt)
            ) {
              return false;
            }
            // Record and item are written together; a record without a live item lost its end.
            const item = turnItems.find(
              (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
            );
            return item === undefined || item.harnessThreadId === harnessThreadId;
          });
          return { subagents: cutOff, turnItems };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.subagents.map((subagent) => subagent.id),
          });
          const projection = { ...pending, nodes };
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId, harnessSessionId });
            const events = yield* endOrphanedNativeSubagent({
              projection,
              subagentId: subagent.id,
              status: "interrupted",
              now,
              emitted: [],
              allocateEventId,
            });
            if (subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "harnessTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    harnessInstanceId: subagent.harnessInstanceId,
                    projection: child,
                    status: "interrupted",
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            // A late update from the dead session's queued events or a resume rejects only this write.
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.subagents.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.harness-session-release-subagent-conflict", {
          harnessSessionId,
          harnessThreadId,
          openSubagents: pending.subagents.length,
        });
      });

      // Like restart recovery: an unexpected exit records the work it cancelled on the run that
      // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
      const writeReleasedWorkNote = Effect.fn("HarnessSessionManager.writeReleasedWorkNote")(
        function* (
          released: Pick<
            ReleasedHarnessThread,
            "threadId" | "harnessSessionId" | "harnessThreadId" | "lostTasks" | "lostItems"
          >,
        ) {
          const { threadId, harnessSessionId, lostTasks, lostItems } = released;
          if (lostTasks.length === 0 && lostItems.length === 0) return;
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["runs", "turnItems"],
            { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
          );
          // Either this release or the run's consumer ended it; a late completion means it finished.
          const lostItemIds = new Set(lostItems.map((item) => item.id));
          const lost = [
            ...lostTasks.map((task) => ({
              harnessThreadId: released.harnessThreadId,
              work: cancelledRosterTaskWork(task),
            })),
            ...turnItems.flatMap((item) => {
              const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
              const harnessThreadId = awaitingHarnessThreadId(item, runs);
              return work === undefined || harnessThreadId == null
                ? []
                : [{ harnessThreadId, work }];
            }),
          ];
          const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
          for (const { harnessThreadId, work } of lost) {
            const run = latestStartedRun(runs, harnessThreadId);
            if (run === undefined) continue;
            const entry = workByRun.get(run.id) ?? { run, work: [] };
            entry.work.push(work);
            workByRun.set(run.id, entry);
          }
          if (workByRun.size === 0) return;
          const now = yield* DateTime.now;
          const events: Array<OrchestrationV2DomainEvent> = [];
          const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
          for (const { run, work } of workByRun.values()) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, harnessSessionId }),
              type: "run.background-work-cancelled",
              threadId,
              runId: run.id,
              harnessInstanceId: run.harnessInstanceId,
              occurredAt: now,
              payload: {
                runId: run.id,
                restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
                  run.restartCancelledBackgroundWork ?? [],
                  work,
                ),
              },
            });
            effects.push({
              id: `effect:restart-continuation:${run.id}`,
              commandId: CommandId.make(`command:harness-exit-continuation:${run.id}`),
              threadId,
              request: {
                type: "harness-runtime.continue",
                sourceRunId: run.id,
                cause: "harness_exit",
              },
            });
          }
          yield* eventSink.writeWithEffects({ events, effects });
        },
      );

      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedHarnessThread>,
        releasedAt: DateTime.Utc,
      ) =>
        Effect.forEach(
          released,
          (harnessThread) =>
            writeReleasedRosterEvents(harnessThread).pipe(
              Effect.andThen(writeReleasedToolCallEvents(harnessThread, releasedAt)),
              Effect.andThen(writeReleasedSubagentEvents(harnessThread, releasedAt)),
              Effect.andThen(writeReleasedWorkNote(harnessThread)),
            ),
          { discard: true },
        );

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: HarnessSessionReleaseReason;
        readonly detail?: string;
        readonly releasedHarnessThreads: ReadonlyArray<ReleasedHarnessThread>;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) =>
        Effect.all(
          [
            Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(input.releasedHarnessThreads, input.releasedAt),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = (input: Parameters<typeof writeReleaseRecords>[0]) => {
        const harnessSessionId = input.entry.runtime.harnessSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(harnessSessionId, writeReleaseRecords(input)),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.harness-session-release-records-failed", {
            harnessSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (harnessSessionId: HarnessSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.harness-session-release-failed", {
                harnessSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("HarnessSessionManager.removeLiveEntry")(function* (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly onlyIfIdleGeneration?: number;
        readonly keepIfBusyOtherThan?: OwnBusyTurns;
        readonly keepIf?: Effect.Effect<boolean>;
      }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
        const key = sessionKey(input.harnessSessionId);
        const candidate = (yield* Ref.get(sessions)).get(key);
        if (candidate === undefined) {
          return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
        }
        const remove = (keepRequested: boolean) =>
          Effect.zip(
            Ref.modify(sessions, (current) => {
              const existing = current.get(key);
              if (existing !== candidate) {
                return [existing === undefined ? "gone" : "changed", current] as const;
              }
              if (
                input.onlyIfIdleGeneration !== undefined &&
                (existing.busyTurns.size > 0 ||
                  existing.idleGeneration !== input.onlyIfIdleGeneration)
              ) {
                return ["kept", current] as const;
              }
              const own = input.keepIfBusyOtherThan;
              if (
                keepRequested ||
                (own !== undefined &&
                  [...existing.busyTurns].some((turnKey) => !isOwnBusyTurn(turnKey, own)))
              ) {
                if (own === undefined) return ["kept", current] as const;
                // The caller settled its own turns; one whose end never arrives must not keep
                // the session from going idle once the turn it was kept for ends.
                const kept = new Map(current);
                kept.set(key, {
                  ...existing,
                  busyTurns: new Set(
                    [...existing.busyTurns].filter((turnKey) => !isOwnBusyTurn(turnKey, own)),
                  ),
                });
                return ["kept", kept] as const;
              }
              const updated = new Map(current);
              updated.delete(key);
              return ["removed", updated] as const;
            }),
            DateTime.now,
          );
        const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
          Effect.flatMap(remove),
          candidate.requestEventPermit.withPermits(1),
        );
        if (outcome === "changed") return yield* removeLiveEntry(input);
        return [
          outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
          releasedAt,
        ] as const;
      });

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const closeScopeWithin = Effect.fn("HarnessSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly harnessSessionId?: HarnessSessionId; readonly reason: string },
      ) {
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.exit,
          Effect.forkDetach({ startImmediately: true }),
        );
        const closeExit = yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
        );
        if (Option.isNone(closeExit)) {
          yield* Effect.logWarning("orchestration-v2.harness-session-scope-close-timeout", {
            ...annotations,
            timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
          });
          yield* Fiber.join(closeFiber).pipe(
            Effect.flatMap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.harness-session-scope-close-failed", {
                    ...annotations,
                    cause: exit.cause,
                  })
                : Effect.logInfo(
                    "orchestration-v2.harness-session-scope-close-completed-late",
                    annotations,
                  ),
            ),
            Effect.forkDetach,
          );
        }
        return closeExit;
      });

      const releaseEntry = (
        input: {
          readonly harnessSessionId: HarnessSessionId;
          readonly reason: HarnessSessionReleaseReason;
          readonly detail?: string;
          readonly detachedThreadId?: ThreadId;
          readonly cancelIdleFiber?: boolean;
          readonly onlyIfIdleGeneration?: number;
          readonly keepIfBusyOtherThan?: OwnBusyTurns;
          readonly keepIf?: Effect.Effect<boolean>;
          readonly gracefulSubscribers?: boolean;
          readonly eventStreamCause?: Cause.Cause<HarnessAdapter.HarnessAdapterV2Error>;
        },
        terminate?: Effect.Effect<void, HarnessAdapter.HarnessAdapterV2Error>,
      ) =>
        Effect.acquireUseRelease(
          terminate === undefined
            ? removeLiveEntry(input)
            : sessionOpen.withLock(
                input.harnessSessionId,
                terminate.pipe(Effect.interruptible, Effect.andThen(removeLiveEntry(input))),
              ),
          ([entry, releasedAt]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                Effect.gen(function* () {
                  const detachedThread =
                    input.detachedThreadId === undefined
                      ? {}
                      : { detachedThreadId: input.detachedThreadId };
                  const releasedHarnessThreads = yield* readReleasedHarnessThreads({
                    entry,
                    reason: input.reason,
                    ...detachedThread,
                  });
                  if (input.cancelIdleFiber !== false) {
                    yield* cancelIdleFiber(entry.idleFiber);
                  }
                  // Queued events can persist tool calls after the release-time scan.
                  const afterDrain = Effect.forEach(
                    releasedHarnessThreads,
                    (thread) =>
                      writeReleasedToolCallEvents(thread, releasedAt).pipe(
                        Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                      ),
                    { discard: true },
                  ).pipe(logReleaseFailure(input.harnessSessionId));
                  if (input.gracefulSubscribers === true) {
                    yield* endSubscribers(entry, afterDrain);
                  } else if (input.reason === "server_shutdown") {
                    yield* interruptSubscribers(entry);
                  } else {
                    yield* failSubscribers(
                      entry,
                      input.detail ?? `Provider session released: ${input.reason}.`,
                      afterDrain,
                      input.eventStreamCause,
                      input.detachedThreadId,
                    );
                  }
                  const closeExit = yield* closeScopeWithin(entry.scope, {
                    harnessSessionId: input.harnessSessionId,
                    reason: input.reason,
                  });
                  const records = {
                    entry,
                    reason: input.reason,
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    releasedHarnessThreads,
                    releasedAt,
                    ...detachedThread,
                  };
                  const recorded = yield* Effect.exit(writeReleaseRecords(records));
                  if (Exit.isFailure(recorded)) {
                    yield* retryReleaseRecords(records);
                    return yield* recorded;
                  }
                  if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                    return yield* Effect.failCause(closeExit.value.cause);
                  }
                }).pipe(
                  withMetrics({
                    counter: harnessSessionsTotal,
                    attributes: {
                      harness: entry.runtime.driver,
                      operation: "release",
                      reason: input.reason,
                    },
                  }),
                ),
            }),
          ([entry]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                // Revoke recorded credentials after process death, except those held by live replacements.
                Ref.get(sessions).pipe(
                  Effect.flatMap((current) =>
                    Effect.forEach(
                      entry.mcpCredentialIdByThread,
                      ([threadId, mcpCredentialId]) => {
                        // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
                        const heldElsewhere =
                          isMcpCredentialReserved(threadId, mcpCredentialId) ||
                          Array.from(current.values()).some(
                            (other) =>
                              other !== entry &&
                              (other.attachedThreadIds.has(threadId) ||
                                other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
                          );
                        return heldElsewhere
                          ? Effect.void
                          : clearMcpSession(threadId, mcpCredentialId);
                      },
                      { discard: true },
                    ),
                  ),
                ),
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new HarnessSessionReleaseError({
                harnessSessionId: input.harnessSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
        );

      const releaseIfStillIdle = Effect.fn("HarnessSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly harnessSessionId: HarnessSessionId;
          readonly generation: number;
        }): Effect.fn.Return<void> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.harnessSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.idleGeneration !== input.generation
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingWork =
            (probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                )) ||
            // Closing now would skip the archive of a child whose parent has not taken its result.
            Option.isSome(
              yield* Effect.findFirst(entry.idleThreadUnloads.values(), ({ threadId }) =>
                delegatedChildArchive(threadId).pipe(
                  Effect.map((child) => child === "awaiting_delivery"),
                ),
              ),
            );
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            if (now - pinnedSinceMs < maxIdlePinMs) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleGeneration !== input.generation ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                harnessSessionId: input.harnessSessionId,
                pinnedForMs: now - pinnedSinceMs,
              });
              // Recheck on this fiber; scheduleIdleReleaseInternal would interrupt it and self-deadlock.
              yield* Effect.sleep(Duration.millis(idleTimeoutFor(probedRuntime)));
              return yield* releaseIfStillIdle(input);
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              harnessSessionId: input.harnessSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          // Closing skips the threads' own idle unloads, so archive delivered children first.
          yield* Effect.forEach(
            entry.idleThreadUnloads,
            ([harnessThreadId, pending]) =>
              unloadIdleThread({
                harnessSessionId: input.harnessSessionId,
                threadId: pending.threadId,
                harnessThreadId,
                generation: pending.generation,
                archiveOnly: true,
              }),
            { discard: true },
          );
          // Adapter probes yield; guard busyTurns and idleGeneration atomically when removing the entry.
          yield* releaseEntry({
            harnessSessionId: input.harnessSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleGeneration: input.generation,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                harnessSessionId: input.harnessSessionId,
                cause,
              }),
            ),
          );
        },
      );

      const withActivityError = <A, E, R>(
        harnessSessionId: HarnessSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, HarnessSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new HarnessSessionActivityError({
                harnessSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress (a long Claude workflow) is never cut off; only work
      // that went silent for maxIdlePinMs is released. Progress events can be
      // frequent, so keep this untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        harnessSessionId: HarnessSessionId,
        options?: { readonly harnessActivity?: boolean },
      ) {
        const key = sessionKey(harnessSessionId);
        const current = yield* Ref.get(sessions);
        const entry = current.get(key);
        if (entry === undefined || entry.busyTurns.size > 0) {
          return;
        }

        yield* cancelIdleFiber(entry.idleFiber);
        const generation = entry.idleGeneration + 1;
        const idleFiber = yield* Effect.sleep(Duration.millis(idleTimeoutFor(entry.runtime))).pipe(
          Effect.andThen(releaseIfStillIdle({ harnessSessionId, generation })),
          Effect.forkIn(layerScope),
        );
        yield* Ref.update(sessions, (latest) => {
          const latestEntry = latest.get(key);
          if (latestEntry === undefined || latestEntry.busyTurns.size > 0) {
            return latest;
          }
          const updated = new Map(latest);
          updated.set(key, {
            ...latestEntry,
            idleGeneration: generation,
            idleFiber,
            ...(options?.harnessActivity === true ? { pinnedSinceMs: null } : {}),
          });
          return updated;
        });
      });

      const scheduleIdleRelease = (harnessSessionId: HarnessSessionId) =>
        withActivityError(harnessSessionId, scheduleIdleReleaseInternal(harnessSessionId));

      const touchActivity = (
        harnessSessionId: HarnessSessionId,
        options?: { readonly harnessActivity?: boolean },
      ) =>
        withActivityError(harnessSessionId, scheduleIdleReleaseInternal(harnessSessionId, options));

      const attachThread = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
      }) =>
        withActivityError(
          input.harnessSessionId,
          Ref.modify(sessions, (current) => {
            const entry = current.get(sessionKey(input.harnessSessionId));
            if (entry === undefined || entry.attachedThreadIds.has(input.threadId)) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.set(sessionKey(input.harnessSessionId), {
              ...entry,
              attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
            });
            return [entry.runtime, updated] as const;
          }),
        );

      const removeThreadAttachment = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
        readonly runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.harnessSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedHarnessThreadKeyByThread = new Map(entry.loadedHarnessThreadKeyByThread);
          loadedHarnessThreadKeyByThread.delete(input.threadId);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          linkedEnvironmentsByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            loadedHarnessThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        });

      const isHarnessThreadLoaded = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
        readonly harnessThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.harnessSessionId))
                ?.loadedHarnessThreadKeyByThread.get(input.threadId) === input.harnessThreadKey,
          ),
        );

      const forgetHarnessThreadLoaded = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
        readonly runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.harnessSessionId);
          const entry = current.get(key);
          if (
            entry?.runtime !== input.runtime ||
            !entry.loadedHarnessThreadKeyByThread.has(input.threadId)
          ) {
            return current;
          }
          const loadedHarnessThreadKeyByThread = new Map(entry.loadedHarnessThreadKeyByThread);
          loadedHarnessThreadKeyByThread.delete(input.threadId);
          return new Map(current).set(key, { ...entry, loadedHarnessThreadKeyByThread });
        });

      /** Pass the setting read before a native load; cache hits keep the earlier record. */
      const markHarnessThreadLoaded = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
        readonly harnessThreadKey: string;
        readonly linkedEnvironments: boolean | null | undefined;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.harnessSessionId);
          const entry = current.get(key);
          if (entry === undefined) {
            return current;
          }
          const loadedHarnessThreadKeyByThread = new Map(entry.loadedHarnessThreadKeyByThread);
          loadedHarnessThreadKeyByThread.set(input.threadId, input.harnessThreadKey);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          if (
            input.linkedEnvironments !== undefined &&
            !linkedEnvironmentsByThread.has(input.threadId)
          ) {
            linkedEnvironmentsByThread.set(input.threadId, input.linkedEnvironments);
          }
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            loadedHarnessThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        });

      const loadNatively = <A, E>(load: Effect.Effect<A, E>) =>
        readLinkedEnvironments.pipe(
          Effect.flatMap((linkedEnvironments) =>
            load.pipe(Effect.map((loaded) => ({ loaded, linkedEnvironments }))),
          ),
        );

      const ensureThreadAttached = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
        readonly harnessInstanceId: HarnessInstanceId;
      }) =>
        Effect.suspend(() => {
          let attachedTo: HarnessAdapter.HarnessAdapterV2SessionRuntime | undefined;
          let preparedForCleanup: PreparedMcpCredential | undefined;
          let reservationDropped = false;
          const dropReservation = () => {
            if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
              reservationDropped = true;
              dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
            }
          };
          // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
          const attach = Effect.gen(function* () {
            const attached = yield* attachThread(input).pipe(
              // Record without interruption so cleanup undoes only this call's attachment.
              Effect.tap((runtime) => Effect.sync(() => (attachedTo = runtime))),
              Effect.uninterruptible,
            );
            if (attached !== undefined) {
              const prepared = yield* prepareMcpSession(input.threadId, input.harnessInstanceId);
              preparedForCleanup = prepared;
              if (
                prepared.mcpCredentialId !== undefined &&
                attached.harnessSession.instructionRuntimeId !== undefined
              ) {
                yield* mcpSessionRegistry.bindNativeRuntime({
                  harnessSessionId: prepared.mcpCredentialId,
                  threadId: input.threadId,
                  harnessInstanceId: input.harnessInstanceId,
                  runtimeId: attached.harnessSession.instructionRuntimeId,
                });
              }
              if (prepared.mcpCredentialId !== undefined) {
                const mcpCredentialId = prepared.mcpCredentialId;
                yield* Ref.update(sessions, (current) => {
                  const key = sessionKey(input.harnessSessionId);
                  const entry = current.get(key);
                  if (entry?.runtime !== attached) return current;
                  const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                  mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
                  const updated = new Map(current);
                  updated.set(key, { ...entry, mcpCredentialIdByThread });
                  return updated;
                });
              }
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.harnessSessionId));
              if (entry?.runtime !== attached)
                return yield* new HarnessSessionActivityError({
                  harnessSessionId: input.harnessSessionId,
                  cause: "Provider runtime changed during attachment.",
                });
              if (entry !== undefined) {
                yield* withActivityError(
                  input.harnessSessionId,
                  writeHarnessSessionEvents({
                    runtime: entry.runtime,
                    threadIds: [input.threadId],
                    type: "harness-session.attached",
                    payload: entry.runtime.harnessSession,
                  }),
                );
                if (
                  (yield* Ref.get(sessions)).get(sessionKey(input.harnessSessionId))?.runtime !==
                  attached
                )
                  return yield* new HarnessSessionActivityError({
                    harnessSessionId: input.harnessSessionId,
                    cause: "Provider runtime changed during attachment.",
                  });
              }
            }
          }).pipe(
            Effect.onError(() =>
              attachedTo === undefined
                ? Effect.void
                : removeThreadAttachment({ ...input, runtime: attachedTo }).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        dropReservation();
                        // Other live processes hold reused MCP credentials; revocation would break their clients.
                        if (preparedForCleanup?.issued !== true) return Effect.void;
                        const mcpCredentialId = preparedForCleanup.mcpCredentialId;
                        const attachedRuntime = attachedTo;
                        return Ref.get(sessions).pipe(
                          Effect.flatMap((current) =>
                            (mcpCredentialId !== undefined &&
                              isMcpCredentialReserved(input.threadId, mcpCredentialId)) ||
                            Array.from(current.values()).some(
                              (other) =>
                                other.runtime !== attachedRuntime &&
                                (other.attachedThreadIds.has(input.threadId) ||
                                  (mcpCredentialId !== undefined &&
                                    other.mcpCredentialIdByThread.get(input.threadId) ===
                                      mcpCredentialId)),
                            )
                              ? Effect.void
                              : clearMcpSession(input.threadId, mcpCredentialId),
                          ),
                        );
                      }),
                    ),
                  ),
            ),
          );
          return threadAttachment
            .withLock(threadAttachmentKey(input), attach)
            .pipe(Effect.ensuring(Effect.sync(dropReservation)));
        });

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        harnessSessionId: HarnessSessionId,
        turnKey: string,
        runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime,
      ) =>
        withActivityError(
          harnessSessionId,
          Effect.gen(function* () {
            const key = sessionKey(harnessSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Set(entry.busyTurns).add(turnKey),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            return true;
          }),
        );

      const markIdle = (
        harnessSessionId: HarnessSessionId,
        harnessThreadId: HarnessThreadId,
        runOrdinal: number,
      ) =>
        withActivityError(
          harnessSessionId,
          Effect.gen(function* () {
            const key = sessionKey(harnessSessionId);
            yield* Ref.update(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined) {
                return current;
              }
              const busyTurns = new Set(entry.busyTurns);
              busyTurns.delete(busyTurnKey(harnessThreadId, runOrdinal));
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns,
              });
              return updated;
            });
            yield* scheduleIdleReleaseInternal(harnessSessionId);
            yield* scheduleThreadUnload(harnessSessionId, harnessThreadId);
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, harnessThreadId: HarnessThreadId) => {
        const prefix = busyTurnPrefix(harnessThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        harnessSessionId: HarnessSessionId,
        harnessThreadId: HarnessThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(harnessSessionId);
          const entry = current.get(key);
          if (entry === undefined) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(harnessThreadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(harnessThreadId);
          else idleThreadUnloads.set(harnessThreadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("HarnessSessionManager.holdThreadLoaded")(
        function* (input: {
          readonly harnessSessionId: HarnessSessionId;
          readonly threadId: ThreadId;
          readonly harnessThread: OrchestrationV2HarnessThread;
        }) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.harnessSessionId));
          if (
            entry === undefined ||
            !entry.supportsMultipleHarnessThreads ||
            entry.exposedRuntime.unloadThread === undefined ||
            input.harnessThread.nativeThreadRef === null
          ) {
            return;
          }
          const previous = yield* updateIdleThreadUnload(
            input.harnessSessionId,
            input.harnessThread.id,
            (current) => ({
              threadId: input.threadId,
              harnessThread: input.harnessThread,
              generation: (current?.generation ?? 0) + 1,
              fiber: null,
            }),
          );
          yield* cancelIdleFiber(previous?.fiber ?? null);
        },
      );

      const scheduleThreadUnload = Effect.fn("HarnessSessionManager.scheduleThreadUnload")(
        function* (harnessSessionId: HarnessSessionId, harnessThreadId: HarnessThreadId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(harnessSessionId));
          if (entry === undefined || hasBusyTurn(entry, harnessThreadId)) return;
          const pending = entry.idleThreadUnloads.get(harnessThreadId);
          if (pending === undefined) return;
          const generation = pending.generation + 1;
          const fiber = yield* Effect.sleep(Duration.millis(idleTimeoutFor(entry.runtime))).pipe(
            Effect.andThen(
              unloadIdleThread({
                harnessSessionId,
                threadId: pending.threadId,
                harnessThreadId,
                generation,
              }),
            ),
            Effect.forkIn(layerScope),
          );
          const previous = yield* updateIdleThreadUnload(
            harnessSessionId,
            harnessThreadId,
            (current) =>
              current?.generation === pending.generation
                ? { ...current, generation, fiber }
                : current,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      // Provider clients list a delegated child as an ordinary conversation, so a
      // finished one is archived once its parent has the result.
      const delegatedChildArchive = Effect.fn("HarnessSessionManager.delegatedChildArchive")(
        function* (threadId: ThreadId) {
          const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestRun: true,
          });
          // Follow-up tasks name their run; the initial task is the node the child forked from.
          const taskId =
            runs.at(-1)?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          const parentThreadId = thread.lineage.parentThreadId;
          if (parentThreadId === null || taskId === undefined) return undefined;
          const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [taskId],
          })).subagents[0];
          if (
            task?.origin !== "app_owned" ||
            task.childThreadId !== threadId ||
            task.status !== "completed"
          ) {
            return undefined;
          }
          const delivery = task.completionDelivery?.state;
          if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
          return delivery === "delivered" || delivery === "acknowledged" ? "ready" : undefined;
        },
        (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
      );

      const unloadIdleThread = Effect.fn("HarnessSessionManager.unloadIdleThread")(
        function* (input: {
          readonly harnessSessionId: HarnessSessionId;
          readonly threadId: ThreadId;
          readonly harnessThreadId: HarnessThreadId;
          readonly generation: number;
          /** Session release unloads only the threads it would archive, and never waits. */
          readonly archiveOnly?: boolean;
        }): Effect.fn.Return<void> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.harnessSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.harnessThreadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.harnessThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.harnessThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (hasPendingWork) return { retryAfterMs: idleTimeoutFor(entry.runtime) };
              const child = yield* delegatedChildArchive(input.threadId);
              // Unloading now would miss the archive once the parent takes the result.
              if (child === "awaiting_delivery") {
                return { retryAfterMs: idleTimeoutFor(entry.runtime) };
              }
              const archive = child === "ready";
              if (input.archiveOnly === true && !archive) return "skipped" as const;
              // null when skipped, otherwise whether this native thread is the app thread's loaded one.
              const unloadsLoadedThread = yield* Ref.modify(
                sessions,
                (current): readonly [boolean | null, Map<string, LiveSessionEntry>] => {
                  const latest = current.get(key);
                  if (
                    latest?.runtime !== entry.runtime ||
                    latest.idleThreadUnloads.get(input.harnessThreadId)?.generation !==
                      input.generation
                  ) {
                    return [null, current];
                  }
                  const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                  idleThreadUnloads.delete(input.harnessThreadId);
                  // A native thread a fresh session replaced is not what the app thread has loaded.
                  const isCurrent = isLoadKeyFor(
                    latest.loadedHarnessThreadKeyByThread.get(input.threadId),
                    pending.harnessThread,
                  );
                  const loadedHarnessThreadKeyByThread = new Map(
                    latest.loadedHarnessThreadKeyByThread,
                  );
                  if (isCurrent) loadedHarnessThreadKeyByThread.delete(input.threadId);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...latest,
                    loadedHarnessThreadKeyByThread,
                    idleThreadUnloads,
                  });
                  return [isCurrent, updated];
                },
              );
              if (unloadsLoadedThread === null) return "skipped" as const;
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  harnessThread: pending.harnessThread,
                  archive: archiveThread,
                }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
              yield* unload(archive).pipe(
                // A failed or timed-out archive may have left the thread loaded.
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                        harnessSessionId: input.harnessSessionId,
                        threadId: input.threadId,
                        harnessThreadId: pending.harnessThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.andThen(() =>
                  Ref.modify(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime || !unloadsLoadedThread) {
                      return [false, current] as const;
                    }
                    const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                    linkedEnvironmentsByThread.delete(input.threadId);
                    // Session updates go to every attached thread, so a shared process that kept
                    // its finished threads attached wrote each update once per thread ever run.
                    const detach =
                      latest.supportsMultipleHarnessThreads &&
                      !latest.loadedHarnessThreadKeyByThread.has(input.threadId) &&
                      ![...latest.idleThreadUnloads.values()].some(
                        (other) => other.threadId === input.threadId,
                      );
                    const attachedThreadIds = new Set(latest.attachedThreadIds);
                    if (detach) attachedThreadIds.delete(input.threadId);
                    return [
                      detach,
                      new Map(current).set(key, {
                        ...latest,
                        attachedThreadIds,
                        linkedEnvironmentsByThread,
                      }),
                    ] as const;
                  }),
                ),
                Effect.flatMap((detached) =>
                  detached
                    ? writeIdleDetachEvent({
                        runtime: entry.runtime,
                        threadId: input.threadId,
                      })
                    : Effect.void,
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    harnessSessionId: input.harnessSessionId,
                    threadId: input.threadId,
                    harnessThreadId: pending.harnessThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Wait outside the lock so the next attach is not blocked.
          if (typeof outcome === "object" && input.archiveOnly !== true) {
            yield* Effect.sleep(Duration.millis(outcome.retryAfterMs));
            return yield* unloadIdleThread(input);
          }
        },
      );

      /** A shared runtime reloads only this idle thread so the others keep their processes. */
      const unloadForLinkedEnvironments = Effect.fn(
        "HarnessSessionManager.unloadForLinkedEnvironments",
      )(function* (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly threadId: ThreadId;
        readonly harnessThread: OrchestrationV2HarnessThread;
      }) {
        const key = sessionKey(input.harnessSessionId);
        const entry = (yield* Ref.get(sessions)).get(key);
        const loadedWith = entry?.linkedEnvironmentsByThread.get(input.threadId);
        const unloadThread = entry?.runtime.unloadThread;
        if (
          entry === undefined ||
          !entry.supportsMultipleHarnessThreads ||
          unloadThread === undefined ||
          loadedWith === undefined ||
          input.harnessThread.nativeThreadRef === null
        ) {
          return;
        }
        const linkedEnvironments = yield* readLinkedEnvironments;
        if (typeof linkedEnvironments !== "boolean" || linkedEnvironments === loadedWith) return;
        yield* threadAttachment.withLock(
          threadAttachmentKey(input),
          Effect.gen(function* () {
            if (hasBusyTurn(entry, input.harnessThread.id)) return;
            // Unloading ends the thread's background work; a failed probe keeps it loaded too.
            const hasPendingWork =
              entry.runtime.hasPendingBackgroundWorkForThread === undefined
                ? false
                : yield* entry.runtime
                    .hasPendingBackgroundWorkForThread(input.harnessThread, {
                      includeSubagents: true,
                    })
                    .pipe(Effect.catchCause(() => Effect.succeed(true)));
            if (hasPendingWork) return;
            // Forget the load first so a timed-out unload still resumes natively next turn.
            const unloading = yield* Ref.modify(sessions, (current) => {
              const latest = current.get(key);
              if (
                latest?.runtime !== entry.runtime ||
                latest.linkedEnvironmentsByThread.get(input.threadId) !== loadedWith ||
                hasBusyTurn(latest, input.harnessThread.id)
              ) {
                return [false, current] as const;
              }
              const loadedHarnessThreadKeyByThread = new Map(latest.loadedHarnessThreadKeyByThread);
              loadedHarnessThreadKeyByThread.delete(input.threadId);
              return [
                true,
                new Map(current).set(key, { ...latest, loadedHarnessThreadKeyByThread }),
              ] as const;
            });
            if (!unloading) return;
            yield* unloadThread({ harnessThread: input.harnessThread }).pipe(
              Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
              Effect.tap(() =>
                Ref.update(sessions, (current) => {
                  const latest = current.get(key);
                  if (latest?.runtime !== entry.runtime) return current;
                  const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                  linkedEnvironmentsByThread.delete(input.threadId);
                  return new Map(current).set(key, { ...latest, linkedEnvironmentsByThread });
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.links-unload-failed", {
                  harnessSessionId: input.harnessSessionId,
                  threadId: input.threadId,
                  cause,
                }),
              ),
            );
          }),
        );
      });

      /** An exclusive runtime configures MCP at open, so it reopens once nothing would be lost. */
      const releaseForLinkedEnvironments = Effect.fn(
        "HarnessSessionManager.releaseForLinkedEnvironments",
      )(function* (entry: LiveSessionEntry) {
        if (
          entry.supportsMultipleHarnessThreads ||
          entry.runtime.canResumeAfterRestart === false ||
          entry.openedWithLinkedEnvironments === undefined ||
          entry.busyTurns.size > 0
        ) {
          return;
        }
        const linkedEnvironments = yield* readLinkedEnvironments;
        if (
          typeof linkedEnvironments !== "boolean" ||
          linkedEnvironments === entry.openedWithLinkedEnvironments
        ) {
          return;
        }
        const harnessSessionId = entry.runtime.harnessSessionId;
        // Any activity during these reads bumps the generation and keeps the runtime.
        const generation = entry.idleGeneration;
        const hasPendingWork =
          entry.runtime.hasPendingBackgroundWork === undefined
            ? false
            : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                Effect.catchCause(() => Effect.succeed(true)),
              );
        if (hasPendingWork) return;
        // Checked under the request permit so a runless request mid-persist is not cancelled.
        const hasUnfinishedRecords = Effect.forEach(entry.attachedThreadIds, (threadId) =>
          projectionStore.getThreadRecords(threadId, ["runtimeRequests", "harnessThreads"], {
            runtimeRequestStatuses: ["pending"],
          }),
        ).pipe(
          Effect.map((projections) =>
            projections.some(
              (projection) =>
                projection.runtimeRequests.some(
                  (request) =>
                    request.responseCapability.type === "live" &&
                    request.responseCapability.harnessSessionId === harnessSessionId,
                ) ||
                projection.harnessThreads.some(
                  (harnessThread) =>
                    harnessThread.harnessSessionId === harnessSessionId &&
                    (harnessThread.pendingBackgroundTasks ?? []).length > 0,
                ),
            ),
          ),
          Effect.orElseSucceed(() => true),
        );
        yield* releaseEntry({
          harnessSessionId,
          reason: "idle_timeout",
          detail: "Linked environments changed; reopening the provider session.",
          onlyIfIdleGeneration: generation,
          keepIf: hasUnfinishedRecords,
        }).pipe(logReleaseFailure(harnessSessionId));
      });

      const observeActivity = (
        harnessSessionId: HarnessSessionId,
        activity: Effect.Effect<void, HarnessSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              harnessSessionId,
              cause,
            }),
          ),
        );

      const makeEventSubscription = Effect.fn("HarnessSessionManager.makeEventSubscription")(
        function* (
          subscribers: Ref.Ref<
            ReadonlyMap<number, Queue.Queue<HarnessSessionEventSignal, Cause.Done>>
          >,
        ): Effect.fn.Return<HarnessAdapter.HarnessAdapterV2EventSubscription> {
          const queue = yield* Queue.unbounded<HarnessSessionEventSignal, Cause.Done>();
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, queue);
            return updated;
          });
          const close = Ref.modify(subscribers, (current) => {
            if (!current.has(subscriberId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.delete(subscriberId);
            return [true, updated] as const;
          }).pipe(
            Effect.flatMap((removed) =>
              removed
                ? Queue.clear(queue).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid)
                : Effect.void,
            ),
            // Detached so the consumer's run failure is not ordered behind release cleanup.
            Effect.andThen(
              Effect.suspend(() => {
                const cleanup = subscriberReleaseCleanup.get(queue);
                subscriberReleaseCleanup.delete(queue);
                return cleanup === undefined ? Effect.void : Effect.forkDetach(cleanup);
              }),
            ),
          );
          const events = Stream.fromQueue(queue).pipe(
            Stream.mapEffect((signal) =>
              signal.type === "event"
                ? Effect.succeed(signal.event)
                : Effect.failCause(signal.cause),
            ),
            Stream.ensuring(close),
          );
          return { events, close } satisfies HarnessAdapter.HarnessAdapterV2EventSubscription;
        },
      );

      const decorateRuntime = (
        runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime,
        eventSubscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<HarnessSessionEventSignal, Cause.Done>>
        >,
      ): HarnessAdapter.HarnessAdapterV2SessionRuntime => {
        const harnessSessionId = runtime.harnessSessionId;
        const subscribeEvents = makeEventSubscription(eventSubscribers);
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: harnessTurnsTotal,
            ...(operation === "send" ? { timer: harnessTurnDuration } : {}),
            attributes: {
              harness: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        // A start, continuation or compaction keeps the session busy until its turn.terminal.
        const busyTurn = <E>(
          input: Pick<
            HarnessAdapter.HarnessAdapterV2TurnInput,
            "threadId" | "harnessThread" | "runOrdinal" | "runId"
          >,
          run: () => Effect.Effect<void, E>,
        ) =>
          observeActivity(
            harnessSessionId,
            ensureThreadAttached({
              harnessSessionId,
              threadId: input.threadId,
              harnessInstanceId: runtime.instanceId,
            }),
          ).pipe(
            // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
            Effect.andThen(
              holdThreadLoaded({
                harnessSessionId,
                threadId: input.threadId,
                harnessThread: input.harnessThread,
              }),
            ),
            Effect.andThen(
              Effect.acquireUseRelease(
                markBusy(
                  harnessSessionId,
                  busyTurnKey(input.harnessThread.id, input.runOrdinal),
                  runtime,
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                      harnessSessionId,
                      cause,
                    }).pipe(Effect.as(true)),
                  ),
                  // A release between attach and markBusy leaves nothing to mark: fail the
                  // start instead of running it on a runtime being torn down.
                  Effect.flatMap((marked) =>
                    marked
                      ? Effect.void
                      : Effect.fail(
                          new HarnessAdapter.HarnessAdapterTurnStartError({
                            driver: runtime.driver,
                            threadId: input.threadId,
                            harnessThreadId: input.harnessThread.id,
                            runId: input.runId,
                            cause: "The provider session was released while the turn started.",
                          }),
                        ),
                  ),
                ),
                run,
                (_, exit) =>
                  Exit.isFailure(exit)
                    ? observeActivity(
                        harnessSessionId,
                        markIdle(harnessSessionId, input.harnessThread.id, input.runOrdinal),
                      ).pipe(
                        // A failed start can leave its native thread gone (Claude rejecting a
                        // resume), so the next start must ask the adapter to resume it again.
                        Effect.andThen(
                          forgetHarnessThreadLoaded({
                            harnessSessionId,
                            threadId: input.threadId,
                            runtime,
                          }),
                        ),
                      )
                    : Effect.void,
              ),
            ),
          );
        return {
          ...runtime,
          get instructionRevisionReplaced() {
            return runtime.instructionRevisionReplaced;
          },
          // Pi replaces its session snapshot as metadata changes.
          get harnessSession() {
            return runtime.harnessSession;
          },
          subscribeEvents,
          events: Stream.unwrap(
            subscribeEvents.pipe(Effect.map((subscription) => subscription.events)),
          ),
          ensureThread: (input) =>
            observeActivity(
              harnessSessionId,
              ensureThreadAttached({
                harnessSessionId,
                threadId: input.threadId,
                harnessInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(loadNatively(runtime.ensureThread(input))),
              Effect.tap(({ loaded: harnessThread, linkedEnvironments }) =>
                markHarnessThreadLoaded({
                  harnessSessionId,
                  threadId: input.threadId,
                  harnessThreadKey: harnessThreadLoadKey({
                    runtime,
                    harnessThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.harnessThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return runtime.resumeThread(input);
            }
            const harnessThreadKey = harnessThreadLoadKey({
              runtime,
              harnessThread: input.harnessThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return observeActivity(
              harnessSessionId,
              ensureThreadAttached({
                harnessSessionId,
                threadId,
                harnessInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(
                holdThreadLoaded({
                  harnessSessionId,
                  threadId,
                  harnessThread: input.harnessThread,
                }),
              ),
              Effect.andThen(
                unloadForLinkedEnvironments({
                  harnessSessionId,
                  threadId,
                  harnessThread: input.harnessThread,
                }),
              ),
              Effect.andThen(
                isHarnessThreadLoaded({ harnessSessionId, threadId, harnessThreadKey }),
              ),
              Effect.flatMap((loaded) =>
                loaded
                  ? Effect.succeed({
                      loaded: input.harnessThread,
                      linkedEnvironments: undefined,
                    })
                  : loadNatively(runtime.resumeThread(input)),
              ),
              Effect.tap(({ loaded: harnessThread, linkedEnvironments }) =>
                markHarnessThreadLoaded({
                  harnessSessionId,
                  threadId,
                  harnessThreadKey: harnessThreadLoadKey({
                    runtime,
                    harnessThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            );
          },
          forkThread: (input) =>
            observeActivity(
              harnessSessionId,
              ensureThreadAttached({
                harnessSessionId,
                threadId: input.targetThreadId,
                harnessInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(loadNatively(runtime.forkThread(input))),
              Effect.tap(({ loaded: harnessThread, linkedEnvironments }) =>
                markHarnessThreadLoaded({
                  harnessSessionId,
                  threadId: input.targetThreadId,
                  harnessThreadKey: harnessThreadLoadKey({
                    runtime,
                    harnessThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          startTurn: (input) =>
            busyTurn(input, () =>
              agentFeedbackMode.pipe(
                Effect.flatMap((agentFeedback) => runtime.startTurn({ ...input, agentFeedback })),
                turnMetrics("send", input.modelSelection.model),
              ),
            ),
          ...(runtime.resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (input: HarnessAdapter.HarnessAdapterV2ResumeTurnInput) =>
                  busyTurn(input, () =>
                    runtime.resumeTurn!(input).pipe(
                      turnMetrics("resume", input.modelSelection.model),
                    ),
                  ),
              }),
          ...(runtime.compactThread === undefined
            ? {}
            : {
                compactThread: (input: HarnessAdapter.HarnessAdapterV2TurnInput) =>
                  busyTurn(input, () =>
                    runtime.compactThread!(input).pipe(
                      turnMetrics("compact", input.modelSelection.model),
                    ),
                  ),
              }),
          steerTurn: (input) =>
            observeActivity(harnessSessionId, touchActivity(harnessSessionId)).pipe(
              Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
            ),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(harnessSessionId, touchActivity(harnessSessionId)).pipe(
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: HARNESS_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new HarnessAdapter.HarnessAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          harnessThreadId: input.harnessThread.id,
                          harnessTurnId: input.harnessTurnId,
                          timeoutMs: HARNESS_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                  turnMetrics("interrupt"),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(harnessSessionId, touchActivity(harnessSessionId)).pipe(
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
            ),
        };
      };

      const persistHarnessSessionUpdate = Effect.fn(
        "HarnessSessionManager.persistHarnessSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            HarnessAdapter.HarnessAdapterV2Event,
            { readonly type: "harness_session.updated" }
          >,
        ) {
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.harnessSessionId),
          );
          if (current?.runtime !== entry.runtime) {
            return;
          }
          yield* writeHarnessSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "harness-session.updated",
            payload: event.harnessSession,
          });
        },
        (effect, entry, _event) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                harnessSessionId: entry.runtime.harnessSessionId,
                cause,
              }),
            ),
          ),
      );

      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<HarnessTurnId, HarnessRetryItem>();
        const stalledRetries = new Map<HarnessTurnId, HarnessRetryItem>();
        const stallTimers = new Map<HarnessTurnId, Fiber.Fiber<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<HarnessTurnId>();
        const noteThreadActivity = (event: HarnessAdapter.HarnessAdapterV2Event) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.harnessTurnId);
          }
        };
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        const stopStalledRetry = Effect.fn("HarnessSessionManager.stopStalledRetry")(
          function* (item: HarnessRetryItem) {
            if (runningRetries.get(item.harnessTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.harnessTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.harnessSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { harnessThread } = yield* projectionStore.getHarnessControlContext(
              item.threadId,
              { harnessThreadId: item.harnessThreadId, harnessTurnId: item.harnessTurnId },
            );
            if (harnessThread === undefined || runningRetries.get(item.harnessTurnId) !== item)
              return;
            stalledRetries.set(item.harnessTurnId, item);
            yield* entry.exposedRuntime
              .interruptTurn({ harnessThread, harnessTurnId: item.harnessTurnId })
              .pipe(
                // A slow stop can still end the turn later, so that terminal keeps the retry failure.
                Effect.catchTags({
                  HarnessAdapterInterruptTimeoutError: (cause) =>
                    Effect.logWarning("orchestration-v2.harness-retry-stall-stop-timed-out", {
                      harnessSessionId: entry.runtime.harnessSessionId,
                      cause,
                    }),
                }),
              );
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => stalledRetries.delete(item.harnessTurnId)).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.harness-retry-stall-stop-failed", {
                      harnessSessionId: entry.runtime.harnessSessionId,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (harnessTurnId: HarnessTurnId) => {
          const fiber = stallTimers.get(harnessTurnId);
          stallTimers.delete(harnessTurnId);
          activeSinceCheck.delete(harnessTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const trackHarnessRetry = (
          event: HarnessAdapter.HarnessAdapterV2Event,
        ): {
          readonly event: HarnessAdapter.HarnessAdapterV2Event;
          readonly armed?: HarnessRetryItem;
          readonly settled?: HarnessTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.harnessTurnId === null ||
              item.harnessThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              harnessTurnId: item.harnessTurnId,
              harnessThreadId: item.harnessThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.harnessTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.harnessTurnId);
            return { event, settled: retryItem.harnessTurnId };
          }
          if (event.type === "harness_turn.updated") {
            if (event.harnessTurn.status === "running") return { event };
            runningRetries.delete(event.harnessTurn.id);
            const settled = event.harnessTurn.id;
            return stalledRetries.has(settled) &&
              (event.harnessTurn.status === "interrupted" ||
                event.harnessTurn.status === "cancelled")
              ? {
                  event: { ...event, harnessTurn: { ...event.harnessTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.harnessTurnId);
          const stalled = stalledRetries.get(event.harnessTurnId);
          stalledRetries.delete(event.harnessTurnId);
          const settled = event.harnessTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled };
          return {
            settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              harnessThreadId: event.harnessThreadId,
              harnessTurnId: event.harnessTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              failureItemId: stalled.id,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track: trackHarnessRetry,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackHarnessRetry>) {
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.harnessTurnId);
            const window = Duration.sum(
              HARNESS_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.harnessTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.harnessTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.harnessTurnId, timer);
          }),
        };
      };

      const startEventPump = (entry: LiveSessionEntry, sessionClosed: Deferred.Deferred<void>) => {
        let stoppedByHarness = false;
        let lastSessionStatus = entry.runtime.harnessSession.status;
        const retryStalls = makeRetryStallWatch(entry);
        return entry.runtime.events.pipe(
          // Several adapters never end their event stream, and a parked pump retains the whole session.
          Stream.interruptWhen(Deferred.await(sessionClosed)),
          Stream.runForEach((nativeEvent) => {
            if (shutdownSignal.received) return Effect.void;
            // Live output bypasses persistence and subscribers so floods cannot delay domain events.
            if (nativeEvent.type === "command_output.delta") {
              return commandOutput.append(nativeEvent);
            }
            // A query process can exit under a live session, after the run's last event.
            if (nativeEvent.type === "background_work.lost") {
              return writeReleasedWorkNote({
                threadId: nativeEvent.threadId,
                harnessSessionId: entry.runtime.harnessSessionId,
                harnessThreadId: nativeEvent.harnessThreadId,
                lostTasks: nativeEvent.tasks,
                lostItems: [],
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterEventStreamError({
                      driver: entry.runtime.driver,
                      harnessSessionId: entry.runtime.harnessSessionId,
                      raisedByXcode: true,
                      cause,
                    }),
                ),
              );
            }
            if (nativeEvent.type === "prompt_suggestion.updated") {
              return SubscriptionRef.update(promptSuggestionStore, (current) => {
                const next = new Map(current);
                next.delete(nativeEvent.threadId);
                next.set(nativeEvent.threadId, {
                  runId: nativeEvent.runId,
                  text: nativeEvent.text,
                });
                for (const threadId of next.keys()) {
                  if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
                  next.delete(threadId);
                }
                return next;
              });
            }
            const tracked = retryStalls.track(nativeEvent);
            const event = tracked.event;
            const armRetryStall = retryStalls.update(tracked);
            const releaseLiveOutput =
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              !isOrchestrationV2WorkActive(event.turnItem.status)
                ? commandOutput.finish({
                    threadId: event.turnItem.threadId,
                    itemId: event.turnItem.id,
                  })
                : Effect.void;
            // Metadata can change while idle without extending the runtime's lifetime.
            const metadataOnly =
              event.type === "harness_session.updated" &&
              event.harnessSession.status === lastSessionStatus;
            if (event.type === "harness_session.updated") {
              lastSessionStatus = event.harnessSession.status;
              if (lastSessionStatus === "stopped") stoppedByHarness = true;
            }
            return observeActivity(
              entry.runtime.harnessSessionId,
              event.type === "turn.terminal"
                ? markIdle(entry.runtime.harnessSessionId, event.harnessThreadId, event.runOrdinal)
                : metadataOnly
                  ? Effect.void
                  : touchActivity(entry.runtime.harnessSessionId, { harnessActivity: true }),
            ).pipe(
              Effect.andThen(armRetryStall),
              Effect.andThen(
                event.type === "harness_session.updated"
                  ? persistHarnessSessionUpdate(entry, event)
                  : Effect.void,
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    event.type === "harness_thread.updated" &&
                    event.harnessThread.status === "error"
                  ) {
                    const threadId = event.harnessThread.appThreadId;
                    yield* Ref.update(sessions, (sessions) => {
                      const key = sessionKey(entry.runtime.harnessSessionId);
                      const latest = sessions.get(key);
                      if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                      const loadedHarnessThreadKeyByThread = new Map(
                        latest.loadedHarnessThreadKeyByThread,
                      );
                      loadedHarnessThreadKeyByThread.delete(threadId);
                      return new Map(sessions).set(key, {
                        ...latest,
                        loadedHarnessThreadKeyByThread,
                      });
                    });
                  }
                  // Requests and recovered background commands can arrive before a run subscribes.
                  const threadId = sessionScopedArtifactThreadId(event);
                  if (threadId !== undefined) {
                    yield* Effect.gen(function* () {
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.harnessSessionId),
                      );
                      if (
                        current?.runtime !== entry.runtime ||
                        ((event.type === "harness_thread.updated" ||
                          (event.type === "turn_item.updated" &&
                            event.turnItem.type === "command_execution")) &&
                          !current.attachedThreadIds.has(threadId))
                      )
                        return;
                      yield* harnessEventIngestor
                        .ingestNormalized({
                          harnessSessionId: entry.runtime.harnessSessionId,
                          harnessInstanceId: entry.runtime.instanceId,
                          threadId,
                          event,
                        })
                        .pipe(
                          Effect.mapError(
                            (cause) =>
                              new HarnessAdapter.HarnessAdapterEventStreamError({
                                driver: entry.runtime.driver,
                                harnessSessionId: entry.runtime.harnessSessionId,
                                raisedByXcode: true,
                                cause,
                              }),
                          ),
                        );
                    }).pipe(entry.requestEventPermit.withPermits(1));
                    yield* releaseLiveOutput;
                    return;
                  }
                  yield* publishToSubscribers(entry.eventSubscribers, { type: "event", event });
                  yield* releaseLiveOutput;
                }),
              ),
            );
          }),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.harnessSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByHarness && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  harnessSessionId: entry.runtime.harnessSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.harnessSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new HarnessAdapter.HarnessAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        harnessSessionId: entry.runtime.harnessSessionId,
                        raisedByXcode: true,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* Effect.logWarning("orchestration-v2.harness-session-runtime-failed", {
                harnessSessionId: entry.runtime.harnessSessionId,
                cause,
              });
              yield* releaseEntry({
                harnessSessionId: entry.runtime.harnessSessionId,
                reason: "runtime_error",
                detail: makeHarnessFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.harnessSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      };

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              harnessSessionId: entry.runtime.harnessSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  harnessSessionId: entry.runtime.harnessSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("HarnessSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      const terminateAndRelease = Effect.fn("HarnessSessionManager.terminateAndRelease")(
        (input: { readonly harnessSessionId: HarnessSessionId; readonly detail?: string }) =>
          releaseEntry(
            { ...input, reason: "manual_shutdown" },
            Ref.get(sessions).pipe(
              Effect.flatMap(
                (current) =>
                  current.get(sessionKey(input.harnessSessionId))?.runtime.terminateSession ??
                  Effect.void,
              ),
            ),
          ),
      );

      const checkDriver = (
        input: {
          readonly harnessSessionId: HarnessSessionId;
          readonly instanceId: HarnessInstanceId;
          readonly expectedDriver?: HarnessDriverKind | undefined;
        },
        driver: HarnessDriverKind,
      ) =>
        input.expectedDriver !== undefined && input.expectedDriver !== driver
          ? new HarnessSessionOpenError({
              instanceId: input.instanceId,
              harnessSessionId: input.harnessSessionId,
              cause:
                "This thread belongs to a different provider integration. Choose another provider to continue.",
            })
          : Effect.void;
      const lookupAdapter = (input: {
        readonly harnessSessionId: HarnessSessionId;
        readonly instanceId: HarnessInstanceId;
      }) =>
        registry.get(input.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new HarnessSessionOpenError({
                instanceId: input.instanceId,
                harnessSessionId: input.harnessSessionId,
                cause,
              }),
          ),
        );

      return HarnessSessionManagerV2.of({
        shutdown,
        checkCompatible: Effect.fn("HarnessSessionManagerV2.checkCompatible")(function* (input) {
          const live = (yield* Ref.get(sessions)).get(sessionKey(input.harnessSessionId));
          yield* checkDriver(input, live?.runtime.driver ?? (yield* lookupAdapter(input)).driver);
        }),
        open: (input) =>
          sessionOpen.withLock(
            input.harnessSessionId,
            Effect.gen(function* () {
              const cwd = input.runtimePolicy.cwd;
              if (cwd !== null) {
                const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                  Effect.map((stat) => stat.type === "Directory"),
                  Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
                );
                if (!workspaceIsDirectory) {
                  return yield* new HarnessWorkspaceMissingError({
                    threadId: input.threadId,
                    cwd,
                  });
                }
              }
              const key = sessionKey(input.harnessSessionId);
              const live = (yield* Ref.get(sessions)).get(key);
              if (live !== undefined) yield* releaseForLinkedEnvironments(live);
              let existing = (yield* Ref.get(sessions)).get(key);
              const target = {
                harnessSessionId: input.harnessSessionId,
                instanceId: input.modelSelection.instanceId,
                expectedDriver: input.expectedDriver,
              };
              let instructionRevisionReplaced = false;
              if (existing !== undefined) {
                yield* checkDriver(target, existing.runtime.driver);
                const appliesCatalogOnTurn =
                  existing.runtime.harnessSession.capabilities.tools.appliesMcpCatalogOnTurn ===
                    true && existing.runtime.instanceId === input.modelSelection.instanceId;
                const catalogNeedsRestart =
                  !appliesCatalogOnTurn && Option.isSome(mcpCatalogApplications)
                    ? yield* projectionStore.getThread(input.threadId).pipe(
                        Effect.flatMap((thread) =>
                          mcpCatalogApplications.value.requiresRestart({
                            threadId: input.threadId,
                            projectId: thread.projectId,
                            harnessInstanceId: input.modelSelection.instanceId,
                          }),
                        ),
                        Effect.orElseSucceed(() => false),
                      )
                    : false;
                const instructionDecision = instructionDeliveryDecision({
                  capabilities: existing.runtime.harnessSession.capabilities,
                  previousSnapshot: existing.instructionSnapshot,
                  requestedSnapshot: input.instructionSnapshot,
                  sessionHasOtherThreads: [...existing.attachedThreadIds].some(
                    (threadId) => threadId !== input.threadId,
                  ),
                });
                const ownsOtherThreads = [...existing.attachedThreadIds].some(
                  (threadId) => threadId !== input.threadId,
                );
                const decision =
                  instructionDecision === "blocked" ||
                  (catalogNeedsRestart &&
                    (ownsOtherThreads ||
                      existing.runtime.harnessSession.capabilities.instructionDelivery
                        ?.supportsSessionReplacement === false))
                    ? "blocked"
                    : catalogNeedsRestart
                      ? "replace"
                      : instructionDecision;
                if (decision === "blocked")
                  return yield* new HarnessSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    harnessSessionId: input.harnessSessionId,
                    cause: catalogNeedsRestart
                      ? "MCP catalog revision requires an isolated provider session replacement."
                      : "Instruction revision requires unsupported session replacement.",
                  });
                if (decision === "replace") {
                  if (existing.runtime.terminateSession !== undefined)
                    yield* existing.runtime.terminateSession.pipe(
                      Effect.mapError(
                        (cause) =>
                          new HarnessSessionOpenError({
                            instanceId: input.modelSelection.instanceId,
                            harnessSessionId: input.harnessSessionId,
                            cause,
                          }),
                      ),
                    );
                  yield* releaseEntry({
                    harnessSessionId: input.harnessSessionId,
                    reason: "manual_shutdown",
                    detail: "Instruction revision changed.",
                  });
                  existing = undefined;
                  instructionRevisionReplaced = true;
                }
              }
              if (existing !== undefined) {
                const attached = existing.attachedThreadIds.has(input.threadId);
                if (!attached && !existing.supportsMultipleHarnessThreads) {
                  return yield* new HarnessSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    harnessSessionId: input.harnessSessionId,
                    cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                  });
                }
                if (!attached) yield* agentScope.clear(input.threadId);
                yield* ensureThreadAttached({
                  harnessSessionId: input.harnessSessionId,
                  threadId: input.threadId,
                  harnessInstanceId: existing.runtime.instanceId,
                });
                yield* touchActivity(input.harnessSessionId);
                return existing.exposedRuntime;
              }

              const adapter = yield* lookupAdapter(target);
              yield* checkDriver(target, adapter.driver);
              const capabilities = yield* adapter.getCapabilities().pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      harnessSessionId: input.harnessSessionId,
                      cause,
                    }),
                ),
              );
              if (
                capabilities.instructionDelivery?.mode === "session" &&
                !instructionRevisionReplaced &&
                input.initialNativeThreadId !== undefined
              ) {
                const previous = input.resumeFromSession?.effectiveInstructions;
                const requested = input.instructionSnapshot;
                const sameRevision =
                  previous === undefined
                    ? requested === undefined
                    : requested !== undefined &&
                      previous.configurationHash === requested.configurationHash &&
                      previous.resourceRevision === requested.resourceRevision &&
                      previous.memoryEpoch === requested.memoryEpoch;
                if (!sameRevision) {
                  if (!capabilities.instructionDelivery.supportsSessionReplacement)
                    return yield* new HarnessSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      harnessSessionId: input.harnessSessionId,
                      cause: "Instruction revision requires unsupported session replacement.",
                    });
                  instructionRevisionReplaced = true;
                }
              }
              const instructionRuntimeId = String(
                yield* idAllocator.allocate.event({ threadId: input.threadId }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new HarnessSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        harnessSessionId: input.harnessSessionId,
                        cause,
                      }),
                  ),
                ),
              );
              const previousMcpConfig = yield* mcpSessions.read(input.threadId);
              const openedWithLinkedEnvironments = yield* readLinkedEnvironments;
              const prepared = yield* prepareMcpSession(
                input.threadId,
                input.modelSelection.instanceId,
                Option.isSome(mcpCatalogApplications),
              );
              const mcpCredentialId = prepared.mcpCredentialId;
              let reservationDropped = mcpCredentialId === undefined;
              const dropReservation = Effect.sync(() => {
                if (!reservationDropped && mcpCredentialId !== undefined) {
                  reservationDropped = true;
                  dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                }
              });
              const mcpConfig = yield* mcpSessions.read(input.threadId);
              if (mcpConfig !== undefined && mcpConfig.harnessSessionId === mcpCredentialId)
                yield* mcpSessions.replaceIfCurrent(
                  {
                    threadId: input.threadId,
                    harnessSessionId: mcpConfig.harnessSessionId,
                    ...(mcpConfig.nativeRuntimeId === undefined
                      ? {}
                      : { nativeRuntimeId: mcpConfig.nativeRuntimeId }),
                  },
                  {
                    ...mcpConfig,
                    nativeRuntimeId: instructionRuntimeId,
                    ...(capabilities.tools.appliesMcpCatalogOnTurn === true
                      ? { appliesMcpCatalogOnTurn: true }
                      : {}),
                  },
                );
              if (Option.isSome(mcpCatalogApplications)) {
                const thread = yield* projectionStore.getThread(input.threadId).pipe(Effect.orDie);
                yield* mcpCatalogApplications.value
                  .prepareNativeRuntime({
                    threadId: input.threadId,
                    projectId: thread.projectId,
                    harnessInstanceId: input.modelSelection.instanceId,
                    runtimeId: instructionRuntimeId,
                  })
                  .pipe(Effect.ignore);
              }
              const sessionScope = yield* Scope.fork(sessionScopes);
              // Added before the adapter's finalizers so it runs after them: the pump drains shutdown events first.
              const sessionClosed = yield* Deferred.make<void>();
              yield* Scope.addFinalizer(sessionScope, Deferred.done(sessionClosed, Exit.void));
              yield* agentScope.clear(input.threadId);
              const adapterRuntime = yield* installationGate
                .execute(
                  input.modelSelection.instanceId,
                  adapter.openSession({
                    threadId: input.threadId,
                    harnessSessionId: input.harnessSessionId,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                    ...(input.instructionSnapshot === undefined
                      ? {}
                      : {
                          instructionSnapshot: freezeInstructionSnapshot(input.instructionSnapshot),
                        }),
                    promptSuggestions: promptSuggestionsEnabled,
                    ...(input.resumeFromSession === undefined || instructionRevisionReplaced
                      ? {}
                      : { resumeFromSession: input.resumeFromSession }),
                    ...(input.initialNativeThreadId === undefined || instructionRevisionReplaced
                      ? {}
                      : { initialNativeThreadId: input.initialNativeThreadId }),
                    ...(input.initialHarnessItemIdentityVersion === undefined
                      ? {}
                      : {
                          initialHarnessItemIdentityVersion:
                            input.initialHarnessItemIdentityVersion,
                        }),
                  }),
                )
                .pipe(
                  Effect.provideService(Scope.Scope, sessionScope),
                  Effect.tap(() =>
                    Option.isSome(mcpCatalogApplications)
                      ? Effect.gen(function* () {
                          const current = yield* mcpSessions.read(input.threadId);
                          if (
                            current?.harnessSessionId !== mcpCredentialId ||
                            current?.nativeRuntimeId !== instructionRuntimeId
                          )
                            return yield* new HarnessSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              harnessSessionId: input.harnessSessionId,
                              cause: "The provider MCP identity was superseded during startup.",
                            });
                        })
                      : Effect.void,
                  ),
                  // The session cleanup runs first, and the close is
                  // time-boxed: this runs under the session's open lock, so an
                  // adapter finalizer that never finishes must not hold the
                  // interrupter, the lock, or later opens.
                  Effect.onError(() =>
                    dropReservation.pipe(
                      Effect.andThen(
                        prepared.issued && mcpCredentialId !== undefined
                          ? mcpSessionRegistry.revokeHarnessSession(mcpCredentialId).pipe(
                              Effect.andThen(
                                mcpSessions.replaceIfCurrent(
                                  {
                                    threadId: input.threadId,
                                    harnessSessionId: mcpCredentialId,
                                    nativeRuntimeId: instructionRuntimeId,
                                  },
                                  previousMcpConfig,
                                ),
                              ),
                            )
                          : Effect.void,
                      ),
                      Effect.ensuring(
                        closeScopeWithin(sessionScope, {
                          harnessSessionId: input.harnessSessionId,
                          reason: "open_failed",
                        }),
                      ),
                    ),
                  ),
                  Effect.mapError(
                    (cause) =>
                      new HarnessSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        harnessSessionId: input.harnessSessionId,
                        cause,
                      }),
                  ),
                  withMetrics({
                    counter: harnessSessionsTotal,
                    attributes: { harness: adapter.driver, operation: "open" },
                  }),
                );
              let instructionReplacementPending = instructionRevisionReplaced;
              let harnessSessionSource = adapterRuntime.harnessSession;
              let harnessSession = { ...harnessSessionSource, instructionRuntimeId };
              const runtime: HarnessAdapter.HarnessAdapterV2SessionRuntime = {
                ...adapterRuntime,
                get instructionRevisionReplaced() {
                  return instructionReplacementPending ? true : undefined;
                },
                startTurn: (turnInput) =>
                  adapterRuntime.startTurn(turnInput).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        instructionReplacementPending = false;
                      }),
                    ),
                  ),
                ...(adapterRuntime.resumeTurn === undefined
                  ? {}
                  : {
                      resumeTurn: (turnInput: HarnessAdapter.HarnessAdapterV2ResumeTurnInput) =>
                        adapterRuntime.resumeTurn!(turnInput).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              instructionReplacementPending = false;
                            }),
                          ),
                        ),
                    }),
                ...(adapterRuntime.compactThread === undefined
                  ? {}
                  : {
                      compactThread: (turnInput: HarnessAdapter.HarnessAdapterV2TurnInput) =>
                        adapterRuntime.compactThread!(turnInput).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              instructionReplacementPending = false;
                            }),
                          ),
                        ),
                    }),
                // Pi replaces its session snapshot as metadata changes.
                get harnessSession() {
                  if (adapterRuntime.harnessSession !== harnessSessionSource) {
                    harnessSessionSource = adapterRuntime.harnessSession;
                    harnessSession = { ...harnessSessionSource, instructionRuntimeId };
                  }
                  return harnessSession;
                },
              };
              const eventSubscribers = yield* Ref.make<
                ReadonlyMap<number, Queue.Queue<HarnessSessionEventSignal, Cause.Done>>
              >(new Map());
              if (mcpCredentialId !== undefined) {
                yield* mcpSessionRegistry.bindNativeRuntime({
                  harnessSessionId: mcpCredentialId,
                  threadId: input.threadId,
                  harnessInstanceId: input.modelSelection.instanceId,
                  runtimeId: instructionRuntimeId,
                });
              }
              if (previousMcpConfig && previousMcpConfig.harnessSessionId !== mcpCredentialId)
                yield* mcpSessionRegistry.revokeHarnessSession(previousMcpConfig.harnessSessionId);
              if (Option.isSome(mcpCatalogApplications))
                yield* mcpCatalogApplications.value.drain().pipe(Effect.ignore);
              const exposedRuntime = decorateRuntime(runtime, eventSubscribers);
              const entry: LiveSessionEntry = {
                ...(input.instructionSnapshot === undefined
                  ? {}
                  : { instructionSnapshot: freezeInstructionSnapshot(input.instructionSnapshot) }),
                attachedThreadIds: new Set([input.threadId]),
                loadedHarnessThreadKeyByThread: new Map(),
                openedWithLinkedEnvironments,
                linkedEnvironmentsByThread: new Map(),
                mcpCredentialIdByThread:
                  mcpCredentialId === undefined
                    ? new Map()
                    : new Map([[input.threadId, mcpCredentialId]]),
                supportsMultipleHarnessThreads:
                  runtime.harnessSession.capabilities.sessions
                    .supportsMultipleHarnessThreadsPerSession,
                runtime,
                exposedRuntime,
                eventSubscribers,
                requestEventPermit: yield* Semaphore.make(1),
                scope: sessionScope,
                openGeneration: yield* Ref.updateAndGet(openGenerations, (last) => last + 1),
                idleGeneration: 0,
                busyTurns: new Set(),
                idleFiber: null,
                pinnedSinceMs: null,
                idleThreadUnloads: new Map(),
              };
              // Publish the entry and its generation in one step, so an interruption cannot leave a
              // live replacement whose release still looks stale.
              yield* Ref.update(sessions, (current) => {
                const updated = new Map(current);
                updated.set(key, entry);
                latestOpenGeneration.set(key, entry.openGeneration);
                return updated;
              });
              yield* dropReservation;
              yield* withActivityError(
                input.harnessSessionId,
                writeHarnessSessionEvents({
                  runtime,
                  threadIds: [input.threadId],
                  type: "harness-session.attached",
                  advanceRuntime: true,
                  payload: runtime.harnessSession,
                }),
              ).pipe(
                // Release on interruption too; no event pump or idle timer exists to clean up yet.
                Effect.onError((cause) =>
                  releaseEntry(
                    Cause.hasInterruptsOnly(cause)
                      ? {
                          harnessSessionId: input.harnessSessionId,
                          reason: "manual_shutdown",
                          detail: "The provider session start was interrupted.",
                        }
                      : {
                          harnessSessionId: input.harnessSessionId,
                          reason: "runtime_error",
                          detail: "Failed to persist the harness-session attachment.",
                        },
                  ).pipe(logReleaseFailure(input.harnessSessionId)),
                ),
              );
              yield* startEventPump(entry, sessionClosed);
              yield* scheduleIdleRelease(input.harnessSessionId);
              return exposedRuntime;
            }),
          ),
        isLive: (harnessSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(harnessSessionId))),
          ),
        get: Effect.fn("HarnessSessionManager.get")(
          function* (harnessSessionId) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(harnessSessionId));
            if (entry === undefined) {
              return Option.none<HarnessAdapter.HarnessAdapterV2SessionRuntime>();
            }
            yield* touchActivity(harnessSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, harnessSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new HarnessSessionLookupError({
                    harnessSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        close: Effect.fn("HarnessSessionManager.close")(
          function* (harnessSessionId) {
            yield* terminateAndRelease({ harnessSessionId });
          },
          (effect, harnessSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new HarnessSessionCloseError({
                    harnessSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        closeInstance: Effect.fn("HarnessSessionManager.closeInstance")(
          function* (instanceId) {
            const active = [...(yield* Ref.get(sessions)).values()].filter(
              (entry) => entry.runtime.instanceId === instanceId,
            );
            const outcomes = yield* Effect.forEach(
              active,
              (entry) =>
                terminateAndRelease({
                  harnessSessionId: entry.runtime.harnessSessionId,
                  detail: `Provider instance ${instanceId} logged out.`,
                }).pipe(Effect.exit),
              { concurrency: "unbounded" },
            );
            const failure = outcomes.find(Exit.isFailure);
            if (failure !== undefined && Exit.isFailure(failure)) {
              return yield* Effect.failCause(failure.cause);
            }
          },
          (effect, instanceId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new HarnessSessionCloseError({
                    harnessSessionId: HarnessSessionId.make(
                      `harness-session:harness-instance:${instanceId}`,
                    ),
                    cause,
                  }),
              ),
            ),
        ),
        release: (input) =>
          input.reason === "manual_shutdown" ? terminateAndRelease(input) : releaseEntry(input),
        releaseUnlessBusy: Effect.fn("HarnessSessionManager.releaseUnlessBusy")(function* (input) {
          const key = sessionKey(input.harnessSessionId);
          const before = (yield* Ref.get(sessions)).get(key);
          yield* releaseEntry({
            harnessSessionId: input.harnessSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: {
              harnessThreadIds: input.ownHarnessThreadIds,
              throughRunOrdinal: input.throughRunOrdinal,
            },
            ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
          });
          // Scope, not presence: open can install a replacement under the same id meanwhile, and
          // a kept entry is rewritten with the same scope.
          const released =
            before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
          // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
          if (!released) yield* scheduleIdleReleaseInternal(input.harnessSessionId);
          return released;
        }),
        otherWorkingThreads: Effect.fn("HarnessSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.harnessSessionId));
            if (entry === undefined || !entry.supportsMultipleHarnessThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"]),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.some((run) => WORKING_RUN_STATUSES.has(run.status)) ||
                    (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("HarnessSessionManager.detach")(
          function* (input) {
            const key = sessionKey(input.harnessSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedHarnessThreads: ReadonlyArray<OrchestrationV2HarnessThread> = [];
            if (
              currentEntry?.supportsMultipleHarnessThreads === true &&
              currentEntry.runtime.detachThreadPolicy !== "detach"
            ) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(input.threadId, [
                  "harnessThreads",
                  "harnessTurns",
                ]),
              );
              if (Option.isSome(projection)) {
                const harnessThreads = new Map(
                  projection.value.harnessThreads
                    .filter((thread) => thread.harnessSessionId === input.harnessSessionId)
                    .map((thread) => [thread.id, thread] as const),
                );
                detachedHarnessThreads = [...harnessThreads.values()];
                const activeTurns = projection.value.harnessTurns.filter(
                  (turn) => turn.status === "running" && harnessThreads.has(turn.harnessThreadId),
                );
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        harnessThread: harnessThreads.get(turn.harnessThreadId)!,
                        harnessTurnId: turn.id,
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              harnessSessionId: input.harnessSessionId,
                              threadId: input.threadId,
                              harnessTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
            }
            const handoff = input.handoffHarnessThread;
            // Keep the source attached until it confirms release so a retry can still find it.
            if (handoff?.nativeThreadRef != null) {
              yield* threadAttachment.withLock(
                threadAttachmentKey(input),
                Effect.gen(function* () {
                  const entry = (yield* Ref.get(sessions)).get(key);
                  if (!entry?.supportsMultipleHarnessThreads) return;
                  const unloadThread = entry.exposedRuntime.unloadThread;
                  if (unloadThread !== undefined) {
                    yield* unloadThread({ harnessThread: handoff, awaitClosed: true }).pipe(
                      Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                    );
                  }
                }),
              );
            }
            const detachResult = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly idleUnloadFibers: ReadonlyArray<Fiber.Fiber<void, never>>;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              const loadedHarnessThreadKeyByThread = new Map(entry.loadedHarnessThreadKeyByThread);
              loadedHarnessThreadKeyByThread.delete(input.threadId);
              const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
              linkedEnvironmentsByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const idleThreadUnloads = new Map(entry.idleThreadUnloads);
              const idleUnloadFibers: Array<Fiber.Fiber<void, never>> = [];
              for (const [harnessThreadId, pending] of entry.idleThreadUnloads) {
                if (pending.threadId !== input.threadId) continue;
                idleThreadUnloads.delete(harnessThreadId);
                if (pending.fiber !== null) idleUnloadFibers.push(pending.fiber);
              }
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                loadedHarnessThreadKeyByThread,
                linkedEnvironmentsByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              return [
                Option.some({
                  entry: updatedEntry,
                  idleUnloadFibers,
                }),
                updated,
              ] as const;
            });
            if (Option.isSome(detachResult)) {
              yield* Effect.forEach(detachResult.value.idleUnloadFibers, cancelIdleFiber, {
                discard: true,
              });
            }
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* clearMcpSession(input.threadId);
            }
            if (Option.isNone(detachResult)) {
              return;
            }
            const detached = detachResult.value.entry;
            if (detached.attachedThreadIds.size === 0 && !detached.supportsMultipleHarnessThreads) {
              yield* releaseEntry({
                harnessSessionId: input.harnessSessionId,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            const unloadThread = detached.exposedRuntime.unloadThread;
            if (detached.supportsMultipleHarnessThreads && unloadThread !== undefined) {
              // The projection includes native children owned by other app threads;
              // lock each owner so an attached child stays loaded and later attaches wait.
              for (const harnessThread of detachedHarnessThreads) {
                if (harnessThread.nativeThreadRef === null || harnessThread.id === handoff?.id)
                  continue;
                const ownerThreadId = harnessThread.appThreadId ?? input.threadId;
                yield* threadAttachment.withLock(
                  threadAttachmentKey({
                    harnessSessionId: input.harnessSessionId,
                    threadId: ownerThreadId,
                  }),
                  Effect.gen(function* () {
                    const entry = (yield* Ref.get(sessions)).get(key);
                    if (
                      entry?.runtime !== detached.runtime ||
                      entry.attachedThreadIds.has(ownerThreadId)
                    ) {
                      return;
                    }
                    if (
                      handoff !== undefined &&
                      (harnessThread.ownerNodeId !== null || ownerThreadId !== input.threadId) &&
                      entry.runtime.hasPendingBackgroundWorkForThread !== undefined &&
                      (yield* entry.runtime
                        .hasPendingBackgroundWorkForThread(harnessThread)
                        .pipe(Effect.orElseSucceed(() => true)))
                    ) {
                      return;
                    }
                    // Detaching cancels the idle unload, so archive a delivered child here instead.
                    const archive = (yield* delegatedChildArchive(ownerThreadId)) === "ready";
                    const unload = (archiveThread: boolean) =>
                      unloadThread({ harnessThread, archive: archiveThread }).pipe(
                        Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                      );
                    yield* unload(archive).pipe(
                      Effect.catch((cause) =>
                        archive
                          ? Effect.logWarning(
                              "orchestration-v2.driver-session.detach-archive-failed",
                              {
                                harnessSessionId: input.harnessSessionId,
                                threadId: ownerThreadId,
                                harnessThreadId: harnessThread.id,
                                cause,
                              },
                            ).pipe(Effect.andThen(unload(false)))
                          : Effect.fail(cause),
                      ),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("orchestration-v2.driver-session.detach-unload-failed", {
                          harnessSessionId: input.harnessSessionId,
                          threadId: ownerThreadId,
                          harnessThreadId: harnessThread.id,
                          cause,
                        }),
                      ),
                    );
                  }),
                );
              }
            }
            yield* scheduleIdleRelease(input.harnessSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new HarnessSessionReleaseError({
                    harnessSessionId: input.harnessSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
        forgetLoadedHarnessThread: (input) =>
          Ref.update(sessions, (current) => {
            const key = sessionKey(input.harnessSessionId);
            const entry = current.get(key);
            // Only the matching load: a different key belongs to a later load of this thread.
            if (
              entry === undefined ||
              entry.loadedHarnessThreadKeyByThread.get(input.threadId) !==
                harnessThreadLoadKey({ ...input, runtime: entry.runtime })
            ) {
              return current;
            }
            const loadedHarnessThreadKeyByThread = new Map(entry.loadedHarnessThreadKeyByThread);
            loadedHarnessThreadKeyByThread.delete(input.threadId);
            return new Map(current).set(key, { ...entry, loadedHarnessThreadKeyByThread });
          }),
        // Stored suggestions can outlive a deleted thread, so check the thread before serving one.
        subscribePromptSuggestion: (threadId) =>
          SubscriptionRef.changes(promptSuggestionStore).pipe(
            Stream.map((suggestions) => suggestions.get(threadId) ?? null),
            Stream.changes,
            Stream.mapEffect((suggestion) =>
              suggestion === null
                ? Effect.succeed(null)
                : projectionStore.getThread(threadId).pipe(
                    Effect.map((thread) => (thread.deletedAt === null ? suggestion : null)),
                    Effect.orElseSucceed(() => null),
                  ),
            ),
            Stream.changes,
          ),
      } satisfies HarnessSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
