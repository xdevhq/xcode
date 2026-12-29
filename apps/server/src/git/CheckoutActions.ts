import {
  CommandId,
  GitCommandError,
  type GitActionProgressEvent,
  type GitCommitStagedInput,
  type GitCommitStagedResult,
  type GitIndexStatusResult,
  type GitManagerServiceError,
  type GitMutateIndexInput,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type SourceControlPublishRepositoryInput,
  type SourceControlPublishRepositoryResult,
  type SourceControlRepositoryError,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsError,
  type VcsInitInput,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import { linkCreatedPullRequest } from "./linkCreatedPullRequest.ts";
import { refreshPushedPullRequests } from "./refreshPushedPullRequests.ts";
import { assertCheckoutIdle } from "./sharedCheckoutGuard.ts";

interface ProjectCommandOptions {
  readonly projectCommands: TaskFolders.ProjectCommandsNow;
}

/**
 * Git changes a person or an agent asks for in a checkout. Each one refuses to move a checkout
 * another thread is working in, and publishes the new status to every client watching it.
 * Transports call this instead of `GitWorkflowService`, which knows neither threads nor clients.
 */
export class CheckoutActions extends Context.Service<
  CheckoutActions,
  {
    readonly pull: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly mutateIndex: (
      input: GitMutateIndexInput,
    ) => Effect.Effect<GitIndexStatusResult, GitCommandError>;
    readonly commitStaged: (
      input: GitCommitStagedInput,
    ) => Effect.Effect<GitCommitStagedResult, GitCommandError>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
    ) => Stream.Stream<GitActionProgressEvent, GitManagerServiceError>;
    readonly createPullRequest: GitWorkflowService.GitWorkflowService["Service"]["createPullRequest"];
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly createRef: (
      input: VcsCreateRefInput,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options: ProjectCommandOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput,
      options: ProjectCommandOptions,
    ) => Effect.Effect<void, GitCommandError>;
    readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
    readonly publishRepository: (
      input: SourceControlPublishRepositoryInput,
    ) => Effect.Effect<SourceControlPublishRepositoryResult, SourceControlRepositoryError>;
  }
>()("xcode/git/CheckoutActions") {}

/** What the checkout guard and the pull request follow-ups read, held for calls made later. */
type CheckoutContext =
  | FileSystem.FileSystem
  | Path.Path
  | GitWorkflowService.GitWorkflowService
  | Orchestrator.OrchestratorV2
  | ProjectService.ProjectService
  | ProjectStore.ProjectStoreV2
  | PullRequestService.PullRequestService
  | RepositoryIdentityResolver.RepositoryIdentityResolver
  | TaskFolders.TaskFolders
  | ThreadManagementService.ThreadManagementService;

/** @public */
export const runStackedActionStream = (
  input: GitRunStackedActionInput,
  deps: {
    readonly git: Pick<GitWorkflowService.GitWorkflowService["Service"], "runStackedAction">;
    readonly refreshStatus: (cwd: string) => Effect.Effect<void>;
    readonly beforeCheckout: Effect.Effect<void, GitManagerServiceError>;
    readonly onSuccess: (result: GitRunStackedActionResult) => Effect.Effect<void>;
  },
) =>
  Stream.callback<GitActionProgressEvent, GitManagerServiceError>((queue) =>
    deps.git
      .runStackedAction(input, {
        actionId: input.actionId,
        progressReporter: {
          publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
        },
        // Checked once the branch name is ready: preparing it can take a while.
        beforeCheckout: deps.beforeCheckout,
      })
      .pipe(
        Effect.tap(deps.onSuccess),
        // A branch or commit can land before a later step fails or the client stops the stream.
        Effect.ensuring(deps.refreshStatus(input.cwd)),
        Effect.andThen(Queue.end(queue)),
      ),
  );

