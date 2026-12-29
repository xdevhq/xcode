import {
  WS_METHODS,
  type EnvironmentId,
  type GitCommitStagedResult,
  type GitDiscoverRepositoriesResult,
  type GitIndexFingerprint,
  type GitIndexStatusResult,
  type GitHistoryResult,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { type M, msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { requestGuarded } from "../rpc/client.ts";
import { errorDisplayMessage } from "../errors/index.ts";
import {
  type AtomCommand,
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";
import { invalidateCachedVcsRefs } from "./vcsRefInvalidation.ts";
import type { RunVcsStackedActionInput } from "./vcsAction.ts";
import { vcsCommandScheduler } from "./vcsCommandScheduler.ts";

export interface SourceControlRepositoryTarget {
  readonly environmentId: EnvironmentId;
  readonly rootPath: string;
}

export function sourceControlRepositoryKey(target: SourceControlRepositoryTarget): string {
  return JSON.stringify([target.environmentId, target.rootPath]);
}

export function sameIndexFingerprint(
  left: GitIndexFingerprint,
  right: GitIndexFingerprint,
): boolean {
  return (
    left.rootPath === right.rootPath &&
    left.headCommit === right.headCommit &&
    left.headRef === right.headRef &&
    left.index === right.index &&
    left.worktree === right.worktree
  );
}

export interface SourceControlHistoryState {
  readonly target: SourceControlRepositoryTarget;
  readonly commits: GitHistoryResult["commits"];
  readonly nextCursor: string | null;
  readonly loading: boolean;
  readonly requestVersion: number;
  readonly stale: boolean;
}

export function createSourceControlHistoryState(
  target: SourceControlRepositoryTarget,
): SourceControlHistoryState {
  return { target, commits: [], nextCursor: null, loading: false, requestVersion: 0, stale: false };
}

export function beginSourceControlHistoryLoad(
  state: SourceControlHistoryState,
): SourceControlHistoryState {
  return {
    ...state,
    commits: state.stale ? [] : state.commits,
    loading: true,
    stale: false,
    requestVersion: state.requestVersion + 1,
  };
}

export function applySourceControlHistoryPage(
  state: SourceControlHistoryState,
  target: SourceControlRepositoryTarget,
  page: GitHistoryResult,
  requestVersion: number,
): SourceControlHistoryState {
  if (requestVersion !== state.requestVersion || !state.loading) return state;
  if (sourceControlRepositoryKey(state.target) !== sourceControlRepositoryKey(target)) return state;
  if (page.stale) return { ...state, loading: false, stale: true, nextCursor: null };
  const seen = new Set(state.commits.map((commit) => commit.sha));
  const commits = [...state.commits].slice(0, 500);
  for (const commit of page.commits) {
    if (commits.length >= 500) break;
    if (!seen.has(commit.sha)) {
      seen.add(commit.sha);
      commits.push(commit);
    }
  }
  return {
    ...state,
    commits,
    loading: false,
    stale: false,
    nextCursor: commits.length >= 500 ? null : page.nextCursor,
  };
}

export function disconnectSourceControlHistory(
  state: SourceControlHistoryState,
): SourceControlHistoryState {
  return {
    ...state,
    loading: false,
    stale: true,
    nextCursor: null,
    requestVersion: state.requestVersion + 1,
  };
}

/** Rows rendered per index group; the rest are summarized so huge worktrees stay cheap. */
export const SOURCE_CONTROL_VISIBLE_FILE_LIMIT = 300;
/** The backend accepts at most this many paths per stage/unstage request. */
const SOURCE_CONTROL_MUTATION_PATH_LIMIT = 500;
const SOURCE_CONTROL_HISTORY_PAGE_SIZE = 50;
/** Long enough to reopen a panel or sheet and find its commit draft and last result. */
const CHANGES_IDLE_TTL_MS = 5 * 60_000;

/** What went wrong, kept with the error so each client shows it in its own language. */
export interface SourceControlFailure {
  readonly fallback: string;
  readonly error?: unknown;
}

export const sourceControlFailureMessage = (failure: SourceControlFailure, resolve: M): string =>
  (failure.error === undefined ? null : errorDisplayMessage(failure.error, resolve)) ??
  resolve(failure.fallback);

export type SourceControlHistoryPageResult =
  | { readonly _tag: "Page"; readonly page: GitHistoryResult }
  | { readonly _tag: "Failed"; readonly failure: SourceControlFailure };

export interface SourceControlHistoryEntry {
  readonly history: SourceControlHistoryState;
  readonly failure: SourceControlFailure | null;
}

export interface SourceControlWorkspaceScope {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

// Not persisted: a selected root or loaded history is only trustworthy for the
// connection that produced it, and both are cheap to rebuild.
const selectedRoots = Atom.family((key: string) =>
  Atom.make<string | undefined>(undefined).pipe(
    Atom.keepAlive,
    Atom.withLabel(`source-control:selected-root:${key}`),
  ),
);

/** Repository root the user chose in a workspace. */
export const sourceControlSelectedRootAtom = (scope: SourceControlWorkspaceScope) =>
  selectedRoots(JSON.stringify([scope.environmentId, scope.workspaceRoot]));

const historyEntries = Atom.family((key: string) =>
  Atom.make<SourceControlHistoryEntry | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`source-control:history-entry:${key}`),
  ),
);

export const sourceControlHistoryAtom = (target: SourceControlRepositoryTarget) =>
  historyEntries(sourceControlRepositoryKey(target));

export async function loadSourceControlHistory(
  registry: AtomRegistry.AtomRegistry,
  target: SourceControlRepositoryTarget,
  mode: "reset" | "more",
  fetchPage: (cursor: string | undefined) => Promise<SourceControlHistoryPageResult>,
): Promise<void> {
  const entryAtom = sourceControlHistoryAtom(target);
  const current = registry.get(entryAtom)?.history ?? createSourceControlHistoryState(target);
  if (mode === "more" && (current.loading || current.stale || current.nextCursor === null)) return;
  const cursor = mode === "more" ? (current.nextCursor ?? undefined) : undefined;
  // A reset starts a new chain, but keeps counting versions so any page still in
  // flight from the old chain is rejected when it lands.
  const begun = beginSourceControlHistoryLoad(
    mode === "reset"
      ? { ...createSourceControlHistoryState(target), requestVersion: current.requestVersion }
      : current,
  );
  registry.set(entryAtom, { history: begun, failure: null });
  const result = await fetchPage(cursor);
  const latest = registry.get(entryAtom);
  if (latest === null || latest.history.requestVersion !== begun.requestVersion) return;
  registry.set(
    entryAtom,
    result._tag === "Page"
      ? {
          history: applySourceControlHistoryPage(
            latest.history,
            target,
            result.page,
            begun.requestVersion,
          ),
          failure: null,
        }
      : { history: disconnectSourceControlHistory(latest.history), failure: result.failure },
  );
}

/** Marks loaded history stale and drops any page still in flight from the lost connection. */
export function disconnectSourceControlHistoryEntry(
  registry: AtomRegistry.AtomRegistry,
  target: SourceControlRepositoryTarget,
): void {
  const entryAtom = sourceControlHistoryAtom(target);
  const current = registry.get(entryAtom);
  if (current === null) return;
  registry.set(entryAtom, {
    history: disconnectSourceControlHistory(current.history),
    failure: {
      fallback: msg("Disconnected from this environment. History reloads when it reconnects."),
    },
  });
}

export interface SourceControlChangesState {
  readonly message: string;
  readonly busy: boolean;
  readonly generating: boolean;
  readonly failure: SourceControlFailure | null;
  readonly lastCommit: GitCommitStagedResult | null;
  readonly pushRetry:
    | { readonly state: "idle" | "running" }
    | { readonly state: "failed"; readonly failure: SourceControlFailure };
}

const INITIAL_CHANGES: SourceControlChangesState = {
  message: "",
  busy: false,
  generating: false,
  failure: null,
  lastCommit: null,
  pushRetry: { state: "idle" },
};

const changesStates = Atom.family((key: string) =>
  Atom.make(INITIAL_CHANGES).pipe(
    Atom.setIdleTTL(CHANGES_IDLE_TTL_MS),
    Atom.withLabel(`source-control:changes:${key}`),
  ),
);

const revisions = Atom.family((key: string) =>
  Atom.make(0).pipe(Atom.withLabel(`source-control:revision:${key}`)),
);

export function createSourceControlWorkspaceAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const refresh = (target: SourceControlRepositoryTarget, registry: AtomRegistry.AtomRegistry) => {
    registry.update(revisions(sourceControlRepositoryKey(target)), (revision) => revision + 1);
  };
  const refreshTrigger = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly cwd: string };
  }) =>
    revisions(
      sourceControlRepositoryKey({
        environmentId: target.environmentId,
        rootPath: target.input.cwd,
      }),
    );
  const onSettled = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly expected: GitIndexFingerprint };
    },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() =>
      refresh(
        { environmentId: target.environmentId, rootPath: target.input.expected.rootPath },
        registry,
      ),
    ).pipe(
      Effect.andThen(
        invalidateCachedVcsRefs(registry, {
          environmentId: target.environmentId,
          cwd: target.input.expected.rootPath,
        }),
      ),
    );
  const concurrency = {
    mode: "serial" as const,
    key: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly expected: GitIndexFingerprint };
    }) =>
      sourceControlRepositoryKey({
        environmentId: target.environmentId,
        rootPath: target.input.expected.rootPath,
      }),
  };
  // A command, not a cached query: a page must reflect the repository after it was asked for.
  const readHistory = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:history",
    tag: WS_METHODS.gitHistory,
  });
  const mutateIndex = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:mutate-index",
    tag: WS_METHODS.gitMutateIndex,
    execute: (input) =>
      requestGuarded(WS_METHODS.gitMutateIndex, { ...input, cwd: input.expected.rootPath }),
    scheduler: vcsCommandScheduler,
    concurrency,
    onSettled,
  });
  // Not on the VCS scheduler: generation waits on a model and changes no repository state.
  const generateStagedCommitMessage = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:generate-staged-commit-message",
    tag: WS_METHODS.gitGenerateStagedCommitMessage,
  });
  const commitStaged = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:commit-staged",
    tag: WS_METHODS.gitCommitStaged,
    execute: (input) =>
      requestGuarded(WS_METHODS.gitCommitStaged, { ...input, cwd: input.expected.rootPath }),
    scheduler: vcsCommandScheduler,
    concurrency,
    onSettled,
  });

  const fetchHistoryPage =
    (registry: AtomRegistry.AtomRegistry, target: SourceControlRepositoryTarget) =>
    async (cursor: string | undefined): Promise<SourceControlHistoryPageResult> => {
      const result = await runAtomCommand(
        registry,
        readHistory,
        {
          environmentId: target.environmentId,
          input: {
            cwd: target.rootPath,
            limit: SOURCE_CONTROL_HISTORY_PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
          },
        },
        { reportFailure: false },
      );
      return result._tag === "Success"
        ? { _tag: "Page", page: result.value }
        : {
            _tag: "Failed",
            failure: { fallback: msg("Couldn't load history from this environment.") },
          };
    };

  const changesAtom = (target: SourceControlRepositoryTarget) =>
    changesStates(sourceControlRepositoryKey(target));
  const patchChanges = (
    registry: AtomRegistry.AtomRegistry,
    target: SourceControlRepositoryTarget,
    patch: Partial<SourceControlChangesState>,
  ) => registry.update(changesAtom(target), (state) => ({ ...state, ...patch }));
  /** A command the user stopped, or that a dropped connection cut off, reports nothing. */
  const failureOf = (
    result: AtomCommandResult<unknown, unknown>,
    fallback: string,
  ): SourceControlFailure | null =>
    result._tag === "Success" || isAtomCommandInterrupted(result)
      ? null
      : { fallback, error: squashAtomCommandFailure(result) };

  /**
   * Staging and committing one repository, for every client. Each action sends the fingerprint of
   * the status on screen, so the server refuses one made against files that have since changed.
   */
  const changes = {
    stateAtom: changesAtom,
    setMessage: (
      registry: AtomRegistry.AtomRegistry,
      target: SourceControlRepositoryTarget,
      message: string,
    ) => patchChanges(registry, target, { message }),
    mutate: async (
      registry: AtomRegistry.AtomRegistry,
      target: SourceControlRepositoryTarget,
      status: GitIndexStatusResult,
      action: "stage" | "unstage",
      paths: ReadonlyArray<string>,
    ): Promise<void> => {
      if (paths.length === 0 || registry.get(changesAtom(target)).busy) return;
      patchChanges(registry, target, { busy: true, failure: null });
      const result = await runAtomCommand(
        registry,
        mutateIndex,
        {
          environmentId: target.environmentId,
          input: { cwd: status.fingerprint.rootPath, expected: status.fingerprint, action, paths },
        },
        { reportFailure: false },
      );
      patchChanges(registry, target, {
        busy: false,
        failure: failureOf(
          result,
          action === "stage"
            ? msg("Couldn't stage those files.")
            : msg("Couldn't unstage those files."),
        ),
      });
    },
    commit: async (
      registry: AtomRegistry.AtomRegistry,
      target: SourceControlRepositoryTarget,
      status: GitIndexStatusResult,
    ): Promise<void> => {
      const { busy, message } = registry.get(changesAtom(target));
      if (busy || message.trim().length === 0) return;
      patchChanges(registry, target, {
        busy: true,
        failure: null,
        lastCommit: null,
        pushRetry: { state: "idle" },
      });
      const result = await runAtomCommand(
        registry,
        commitStaged,
        {
          environmentId: target.environmentId,
          input: {
            cwd: status.fingerprint.rootPath,
            expected: status.fingerprint,
            message: message.trim(),
          },
        },
        { reportFailure: false },
      );
      patchChanges(
        registry,
        target,
        result._tag === "Success"
          ? { busy: false, message: "", lastCommit: result.value }
          : { busy: false, failure: failureOf(result, msg("Couldn't commit staged changes.")) },
      );
    },
    generateMessage: async (
      registry: AtomRegistry.AtomRegistry,
      target: SourceControlRepositoryTarget,
      status: GitIndexStatusResult,
    ): Promise<void> => {
      const { busy, generating } = registry.get(changesAtom(target));
      if (busy || generating || status.staged.length === 0) return;
      patchChanges(registry, target, { generating: true, failure: null });
      const result = await runAtomCommand(
        registry,
        generateStagedCommitMessage,
        { environmentId: target.environmentId, input: { cwd: status.fingerprint.rootPath } },
        { reportFailure: false },
      );
      patchChanges(
        registry,
        target,
        result._tag === "Success"
          ? { generating: false, message: result.value.message }
          : {
              generating: false,
              failure: failureOf(result, msg("Couldn't generate a commit message.")),
            },
      );
    },
    /** Pushes the retained branch and commit, never whatever HEAD is checked out now. */
    retryPush: async (
      registry: AtomRegistry.AtomRegistry,
      target: SourceControlRepositoryTarget,
      push: AtomCommand<RunVcsStackedActionInput, unknown, unknown>,
      actionId: string,
    ): Promise<void> => {
      const { lastCommit, pushRetry } = registry.get(changesAtom(target));
      if (
        lastCommit === null ||
        pushRetry.state === "running" ||
        !commitOutcomePresentation(lastCommit).canRetryPush
      )
        return;
      patchChanges(registry, target, { pushRetry: { state: "running" } });
      const { branchRef, commitSha } = lastCommit;
      const result = await runAtomCommand(
        registry,
        push,
        { actionId, action: "push", reviewedPush: { branchRef, commitSha } },
        { reportFailure: false },
      );
      const failure = failureOf(result, msg("Push failed again."));
      // A newer commit took this one's place, along with its result line.
      registry.update(changesAtom(target), (state): SourceControlChangesState =>
        state.lastCommit?.commitSha !== commitSha
          ? state
          : {
              ...state,
              pushRetry: failure === null ? { state: "idle" } : { state: "failed", failure },
              lastCommit:
                result._tag === "Success"
                  ? { ...state.lastCommit, push: "succeeded", recovery: null }
                  : state.lastCommit,
            },
      );
    },
  };

  return {
    refresh,
    changes,
    loadHistory: (
      registry: AtomRegistry.AtomRegistry,
      target: SourceControlRepositoryTarget,
      mode: "reset" | "more",
    ) => loadSourceControlHistory(registry, target, mode, fetchHistoryPage(registry, target)),
    discoverRepositories: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:repositories",
      tag: WS_METHODS.gitDiscoverRepositories,
    }),
    indexStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:index-status",
      tag: WS_METHODS.gitIndexStatus,
      refreshTrigger,
    }),
    historyDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:history-diff",
      tag: WS_METHODS.gitHistoryDiff,
      refreshTrigger,
    }),
    mutateIndex,
  };
}

