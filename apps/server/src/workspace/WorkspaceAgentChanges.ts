import type {
  ProjectAgentChangedFile,
  ProjectAgentChangesInput,
  ProjectAgentChangesResult,
} from "@xcode/contracts";
import { normalizeProjectPathForComparison } from "@xcode/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";

const THREAD_LIMIT = 20;
const FILE_LIMIT = 200;

export class WorkspaceAgentChangesError extends Schema.TaggedError<WorkspaceAgentChangesError>()(
  "WorkspaceAgentChangesError",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to read the agents' changes in this workspace.";
  }
}

export class WorkspaceAgentChanges extends Context.Service<
  WorkspaceAgentChanges,
  {
    /**
     * What recent threads working in `cwd` changed there, from their checkpoints. Threads in other
     * worktrees are left out: their files are not the ones in `cwd`.
     */
    readonly list: (
      input: ProjectAgentChangesInput,
    ) => Effect.Effect<
      ProjectAgentChangesResult,
      WorkspaceAgentChangesError | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("xcode/workspace/WorkspaceAgentChanges") {}

const make = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStoreV2.ProjectionStoreV2;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const realPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));

  // Checkpoint paths are relative to the scope's repository root, which may sit above `cwd`.
  const repositoryRoot = Effect.fn("WorkspaceAgentChanges.repositoryRoot")(function* (
    scopeCwd: string,
  ) {
    const handle = yield* vcsRegistry
      .detect({ cwd: scopeCwd })
      .pipe(Effect.orElseSucceed(() => null));
    return yield* realPath(handle?.repository.rootPath ?? scopeCwd);
  });

  const list: WorkspaceAgentChanges["Service"]["list"] = Effect.fn("WorkspaceAgentChanges.list")(
    function* (input) {
      yield* knownWorkspaces.assertContains(input.cwd);
      const rows = yield* projectionStore
        .getWorkspaceAgentChanges({
          cwd: input.cwd,
          threadLimit: THREAD_LIMIT,
          fileLimit: FILE_LIMIT,
        })
        .pipe(
          Effect.mapError((cause) => new WorkspaceAgentChangesError({ cwd: input.cwd, cause })),
        );
      const cwdKey = normalizeProjectPathForComparison(input.cwd);
      // The store matches paths loosely, so it can use its index.
      const threads = rows.threads.filter(
        (thread) => thread.cwd !== null && normalizeProjectPathForComparison(thread.cwd) === cwdKey,
      );
      const realCwd = yield* realPath(input.cwd);
      const scopeCwds = [
        ...new Set(rows.files.flatMap((file) => (file.scopeCwd === null ? [] : [file.scopeCwd]))),
      ];
      const roots = new Map(
        yield* Effect.forEach(
          scopeCwds,
          (scopeCwd) =>
            repositoryRoot(scopeCwd).pipe(Effect.map((root) => [scopeCwd, root] as const)),
          { concurrency: 4 },
        ),
      );
      const relativeToCwd = (absolutePath: string) => {
        const relative = path.relative(realCwd, absolutePath);
        if (
          relative === "" ||
          relative === ".." ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          return null;
        }
        return relative.split(path.sep).join("/");
      };

      const result: Array<ProjectAgentChangesResult["threads"][number]> = [];
      for (const thread of threads) {
        const threadFiles = rows.files.filter((file) => file.threadId === thread.threadId);
        const files: Array<ProjectAgentChangedFile> = [];
        const seen = new Set<string>();
        let filesTruncated = threadFiles.length > FILE_LIMIT;
        for (const file of threadFiles.slice(0, FILE_LIMIT)) {
          const root = file.scopeCwd === null ? undefined : roots.get(file.scopeCwd);
          if (root === undefined) continue;
          const relative = relativeToCwd(path.join(root, file.path));
          if (relative === null || seen.has(relative)) continue;
          seen.add(relative);
          files.push({
            path: relative,
            kind: file.kind,
            additions: file.additions,
            deletions: file.deletions,
            runs: file.runs,
          });
        }
        if (files.length === 0) {
          filesTruncated = false;
          continue;
        }
        // A running turn reports files as it writes them, by absolute path or relative to its cwd.
        const editingPaths = [
          ...new Set(
            rows.editing.flatMap((item) => {
              if (item.threadId !== thread.threadId) return [];
              const relative = relativeToCwd(
                path.isAbsolute(item.fileName) ? item.fileName : path.join(realCwd, item.fileName),
              );
              return relative === null ? [] : [relative];
            }),
          ),
        ].slice(0, FILE_LIMIT);
        result.push({
          threadId: thread.threadId,
          title: thread.title,
          running: thread.activeRunId !== null,
          updatedAt: thread.updatedAt,
          files,
          editingPaths,
          filesTruncated,
        });
      }
      return { threads: result, truncated: rows.moreThreads };
    },
  );

  return WorkspaceAgentChanges.of({ list });
});

export const layer = Layer.effect(WorkspaceAgentChanges, make);