const make = Effect.gen(function* () {
  const git = yield* GitWorkflowService.GitWorkflowService;
  const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const provisioning = yield* VcsProvisioningService.VcsProvisioningService;
  const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<CheckoutContext>();

  // Detached: the change is already made, so its reply does not wait for a status read.
  const refreshStatus = (cwd: string) =>
    status
      .refreshStatus(cwd)
      .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);
  const whenIdle = (operation: string, cwd: string) => ({
    beforeCheckout: assertCheckoutIdle(operation, cwd).pipe(Effect.provideContext(context)),
  });

  const pull: CheckoutActions["Service"]["pull"] = Effect.fn("CheckoutActions.pull")((cwd) =>
    git.pullCurrentBranch(cwd).pipe(Effect.tap(() => refreshStatus(cwd))),
  );

  const mutateIndex: CheckoutActions["Service"]["mutateIndex"] = Effect.fn(
    "CheckoutActions.mutateIndex",
  )((input) => git.mutateIndex(input).pipe(Effect.tap(() => refreshStatus(input.cwd))));

  const commitStaged: CheckoutActions["Service"]["commitStaged"] = Effect.fn(
    "CheckoutActions.commitStaged",
  )((input) => git.commitStaged(input).pipe(Effect.tap(() => refreshStatus(input.cwd))));

  const runStackedAction: CheckoutActions["Service"]["runStackedAction"] = (input) =>
    runStackedActionStream(input, {
      git,
      refreshStatus,
      ...whenIdle("GitWorkflowService.runStackedAction", input.cwd),
      onSuccess: (result) =>
        (input.threadId === undefined
          ? Effect.void
          : linkCreatedPullRequest({
              threadId: input.threadId,
              cwd: input.cwd,
              result,
              commandId: random.uuidV4().pipe(
                Effect.orDie,
                Effect.map((id) => CommandId.make(`server:pr-created-link:${id}`)),
              ),
            })
        ).pipe(
          Effect.andThen(refreshPushedPullRequests(input, result)),
          Effect.provideContext(context),
        ),
    });

  const createPullRequest: CheckoutActions["Service"]["createPullRequest"] = Effect.fn(
    "CheckoutActions.createPullRequest",
  )(function* (input) {
    // `headBranch` stays: the push checks again, under the lease, that it is still there.
    const cwd =
      input.headBranch === undefined
        ? input.cwd
        : yield* git.worktreeOfBranch(input.cwd, input.headBranch);
    return yield* git.createPullRequest({ ...input, cwd }).pipe(
      // The push can land even when opening the pull request fails.
      Effect.ensuring(refreshStatus(cwd)),
    );
  });

  const preparePullRequestThread: CheckoutActions["Service"]["preparePullRequestThread"] =
    Effect.fn("CheckoutActions.preparePullRequestThread")((input) =>
      git
        .preparePullRequestThread(
          input,
          whenIdle("GitWorkflowService.preparePullRequestThread", input.cwd),
        )
        .pipe(Effect.tap(() => refreshStatus(input.cwd))),
    );

  const createRef: CheckoutActions["Service"]["createRef"] = Effect.fn("CheckoutActions.createRef")(
    (input) =>
      git
        .createRef(input, whenIdle("GitWorkflowService.createRef", input.cwd))
        .pipe(
          Effect.tap(() =>
            input.switchRef ? status.refreshAfterCheckout(input.cwd) : refreshStatus(input.cwd),
          ),
        ),
  );

  const switchRef: CheckoutActions["Service"]["switchRef"] = Effect.fn("CheckoutActions.switchRef")(
    (input) =>
      git
        .switchRef(input, whenIdle("GitWorkflowService.switchRef", input.cwd))
        .pipe(Effect.tap(() => status.refreshAfterCheckout(input.cwd))),
  );

  const createWorktree: CheckoutActions["Service"]["createWorktree"] = Effect.fn(
    "CheckoutActions.createWorktree",
  )((input, options) =>
    // A project that tracks repositories gets a task folder, as its new worktree threads do.
    (input.ahead ? Effect.succeed(null) : taskFolders.createForProjectFolder(input, options)).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation: "TaskFolders.create",
            command: "git worktree add",
            cwd: input.cwd,
            detail: cause.detail,
          }),
      ),
      Effect.filterOrElse(
        (created) => created !== null,
        () => git.createWorktree(input),
      ),
      Effect.tap(() => refreshStatus(input.cwd)),
    ),
  );

  const removeWorktree: CheckoutActions["Service"]["removeWorktree"] = Effect.fn(
    "CheckoutActions.removeWorktree",
  )((input, { projectCommands }) =>
    taskFolders
      .removeWorktree({
        cwd: input.cwd,
        path: input.path,
        force: input.force === true,
        projectCommands,
      })
      .pipe(
        Effect.catchTags({
          TaskFolderError: (cause) =>
            Effect.fail(
              new GitCommandError({
                operation: "TaskFolders.remove",
                command: "git worktree remove",
                cwd: input.cwd,
                detail: cause.detail,
              }),
            ),
        }),
        // No project-root refresh here: the client awaits vcs.refreshStatus right after, and a
        // second refresh would queue behind this one and reread an unchanged repository.
        // Subscribers of the removed checkout learn it is no longer a repository.
        Effect.tap(() =>
          status
            .refreshLocalStatus(input.path)
            .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach),
        ),
      ),
  );

  const initRepository: CheckoutActions["Service"]["initRepository"] = Effect.fn(
    "CheckoutActions.initRepository",
  )((input) => provisioning.initRepository(input).pipe(Effect.tap(() => refreshStatus(input.cwd))));

  const publishRepository: CheckoutActions["Service"]["publishRepository"] = Effect.fn(
    "CheckoutActions.publishRepository",
  )((input) =>
    git.withActionLease(input.cwd, repositories.publishRepository(input)).pipe(
      // A failed push still leaves the new remote added.
      Effect.ensuring(
        identities
          .resolve(input.cwd, { refresh: true })
          .pipe(Effect.ignore, Effect.andThen(refreshStatus(input.cwd))),
      ),
    ),
  );

  return CheckoutActions.of({
    pull,
    mutateIndex,
    commitStaged,
    runStackedAction,
    createPullRequest,
    preparePullRequestThread,
    createRef,
    switchRef,
    createWorktree,
    removeWorktree,
    initRepository,
    publishRepository,
  });
});

export const layer = Layer.effect(CheckoutActions, make);