/**
 * The repository to show: the user's choice while discovery still reports it, otherwise
 * the outermost discovered root, which is the workspace's own repository when it has one.
 */
export function resolveSelectedRepositoryRoot(
  discovered: GitDiscoverRepositoriesResult | null,
  selected: string | undefined,
): string | null {
  if (discovered === null || discovered.repositories.length === 0) return null;
  if (
    selected !== undefined &&
    discovered.repositories.some((repository) => repository.rootPath === selected)
  ) {
    return selected;
  }
  let outermost = discovered.repositories[0]!.rootPath;
  for (const repository of discovered.repositories) {
    if (repository.rootPath.length < outermost.length) outermost = repository.rootPath;
  }
  return outermost;
}

/** The label for a nested repository, relative to the outermost discovered root. */
export function repositoryDisplayName(rootPath: string, outermostRoot: string | null): string {
  if (outermostRoot !== null && rootPath !== outermostRoot) {
    const prefix = outermostRoot.endsWith("/") ? outermostRoot : `${outermostRoot}/`;
    if (rootPath.startsWith(prefix)) return rootPath.slice(prefix.length);
  }
  const trimmed = rootPath.replace(/[\\/]+$/, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
}

/**
 * The workspace-relative path for a repository file, so it opens in the file tabs.
 * Null when the repository is outside the workspace the panel belongs to.
 */
export function workspaceRelativeRepositoryPath(
  workspaceRoot: string,
  rootPath: string,
  filePath: string,
): string | null {
  const workspace = workspaceRoot.replace(/[\\/]+$/, "");
  if (rootPath === workspace) return filePath;
  const prefix = `${workspace}/`;
  if (!rootPath.startsWith(prefix)) return null;
  return `${rootPath.slice(prefix.length)}/${filePath}`;
}

export function joinRepositoryPath(rootPath: string, filePath: string): string {
  return `${rootPath.replace(/[\\/]+$/, "")}/${filePath}`;
}

export type SourceControlIndexGroup = "staged" | "unstaged";

/** Paths for one stage/unstage request; the backend caps a request at 500 paths. */
export function indexMutationPaths(
  status: GitIndexStatusResult,
  group: SourceControlIndexGroup,
): ReadonlyArray<string> {
  return (group === "staged" ? status.staged : status.unstaged)
    .slice(0, SOURCE_CONTROL_MUTATION_PATH_LIMIT)
    .map((file) => file.path);
}

export type SourceControlCommitBlocker =
  | "loading"
  | "stale"
  | "nothing-staged"
  | "no-message"
  | "busy"
  | "no-permission"
  | "detached";

/**
 * Why a staged-only commit can't start. The server re-checks every one of these; the
 * client only avoids offering a commit it already knows will be refused.
 */
export function stagedCommitBlocker(input: {
  readonly status: GitIndexStatusResult | null;
  readonly statusStale: boolean;
  readonly message: string;
  readonly busy: boolean;
  readonly allowed: boolean;
}): SourceControlCommitBlocker | null {
  if (!input.allowed) return "no-permission";
  if (input.status === null) return "loading";
  if (input.statusStale) return "stale";
  if (input.busy) return "busy";
  if (input.status.fingerprint.headRef === null) return "detached";
  if (input.status.staged.length === 0) return "nothing-staged";
  if (input.message.trim().length === 0) return "no-message";
  return null;
}

export const COMMIT_BLOCKER_LABELS: Record<SourceControlCommitBlocker, string> = {
  loading: msg("Loading repository status…"),
  stale: msg("Refreshing changes…"),
  "nothing-staged": msg("Stage changes to commit them."),
  "no-message": msg("Write a commit message."),
  busy: msg("Another change to this repository is running."),
  "no-permission": msg("This connection can't change source control."),
  detached: msg("Check out a branch to commit. Detached HEAD commits aren't supported here."),
};

export interface CommitOutcomePresentation {
  readonly pushed: boolean;
  readonly pushFailed: boolean;
  /** The checkout left the committed branch while the commit ran. */
  readonly checkoutMoved: boolean;
  readonly canRetryPush: boolean;
}

/**
 * How a finished staged commit reads. A failed push is retried as a reviewed push of the
 * retained branch and commit, which the server checks at execution, so the retry stays
 * available whatever is checked out now.
 */
export function commitOutcomePresentation(
  result: GitCommitStagedResult,
): CommitOutcomePresentation {
  const pushFailed = result.push === "failed" || result.recovery === "push";
  return {
    pushed: result.push === "succeeded",
    pushFailed,
    checkoutMoved: result.headChanged,
    canRetryPush: pushFailed,
  };
}

export function shortBranchName(headRef: string | null): string | null {
  if (headRef === null) return null;
  return headRef.startsWith("refs/heads/") ? headRef.slice("refs/heads/".length) : headRef;
}

export interface HistoryGraphSegment {
  /** Lane at the top edge, or null when the segment starts at this row's node. */
  readonly from: number | null;
  /** Lane at the bottom edge, or null when the segment ends at this row's node. */
  readonly to: number | null;
}

export interface HistoryGraphRow {
  readonly sha: string;
  readonly lane: number;
  readonly segments: ReadonlyArray<HistoryGraphSegment>;
}

export interface HistoryGraph {
  readonly rows: ReadonlyArray<HistoryGraphRow>;
  readonly laneCount: number;
}

/**
 * Lane layout from parent edges, in the page order the server returned. Lanes are
 * never compacted, so a line that passes a row stays in its column; freed lanes are
 * reused by the next branch that needs one.
 */
export function buildHistoryGraph(
  commits: ReadonlyArray<{ readonly sha: string; readonly parents: ReadonlyArray<string> }>,
): HistoryGraph {
  const lanes: Array<string | null> = [];
  const rows: HistoryGraphRow[] = [];
  let laneCount = 0;
  const claimLane = (sha: string) => {
    const free = lanes.indexOf(null);
    if (free === -1) {
      lanes.push(sha);
      return lanes.length - 1;
    }
    lanes[free] = sha;
    return free;
  };

  for (const commit of commits) {
    const segments: HistoryGraphSegment[] = [];
    let lane = lanes.indexOf(commit.sha);
    for (let index = 0; index < lanes.length; index += 1) {
      const expected = lanes[index];
      if (expected === null || expected === undefined) continue;
      if (expected === commit.sha) {
        segments.push({ from: index, to: null });
        if (index !== lane) lanes[index] = null;
      } else {
        segments.push({ from: index, to: index });
      }
    }
    if (lane === -1) lane = claimLane(commit.sha);

    const [firstParent, ...otherParents] = commit.parents;
    lanes[lane] = firstParent ?? null;
    if (firstParent !== undefined) segments.push({ from: null, to: lane });
    for (const parent of otherParents) {
      const existing = lanes.indexOf(parent);
      segments.push({ from: null, to: existing === -1 ? claimLane(parent) : existing });
    }
    laneCount = Math.max(laneCount, lanes.length);
    rows.push({ sha: commit.sha, lane, segments });
  }
  return { rows, laneCount };
}
