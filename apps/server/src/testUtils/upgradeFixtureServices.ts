import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandPolicy from "../orchestration-v2/CommandPolicy.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as HarnessAdapterRegistry from "../orchestration-v2/HarnessAdapterRegistry.ts";
import * as HarnessSessionManager from "../orchestration-v2/HarnessSessionManager.ts";
import * as HarnessSwitchService from "../orchestration-v2/HarnessSwitchService.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as HarnessTurnStartService from "../orchestration-v2/HarnessTurnStartService.ts";
import * as HarnessTurnControlService from "../orchestration-v2/HarnessTurnControlService.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as HarnessAuthService from "../harness/HarnessAuthService.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import {
  layerRestoredWorktreeSetups,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Option from "effect/Option";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as HarnessRuntimeRecoveryService from "../orchestration-v2/HarnessRuntimeRecoveryService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as HarnessContinuationService from "../orchestration-v2/HarnessContinuationService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { FixtureNativeDenied } from "./upgradeFixtureNative.ts";

export class UpgradeFixtureScheduler extends Context.Service<
  UpgradeFixtureScheduler,
  {
    readonly tick: Effect.Effect<void>;
    readonly sources: Effect.Effect<ReadonlyArray<string>>;
    readonly nativeAttempts: Effect.Effect<ReadonlyArray<string>>;
  }
>()("xcode/testUtils/upgradeFixtureServices/UpgradeFixtureScheduler") {}

export const layerFixtureServicesForMode = (mode: "preservation" | "controlled-fixture") =>
  Layer.unwrap(
    Effect.sync(() => {
      const callbacks = new Map<string, Effect.Effect<void>>();
      const nativeAttempts: string[] = [];
      const refuse = (operation: string) =>
        Effect.suspend(() => {
          nativeAttempts.push(operation);
          return Effect.die(new FixtureNativeDenied({ operation }));
        });
      const sessions = Layer.succeed(
        HarnessSessionManager.HarnessSessionManagerV2,
        HarnessSessionManager.HarnessSessionManagerV2.of({
          shutdown: Effect.void,
          holdForTurnStart: Effect.fn(
            "HarnessSessionManager.HarnessSessionManagerV2.holdForTurnStart",
          )(() => refuse("provider.holdForTurnStart")),
          checkCompatible: Effect.fn(
            "HarnessSessionManager.HarnessSessionManagerV2.checkCompatible",
          )(() => refuse("provider.checkCompatible")),
          open: Effect.fn("HarnessSessionManager.HarnessSessionManagerV2.open")(() =>
            refuse("provider.open"),
          ),
          get: Effect.fn("HarnessSessionManager.HarnessSessionManagerV2.get")(
            () => Effect.succeedNone,
          ),
          isLive: Effect.fn("HarnessSessionManager.HarnessSessionManagerV2.isLive")(() =>
            Effect.succeed(false),
          ),
          close: Effect.fn("HarnessSessionManager.HarnessSessionManagerV2.close")(() =>
            refuse("provider.close"),
          ),
          closeInstance: Effect.fn("HarnessSessionManager.HarnessSessionManagerV2.closeInstance")(
            () => refuse("provider.closeInstance"),
          ),
          release: Effect.fn("HarnessSessionManager.HarnessSessionManagerV2.release")(() =>
            refuse("provider.release"),
          ),
          detach: Effect.fn("HarnessSessionManager.HarnessSessionManagerV2.detach")(() =>
            refuse("provider.detach"),
          ),
          releaseUnlessBusy: Effect.fn(
            "HarnessSessionManager.HarnessSessionManagerV2.releaseUnlessBusy",
          )(() => refuse("provider.releaseUnlessBusy")),
          otherWorkingThreads: Effect.fn(
            "HarnessSessionManager.HarnessSessionManagerV2.otherWorkingThreads",
          )(() => Effect.succeed([])),
          forgetLoadedHarnessThread: Effect.fn(
            "HarnessSessionManager.HarnessSessionManagerV2.forgetLoadedHarnessThread",
          )(() => Effect.void),
          subscribePromptSuggestion: () => Stream.empty,
        }),
      );
      const registry = Layer.succeed(
        HarnessAdapterRegistry.HarnessAdapterRegistryV2,
        HarnessAdapterRegistry.HarnessAdapterRegistryV2.of({
          list: Effect.fn("HarnessAdapterRegistry.HarnessAdapterRegistryV2.list")(() =>
            Effect.succeed([]),
          ),
          get: Effect.fn("HarnessAdapterRegistry.HarnessAdapterRegistryV2.get")((instanceId) =>
            Effect.fail(
              new HarnessAdapterRegistry.HarnessAdapterRegistryLookupError({ instanceId }),
            ),
          ),
        }),
      );
      const fakes = Layer.mergeAll(
        sessions,
        registry,
        IdAllocator.layer,
        CommandPolicy.layer,
        ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
        Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
          resolve: Effect.fn("RuntimePolicy.RuntimePolicyV2.resolve")((input) =>
            Effect.succeed({
              runtimeMode: input.thread.runtimeMode,
              interactionMode: input.thread.interactionMode,
              cwd: input.thread.worktreePath,
            }),
          ),
        }),
        ThreadForkService.layer,
        HarnessContinuationRequests.layer,
        Layer.mock(CheckpointService.CheckpointServiceV2)({}),
        Layer.mock(HarnessSwitchService.HarnessSwitchServiceV2)({}),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          forkBaseline: Effect.fn("RunExecutionService.RunExecutionServiceV2.forkBaseline")(() =>
            Effect.succeed(refuse("checkpoint.baseline")),
          ),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: () => Effect.succeed(null),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: Effect.fn("ProjectSetupScriptRunner.ProjectSetupScriptRunner.runForThread")(
            () => refuse("project.setup"),
          ),
        }),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
        }),
        Layer.mock(TerminalManager.TerminalManager)({}),
        layerRestoredWorktreeSetups,
        Layer.mock(ThreadWorktreeRestore)({ pendingSetup: () => Effect.undefined }),
        Layer.unwrap(
          Effect.gen(function* () {
            const projects = yield* ProjectStore.ProjectStoreV2;
            return Layer.mock(ProjectService.ProjectService)({
              getById: Effect.fn("ProjectService.ProjectService.getById")((projectId, options) =>
                projects.get(projectId, options).pipe(
                  Effect.map(
                    Option.map((project) => ({
                      ...project,
                      id: project.projectId,
                      repositoryIdentity: null,
                    })),
                  ),
                  Effect.mapError(
                    (cause) =>
                      new ProjectService.ProjectOperationError({
                        operation: "read-project",
                        projectId,
                        cause,
                      }),
                  ),
                ),
              ),
            });
          }),
        ),
        Layer.mock(HarnessAuthService.HarnessAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
      );
      const orchestrator = Orchestrator.layer.pipe(Layer.provideMerge(fakes));
      const threads = ThreadManagementService.layer.pipe(Layer.provideMerge(orchestrator));
      const schedulerLayer = Layer.succeed(
        Scheduler.Scheduler,
        Scheduler.Scheduler.of({
          register: Effect.fn("UpgradeFixtureScheduler.register")(function* (name, work) {
            const context = yield* Effect.context<Effect.Services<typeof work>>();
            callbacks.set(name, work.pipe(Effect.provideContext(context), Effect.ignoreCause));
          }),
        }),
      );
      const tasks = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            schedulerLayer,
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () => refuse("thread.launch"),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/fixture-only",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
        Layer.provide(threads),
      );
      const worker =
        mode === "controlled-fixture"
          ? Layer.succeed(
              EffectWorker.OrchestrationEffectWorkerV2,
              EffectWorker.OrchestrationEffectWorkerV2.of({
                awaitWork: () => Effect.never,
                runOnce: Effect.fn("EffectWorker.OrchestrationEffectWorkerV2.runOnce")(() =>
                  Effect.succeed(false),
                ),
                runRecoveryOnce: Effect.succeed(false),
                nextClaimableAt: Effect.fn(
                  "EffectWorker.OrchestrationEffectWorkerV2.nextClaimableAt",
                )(() => Effect.succeedNone),
                drain: Effect.fn("EffectWorker.OrchestrationEffectWorkerV2.drain")(() =>
                  Effect.succeed(0),
                ),
              }),
            )
          : EffectWorker.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  EffectWorker.OrchestrationEffectExecutorV2,
                  EffectWorker.OrchestrationEffectExecutorV2.of({
                    execute: Effect.fn("EffectWorker.OrchestrationEffectExecutorV2.execute")(() =>
                      refuse("effect.execute"),
                    ),
                  }),
                ),
              ),
            );
      const start = HarnessTurnStartService.layer.pipe(Layer.provide(fakes));
      const control = HarnessTurnControlService.layer.pipe(
        Layer.provide(Layer.merge(sessions, McpAppModelContext.layerEmpty)),
      );
      const recovery =
        mode === "controlled-fixture"
          ? Layer.succeed(
              HarnessRuntimeRecoveryService.HarnessRuntimeRecoveryService,
              HarnessRuntimeRecoveryService.HarnessRuntimeRecoveryService.of({
                reconcile: Effect.fn(
                  "HarnessRuntimeRecoveryService.HarnessRuntimeRecoveryService.reconcile",
                )(() =>
                  Effect.succeed({
                    terminalizedRuns: 0,
                    stoppedSessions: 0,
                    closedRequests: 0,
                    retiredEffects: 0,
                    requeuedEffects: 0,
                  }),
                ),
                prepareForShutdown: Effect.void,
                recover: Effect.succeed({
                  terminalizedRuns: 0,
                  stoppedSessions: 0,
                  closedRequests: 0,
                  retiredEffects: 0,
                  requeuedEffects: 0,
                }),
              }),
            )
          : HarnessRuntimeRecoveryService.layer.pipe(Layer.provide(IdAllocator.layer));
      const continuation =
        mode === "controlled-fixture"
          ? Layer.empty
          : HarnessContinuationService.layer.pipe(
              Layer.provide(threads),
              Layer.provide(Layer.mergeAll(IdAllocator.layer, HarnessContinuationRequests.layer)),
            );
      return Layer.mergeAll(
        threads,
        mode === "controlled-fixture"
          ? Layer.effect(
              ScheduledTaskService.ScheduledTaskService,
              Effect.gen(function* () {
                const service = yield* ScheduledTaskService.ScheduledTaskService;
                return ScheduledTaskService.ScheduledTaskService.of({
                  ...service,
                  upsert: Effect.fn("ScheduledTaskService.ScheduledTaskService.upsert")(() =>
                    refuse("schedule.upsert"),
                  ),
                  setEnabled: Effect.fn("ScheduledTaskService.ScheduledTaskService.setEnabled")(
                    () => refuse("schedule.setEnabled"),
                  ),
                  delete: Effect.fn("ScheduledTaskService.ScheduledTaskService.delete")(() =>
                    refuse("schedule.delete"),
                  ),
                  deleteForThread: Effect.fn(
                    "ScheduledTaskService.ScheduledTaskService.deleteForThread",
                  )(() => refuse("schedule.deleteForThread")),
                  runNow: Effect.fn("ScheduledTaskService.ScheduledTaskService.runNow")(() =>
                    refuse("schedule.runNow"),
                  ),
                  rotateWebhookToken: Effect.fn(
                    "ScheduledTaskService.ScheduledTaskService.rotateWebhookToken",
                  )(() => refuse("schedule.rotateWebhookToken")),
                  triggerWebhook: Effect.fn(
                    "ScheduledTaskService.ScheduledTaskService.triggerWebhook",
                  )(() => refuse("webhook.trigger")),
                });
              }),
            ).pipe(Layer.provide(tasks))
          : tasks,
        worker,
        start,
        control,
        recovery,
        continuation,
        Layer.succeed(
          UpgradeFixtureScheduler,
          UpgradeFixtureScheduler.of({
            sources: Effect.sync(() => [...callbacks.keys()]),
            nativeAttempts: Effect.sync(() => [...nativeAttempts]),
            tick:
              mode === "controlled-fixture"
                ? Effect.void
                : Effect.suspend(() =>
                    Effect.forEach(callbacks.values(), (callback) => callback.pipe(Effect.exit), {
                      discard: true,
                    }),
                  ),
          }),
        ),
      );
    }),
  );
