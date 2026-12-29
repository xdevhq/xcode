import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import {
  CheckpointId,
  CheckpointScopeId,
  type CommandId,
  isIntermediateCheckpointBaseline,
  latestHarnessTurnForAttempt,
  type OrchestrationV2DomainEvent,
  HarnessThreadId,
  repositoryRewindCheckpoint,
  ThreadId,
  VcsProcessExitError,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import { HarnessSessionManagerV2 } from "./HarnessSessionManager.ts";
import { RuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadHistoryArchive from "./ThreadHistoryArchiveService.ts";
import { addSavedCheckout } from "../workspace/restoreMissingWorktree.ts";

const encodeOperationIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-harness-changed",
      "harness-turn-unavailable",
      "unexpected-failure",
      "history-reconciliation-required",
      "shared-workspace",
    ]),
    threadId: ThreadId,
    harnessThreadId: HarnessThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.harnessThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-harness-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "harness-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.harnessThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "history-reconciliation-required":
        return "A previous history operation may have changed the provider or files. Reconcile its retained archive before retrying.";
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isHistoryArchiveError = Schema.is(ThreadHistoryArchive.HistoryArchiveError);
const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/**
 * The message clients see when a rollback fails. Failures the user can act on
 * keep their own explanation; other reasons carry internal ids or raw Git
 * output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "shared-workspace") return error.message;
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  if (error.reason === "history-reconciliation-required") return error.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : ROLLBACK_FAILED_MESSAGE;
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly harnessThreadId: HarnessThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("xcode/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | Digest.Digest
  | ThreadHistoryArchive.ThreadHistoryArchiveService
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | HarnessSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const digest = yield* Digest.Digest;
    const archives = yield* ThreadHistoryArchive.ThreadHistoryArchiveService;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* HarnessSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string) {
        const pending = [{ from, to }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const { name, type } of yield* fileSystem.readDirectoryEntries(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            if (!(yield* fileSystem.exists(target))) {
              yield* fileSystem.rename(source, target);
            } else if (
              (type === "Directory" || type === "Unknown") &&
              (yield* fileSystem.lstat(source)).type === "Directory" &&
              (yield* fileSystem.lstat(target)).type === "Directory"
            ) {
              pending.push({ from: source, to: target });
            }
          }
        }
      },
    );

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly harnessThreadId: HarnessThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly requestId?: CommandId;
    }) {
      // A leftover folder set aside for a new checkout, kept until the session opens: the
      // provider can still change (reconcile) until then, and any failure puts the folder back.
      let setAside: { readonly worktreePath: string; readonly aside: string } | undefined;
      const restoredHeads: Array<Parameters<typeof gitWorkflow.forgetWorktreeHead>[0]> = [];
      yield* Effect.addFinalizer(() => {
        if (setAside === undefined)
          return Effect.forEach(restoredHeads, gitWorkflow.forgetWorktreeHead, {
            discard: true,
          }).pipe(Effect.ignore({ log: true }));
        const { worktreePath, aside } = setAside;
        return fileSystem.remove(worktreePath, { recursive: true, force: true }).pipe(
          Effect.andThen(fileSystem.rename(path.join(aside, "folder"), worktreePath)),
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      });
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      if (context.hasActiveRun === true) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          harnessThreadId: input.harnessThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const { harnessThread, checkpoint, scope, targetAttempt, runsToRollback } = context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          harnessThreadId: input.harnessThreadId,
          checkpointId: input.checkpointId,
        });
      if (
        harnessThread === undefined ||
        harnessThread.harnessSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
      }
      if (
        harnessThread.id !== context.thread.activeHarnessThreadId ||
        harnessThread.harnessInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-harness-changed",
          threadId: input.threadId,
          harnessThreadId: input.harnessThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      if (intermediateBaseline && (restoreFiles || rewindHandoff?.delivery?.status !== "inline")) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      let rollbackTarget: HarnessAdapter.HarnessAdapterRollbackTarget;
      if (targetOrdinal === 0 || intermediateBaseline) {
        rollbackTarget = {
          type: "thread_start",
          checkpointId: checkpoint.id,
          appRunOrdinal: 0,
        };
      } else {
        const targetTurn =
          latestHarnessTurnForAttempt(context.harnessTurns, targetAttempt?.id) ??
          context.harnessTurns.find((turn) => turn.id === targetAttempt?.harnessTurnId);
        if (
          targetAttempt === undefined ||
          targetTurn === undefined ||
          targetTurn.harnessThreadId !== harnessThread.id
        ) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "harness-turn-unavailable",
            threadId: input.threadId,
            harnessThreadId: input.harnessThreadId,
            checkpointId: input.checkpointId,
          });
        }
        const { attempt } = yield* projections.getHarnessControlContext(input.threadId, {
          harnessThreadId: harnessThread.id,
          harnessTurnId: targetTurn.id,
          attemptId: targetAttempt.id,
        });
        const message =
          attempt === undefined
            ? undefined
            : yield* projections.getRunMessage(input.threadId, attempt.runId);
        rollbackTarget = {
          type: "harness_turn",
          checkpointId: checkpoint.id,
          appRunOrdinal: targetOrdinal,
          harnessTurn: targetTurn,
          ...(message === undefined ? {} : { message }),
        };
      }

      // Retrying the same projected rollback must find an interrupted operation, not replay native side effects.
      const operationIdentity = yield* encodeOperationIdentity([
        input.threadId,
        input.checkpointId,
        harnessThread,
        runsToRollback.map((run) => run.id),
        restoreFiles,
      ]);
      const archiveId = Hex.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(operationIdentity)),
      );
      const archive = { threadId: input.threadId, archiveId };
      const preparation = {
        ...archive,
        reason: "rollback",
        operation: {
          type: "rollback" as const,
          checkpointId: input.checkpointId,
          scopeId: input.scopeId,
          harnessThreadId: input.harnessThreadId,
          restoreFiles,
        },
      };
      yield* archives.prepareIntent(preparation);

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          harnessThreadId: input.harnessThreadId,
          checkpointId: input.checkpointId,
        });

      const expectedDriver = harnessThread.nativeThreadRef?.driver ?? harnessThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureHarnessCanOpen = sessions.checkCompatible({
        harnessSessionId: harnessThread.harnessSessionId,
        instanceId: context.thread.modelSelection.instanceId,
        expectedDriver,
      });

      const recreateCheckout = Effect.fnUntraced(function* (checkout: {
        readonly cwd: string;
        readonly worktreePath: string;
        readonly branch: string;
      }) {
        const { cwd, worktreePath: checkoutPath, branch: refName } = checkout;
        // The restore that follows needs index.lock.
        const options = { refreshIndexBeforeReturning: true };
        yield* gitWorkflow.pruneWorktrees({ cwd, path: checkoutPath, branch: refName });
        const saved = yield* addSavedCheckout(gitWorkflow, checkout, options);
        if (saved !== null) restoredHeads.push({ cwd, saved });
        else yield* gitWorkflow.createWorktree({ cwd, refName, path: checkoutPath }, options);
      });

      if (taskFolder !== null && branch != null) {
        yield* ensureHarnessCanOpen;
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          recreate: ({ repositoryPath, worktreePath: checkoutPath }) =>
            recreateCheckout({ cwd: repositoryPath, worktreePath: checkoutPath, branch }),
        });
      } else if (worktreePath != null && branch != null) {
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          yield* ensureHarnessCanOpen;
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = recreateCheckout({
              cwd: project.value.workspaceRoot,
              worktreePath,
              branch,
            });
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".xcode-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  setAside = { worktreePath, aside };
                }),
              );
              yield* recreate;
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      const readable =
        restoreFiles && taskFolder !== null
          ? yield* checkpoints.repositoryScopesIfReadable({
              rootScope: scope,
              projectId: context.thread.projectId,
              worktreePath,
            })
          : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          harnessThreadId: input.harnessThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
      const repositoryTargets = repositories.flatMap((repository) => {
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const unrestorable = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              candidate.status !== "stale" &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();
      // A shortened harness conversation cannot be put back, so a restore known to fail stops here.
      if (restoreFiles) {
        yield* checkpoints.validateRestore({ targets: restoreTargets });
      }

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const harnessThreadTurns = context.harnessTurns.filter(
        (turn) =>
          turn.harnessThreadId === harnessThread.id &&
          (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
      );

      // A first prompt stopped before the provider started left no native conversation to rewind.
      const harnessNeverStarted =
        harnessThread.nativeThreadRef?.nativeId == null && harnessThreadTurns.length === 0;

      const modelSelection = context.thread.modelSelection;
      const existingSession = context.harnessSession;
      // Non-truncating harnesses (ACP) discard the native session instead of rewriting it, so
      // rollback never needs to cold-spawn or reload the outgoing process.
      const nonTruncatingHarness =
        existingSession?.capabilities.threads.canRollbackThread === true &&
        existingSession.capabilities.checkpointing.harnessCanRollbackConversation === false;
      let session: HarnessAdapter.HarnessAdapterSessionRuntime | undefined;
      if (nonTruncatingHarness) {
        yield* ensureHarnessCanOpen;
        session = Option.getOrUndefined(yield* sessions.get(harnessThread.harnessSessionId));
      } else {
        const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
          thread: context.thread,
          modelSelection,
        });
        session = yield* sessions.open({
          threadId: input.threadId,
          harnessSessionId: harnessThread.harnessSessionId,
          modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          expectedDriver,
          ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
          ...(harnessThread.nativeThreadRef?.nativeId == null
            ? {}
            : { initialNativeThreadId: harnessThread.nativeThreadRef.nativeId }),
          ...(harnessThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialHarnessItemIdentityVersion: harnessThread.nativeMetadata.itemIdentityVersion,
              }),
        });
      }
      if (setAside !== undefined) {
        const { aside } = setAside;
        const recreated = setAside.worktreePath;
        setAside = undefined;
        // The restore below resets tracked and untracked files, so ignored ones such as
        // .env.local survive as in any file rewind; a failed move keeps the set-aside copy.
        yield* moveMissingEntries(path.join(aside, "folder"), recreated).pipe(
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      }

      const clearedNonTruncatingThread = () => {
        const { deliveredInstructions: _discarded, ...nativeMetadata } =
          harnessThread.nativeMetadata ?? {};
        return {
          harnessThread: {
            ...harnessThread,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            ...(harnessThread.nativeMetadata === null ? {} : { nativeMetadata }),
            status: "not_loaded" as const,
          },
        };
      };
      const nothingToDiscard = runsToRollback.length === 0;
      // Work an earlier rewind to this point left running could overwrite the restored files.
      const endsKeptWork =
        nothingToDiscard && restoreFiles && harnessThread.rollbackKeptBackgroundWork === true;
      // Only right before the provider or files change: a begun archive blocks later rewinds until it ends.
      yield* archives.prepare(preparation);
      yield* archives.beginExternal(archive);
      const snapshot =
        (nothingToDiscard && !endsKeptWork) || harnessNeverStarted
          ? { harnessThread }
          : session === undefined
            ? clearedNonTruncatingThread()
            : yield* session.rollbackThread({
                harnessThread,
                target: rollbackTarget,
                harnessThreadTurns,
                restoreFiles,
              });
      if (restoreFiles) {
        yield* checkpoints.restore({ targets: restoreTargets, scopes: [scope, ...repositories] });
      }
      // Lock against full-row thread writes that could restore the old native session after rollback.
      const committed = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A concurrent checkpoint.capture can commit between the initial load and this lock.
          const freshContext = yield* projections.getCheckpointRollbackContext(
            input.threadId,
            input,
          );
          if (freshContext.thread.deletedAt !== null) return null;
          if (
            freshContext.harnessThread === undefined ||
            freshContext.harnessThread.id !== freshContext.thread.activeHarnessThreadId ||
            freshContext.harnessThread.harnessInstanceId !==
              freshContext.thread.modelSelection.instanceId
          ) {
            return yield* new CheckpointRollbackExecutionError({
              reason: "active-harness-changed",
              threadId: input.threadId,
              harnessThreadId: input.harnessThreadId,
              checkpointId: input.checkpointId,
            });
          }
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && unrestorable.length > 0) {
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                harnessInstanceId: freshContext.thread.harnessInstanceId,
                occurredAt: now,
                payload: {
                  ...freshContext.thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "harness-thread.updated",
              threadId: input.threadId,
              driver: harnessThread.driver,
              harnessInstanceId: harnessThread.harnessInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.harnessThread,
                // A rewind can replace the native session. Queued and starting runs still point at this row.
                id: harnessThread.id,
                createdAt: harnessThread.createdAt,
                // Usage measured before the rewind counts discarded turns; the kept turns' reports remain.
                contextUsage: null,
                ...(intermediateBaseline ? { firstRunOrdinal: harnessThread.firstRunOrdinal } : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          const freshRewindHandoff = freshContext.rewindHandoff;
          const handoffsToClear = [
            ...(freshRewindHandoff === undefined ? [] : [freshRewindHandoff]),
            ...(freshContext.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== freshRewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            events.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                harnessInstanceId: harnessThread.harnessInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  toHarnessThreadId: harnessThread.id,
                  updatedAt: now,
                },
              }),
            );
          }
          for (const staleCheckpoint of freshContext.staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                harnessInstanceId: harnessThread.harnessInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of freshContext.discardedPlans ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                harnessInstanceId: harnessThread.harnessInstanceId,
                occurredAt: now,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          const rootNodesById = new Map(freshContext.rootNodes.map((node) => [node.id, node]));
          for (const run of freshContext.runsToRollback) {
            const rootNode =
              run.rootNodeId === null ? undefined : rootNodesById.get(run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                harnessInstanceId: run.harnessInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  harnessInstanceId: run.harnessInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          yield* eventSink.write({ events });
          yield* archives.completeExternal(archive);
          return freshContext;
        }),
      );
      if (committed === null) return;

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them. Run root and repository cleanup concurrently to shorten the lock hold.
      const staleScopeCheckpoints = committed.staleCheckpoints.filter(
        (stale) => stale.scopeId === scope.id && stale.status !== "missing",
      );
      yield* Effect.all(
        [
          staleScopeCheckpoints.length > 0
            ? checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Edit from here kept stale checkpoint refs", {
                    threadId: input.threadId,
                    cause,
                  }),
                ),
              )
            : Effect.void,
          checkpoints.discardRepositorySnapshots({
            rootScope: scope,
            thread: committed.thread,
            ordinals: committed.runsToRollback.map((run) => run.ordinal),
          }),
        ],
        { concurrency: 2, discard: true },
      );
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) return yield* execute(input);
          const worktreePath = path.resolve(thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // touch no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing.
          yield* input.restoreFiles === false
            ? rollback
            : withCheckpointRestoreReservation(fileSystem, path, worktreePath, rollback);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason:
                      isHistoryArchiveError(cause) && cause.reason === "reconciliation-required"
                        ? "history-reconciliation-required"
                        : "unexpected-failure",
                    threadId: input.threadId,
                    harnessThreadId: input.harnessThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
