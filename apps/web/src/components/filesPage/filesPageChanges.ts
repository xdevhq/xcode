import type { GitStatus } from "@pierre/trees";
import type {
  EnvironmentId,
  GitWorkingTreeFileStatus,
  ProjectAgentChangesThread,
  ProjectId,
} from "@xcode/contracts";
import { msg } from "gt-react";
import { useEffect, useRef } from "react";

import type { FileTreeRowBadge } from "~/components/files/FileBrowserPanel";
import type { MessageResolver } from "~/i18n/messages";
import { useThreadShells } from "~/state/entities";
import { projectAgentChanges } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";

export interface FilesPageGitFile {
  readonly path: string;
  readonly status: GitStatus;
  readonly insertions: number;
  readonly deletions: number;
}

export interface FilesPageChanges {
  readonly gitFiles: ReadonlyArray<FilesPageGitFile>;
  readonly gitStatuses: ReadonlyMap<string, GitStatus>;
  readonly agentThreads: ReadonlyArray<ProjectAgentChangesThread>;
  readonly rowBadges: ReadonlyMap<string, FileTreeRowBadge>;
  readonly agentChangesError: string | null;
  readonly branch: string | null;
  /** Changes when any of the workspace's threads starts or finishes a run. */
  readonly runKey: string;
  readonly refresh: () => void;
}

const TREE_STATUS: Record<GitWorkingTreeFileStatus, GitStatus> = {
  modified: "modified",
  added: "added",
  deleted: "deleted",
  renamed: "renamed",
  untracked: "untracked",
  conflicted: "modified",
};

const trimSlashes = (path: string) => path.replace(/[\\/]+$/, "");

/** Git reports paths from the repository root; the tree lists them from the project folder. */
export function workspaceRelativePath(
  repoRoot: string | undefined,
  cwd: string,
  path: string,
): string | null {
  if (repoRoot === undefined) return path;
  const root = trimSlashes(repoRoot);
  const folder = trimSlashes(cwd);
  if (root === folder) return path;
  if (folder.startsWith(`${root}/`)) {
    const prefix = `${folder.slice(root.length + 1)}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : null;
  }
  return null;
}

export function gitFilesForWorkspace(
  files: ReadonlyArray<{
    readonly path: string;
    readonly insertions: number;
    readonly deletions: number;
    readonly status?: GitWorkingTreeFileStatus;
  }>,
  repoRoot: string | undefined,
  cwd: string,
): ReadonlyArray<FilesPageGitFile> {
  return files.flatMap((file) => {
    const path = workspaceRelativePath(repoRoot, cwd, file.path);
    if (path === null) return [];
    return [
      {
        path,
        status: TREE_STATUS[file.status ?? "modified"],
        insertions: file.insertions,
        deletions: file.deletions,
      },
    ];
  });
}

export function agentRowBadges(
  threads: ReadonlyArray<ProjectAgentChangesThread>,
  resolve: MessageResolver,
): ReadonlyMap<string, FileTreeRowBadge> {
  const byPath = new Map<string, { titles: string[]; editing: boolean }>();
  for (const thread of threads) {
    const editing = new Set(thread.editingPaths);
    for (const file of thread.files) {
      const entry = byPath.get(file.path) ?? { titles: [], editing: false };
      entry.titles.push(thread.title);
      entry.editing ||= editing.has(file.path);
      byPath.set(file.path, entry);
    }
    for (const path of editing) {
      if (byPath.has(path)) continue;
      byPath.set(path, { titles: [thread.title], editing: true });
    }
  }
  return new Map(
    [...byPath].map(([path, entry]) => [
      path,
      {
        text: entry.editing
          ? resolve(msg("editing", { $context: "badge: an agent is changing this file now" }))
          : entry.titles.length > 1
            ? resolve(msg("{count} agents", { count: entry.titles.length }))
            : resolve(msg("agent", { $context: "badge: an agent changed this file" })),
        title: resolve(msg("Changed by {threads}", { threads: entry.titles.join(", ") })),
        color: "var(--primary)",
      },
    ]),
  );
}

/**
 * Re-reads agent changes when a thread of this project starts or finishes a run, instead of
 * polling: those are the moments its checkpoints change.
 */
function useProjectRunKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  const shells = useThreadShells();
  return shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        shell.projectId === projectId &&
        shell.worktreePath === null,
    )
    .map((shell) => `${shell.id}:${shell.latestRun?.runId ?? ""}:${shell.latestRun?.status ?? ""}`)
    .join("|");
}

export function useFilesPageChanges(
  target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly cwd: string;
  },
  resolve: MessageResolver,
): FilesPageChanges {
  const status = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId: target.environmentId, input: { cwd: target.cwd } }),
    resolve,
  );
  const runKey = useProjectRunKey(target.environmentId, target.projectId);
  const agentChanges = useEnvironmentQuery(
    projectAgentChanges({
      environmentId: target.environmentId,
      input: { cwd: target.cwd },
    }),
    resolve,
  );
  const refreshAgentChanges = agentChanges.refresh;
  const refreshStatus = status.refresh;
  const firstRunKeyRef = useRef(runKey);
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- re-reads server-side checkpoint and git state when a project thread's run starts or ends
  useEffect(() => {
    if (firstRunKeyRef.current === runKey) return;
    firstRunKeyRef.current = runKey;
    refreshAgentChanges();
    refreshStatus();
  }, [runKey, refreshAgentChanges, refreshStatus]);
  const workingTree = status.data?.workingTree;
  const gitFiles =
    workingTree === undefined
      ? []
      : gitFilesForWorkspace(workingTree.files, workingTree.rootPath, target.cwd);
  const agentThreads = agentChanges.data?.threads ?? [];
  return {
    gitFiles,
    gitStatuses: new Map(gitFiles.map((file) => [file.path, file.status])),
    agentThreads,
    rowBadges: agentRowBadges(agentThreads, resolve),
    agentChangesError: agentChanges.error,
    branch: status.data?.refName ?? null,
    runKey,
    refresh: refreshStatus,
  };
}
