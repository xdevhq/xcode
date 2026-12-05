import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  HarnessDriverKind,
  HarnessInstanceId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2CheckpointFileSummary,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceAgentChanges from "./WorkspaceAgentChanges.ts";

const modelSelection = {
  instanceId: HarnessInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = HarnessDriverKind.make("codex");
const projectId = ProjectId.make("project:agent-changes");
const start = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const at = (seconds: number) => DateTime.add(start, { seconds });

// Fake absolute paths: realpath falls back to them, and repositories are whatever this says.
const repositoryRoots: Record<string, string> = {
  "/repo/app": "/repo",
  "/repo/app/vendor/lib": "/repo/app/vendor/lib",
  "/worktrees/feature": "/worktrees/feature",
};

const layerStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerTest = WorkspaceAgentChanges.layer.pipe(
  Layer.provideMerge(layerStore),
  Layer.provide(
    Layer.mock(KnownWorkspaces.KnownWorkspaces)({
      assertContains: (cwd) =>
        cwd === "/unknown"
          ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
          : Effect.void,
    }),
  ),
  Layer.provide(
    Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
      detect: ({ cwd }) =>
        Effect.succeed(
          repositoryRoots[cwd] === undefined
            ? null
            : ({
                kind: "git",
                repository: {
                  kind: "git",
                  rootPath: repositoryRoots[cwd],
                  metadataPath: null,
                  freshness: { source: "live-local", observedAt: start, expiresAt: null },
                },
              } as unknown as VcsDriverRegistry.VcsDriverHandle),
        ),
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

interface ThreadSeed {
  readonly id: string;
  readonly second: number;
  readonly worktreePath?: string | null;
  readonly archived?: boolean;
  /** Checkpoints of the root scope, oldest first, one run each. */
  readonly runs?: ReadonlyArray<ReadonlyArray<OrchestrationV2CheckpointFileSummary>>;
  readonly repository?: {
    readonly cwd: string;
    readonly files: OrchestrationV2CheckpointFileSummary[];
  };
  readonly running?: { readonly fileNames: ReadonlyArray<string> };
}

const file = (
  path: string,
  additions = 1,
  deletions = 0,
): OrchestrationV2CheckpointFileSummary => ({
  path,
  kind: "modified",
  additions,
  deletions,
});

const seedThread = Effect.fn("seedThread")(function* (seed: ThreadSeed) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(seed.id);
  const updatedAt = at(seed.second);
  const worktreePath = seed.worktreePath ?? null;
  const event = (name: string) => ({
    id: EventId.make(`event:${seed.id}:${name}`),
    threadId,
    occurredAt: updatedAt,
  });
  yield* store.apply({
    ...event("created"),
    type: "thread.created",
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: `Title ${seed.id}`,
      harnessInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      activeHarnessThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: updatedAt,
      updatedAt,
      archivedAt: seed.archived === true ? updatedAt : null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const rootScopeId = CheckpointScopeId.make(`scope:${seed.id}:root`);
  const scope = {
    threadId,
    runId: null,
    nodeId: NodeId.make(`node:${seed.id}:root`),
    parentScopeId: null,
    harnessThreadId: null,
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    createdAt: updatedAt,
  };
  yield* store.apply({
    ...event("scope"),
    type: "checkpoint-scope.created",
    payload: { ...scope, id: rootScopeId, kind: "root_run", cwd: worktreePath ?? "/repo/app" },
  });
  const checkpoint = (input: {
    readonly name: string;
    readonly scopeId: CheckpointScopeId;
    readonly ordinal: number;
    readonly files: ReadonlyArray<OrchestrationV2CheckpointFileSummary>;
  }) =>
    store.apply({
      ...event(`checkpoint:${input.name}`),
      type: "checkpoint.captured",
      payload: {
        id: CheckpointId.make(`checkpoint:${seed.id}:${input.name}`),
        threadId,
        scopeId: input.scopeId,
        runId: RunId.make(`run:${seed.id}:${input.ordinal}`),
        nodeId: scope.nodeId,
        parentCheckpointId: null,
        ordinalWithinScope: input.ordinal,
        appRunOrdinal: input.ordinal,
        ref: CheckpointRef.make(`refs/xcode/${seed.id}/${input.name}`),
        status: "ready",
        files: input.files,
        capturedAt: at(seed.second - 100 + input.ordinal),
      },
    });
  for (const [index, files] of (seed.runs ?? []).entries()) {
    yield* checkpoint({
      name: `root:${index + 1}`,
      scopeId: rootScopeId,
      ordinal: index + 1,
      files,
    });
  }
  if (seed.repository !== undefined) {
    const repositoryScopeId = CheckpointScopeId.make(`scope:${seed.id}:repository`);
    yield* store.apply({
      ...event("repository-scope"),
      type: "checkpoint-scope.created",
      payload: {
        ...scope,
        id: repositoryScopeId,
        parentScopeId: rootScopeId,
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
        cwd: seed.repository.cwd,
        repositoryPath: seed.repository.cwd,
      },
    });
    yield* checkpoint({
      name: "repository",
      scopeId: repositoryScopeId,
      ordinal: 1,
      files: seed.repository.files,
    });
  }
  if (seed.running !== undefined) {
    const runId = RunId.make(`run:${seed.id}:active`);
    const nodeId = NodeId.make(`node:${seed.id}:active`);
    yield* store.apply({
      ...event("run"),
      type: "run.created",
      runId,
      nodeId,
      driver,
      harnessInstanceId: modelSelection.instanceId,
      payload: {
        id: runId,
        threadId,
        ordinal: 99,
        harnessInstanceId: modelSelection.instanceId,
        modelSelection,
        harnessThreadId: null,
        userMessageId: MessageId.make(`message:${seed.id}:active`),
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "running",
        requestedAt: updatedAt,
        startedAt: updatedAt,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    for (const [index, fileName] of seed.running.fileNames.entries()) {
      yield* store.apply({
        ...event(`item:${index}`),
        type: "turn-item.updated",
        runId,
        nodeId,
        driver,
        payload: {
          id: TurnItemId.make(`item:${seed.id}:${index}`),
          threadId,
          runId,
          nodeId,
          harnessThreadId: null,
          harnessTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index + 1,
          status: "running",
          title: "Edit",
          startedAt: updatedAt,
          completedAt: null,
          updatedAt,
          type: "file_change",
          fileName,
        },
      });
    }
  }
});

const insertProject = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: projectId,
    title: "Agent changes",
    workspace_root: "/repo/app",
    scripts_json: "[]",
    created_at: DateTime.formatIso(start),
    updated_at: DateTime.formatIso(start),
  })}`;
});

it.layer(layerTest)("WorkspaceAgentChanges", (it) => {
  it.effect("lists changes of threads working in the folder, relative to it", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceAgentChanges.WorkspaceAgentChanges;
      yield* insertProject;
      yield* seedThread({
        id: "thread:local",
        second: 1000,
        runs: [
          // Checkpoint paths are relative to the repository root, above the project folder.
          [file("app/src/a.ts", 1), file("docs/outside.md", 5)],
          [file("app/src/a.ts", 3, 1), file("app/b.ts", 2)],
        ],
        repository: { cwd: "/repo/app/vendor/lib", files: [file("index.ts", 7)] },
        running: { fileNames: ["/repo/app/src/a.ts", "src/new.ts", "/elsewhere/x.ts"] },
      });
      yield* seedThread({
        id: "thread:other-worktree",
        second: 2000,
        worktreePath: "/worktrees/feature",
        runs: [[file("app/src/a.ts")]],
      });
      yield* seedThread({
        id: "thread:archived",
        second: 3000,
        archived: true,
        runs: [[file("app/x.ts")]],
      });
      yield* seedThread({ id: "thread:unchanged", second: 4000, runs: [[]] });
      yield* seedThread({ id: "thread:outside-only", second: 5000, runs: [[file("docs/a.md")]] });

      const result = yield* service.list({ cwd: "/repo/app" });

      assert.deepEqual(result, {
        truncated: false,
        threads: [
          {
            threadId: ThreadId.make("thread:local"),
            title: "Title thread:local",
            running: true,
            updatedAt: result.threads[0]!.updatedAt,
            files: [
              {
                path: "b.ts",
                kind: "modified",
                additions: 2,
                deletions: 0,
                runs: [{ runId: RunId.make("run:thread:local:2"), ordinal: 2 }],
              },
              {
                path: "src/a.ts",
                kind: "modified",
                additions: 4,
                deletions: 1,
                runs: [
                  { runId: RunId.make("run:thread:local:2"), ordinal: 2 },
                  { runId: RunId.make("run:thread:local:1"), ordinal: 1 },
                ],
              },
              {
                path: "vendor/lib/index.ts",
                kind: "modified",
                additions: 7,
                deletions: 0,
                runs: [{ runId: RunId.make("run:thread:local:1"), ordinal: 1 }],
              },
            ],
            editingPaths: ["src/new.ts", "src/a.ts"],
            filesTruncated: false,
          },
        ],
      });
      const unknown = yield* service.list({ cwd: "/unknown" }).pipe(Effect.flip);
      assert.instanceOf(unknown, KnownWorkspaces.UnknownWorkspaceError);
    }),
  );

  it.effect("caps threads and files", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceAgentChanges.WorkspaceAgentChanges;
      for (let index = 0; index < 21; index++) {
        yield* seedThread({
          id: `thread:cap:${String(index).padStart(2, "0")}`,
          second: 10_000 + index,
          worktreePath: "/worktrees/feature",
          runs: [
            index === 20
              ? Array.from({ length: 201 }, (_, file_) =>
                  file(`f${String(file_).padStart(3, "0")}.ts`),
                )
              : [file("one.ts")],
          ],
        });
      }

      const result = yield* service.list({ cwd: "/worktrees/feature" });

      assert.isTrue(result.truncated);
      assert.lengthOf(result.threads, 20);
      assert.strictEqual(result.threads[0]!.threadId, ThreadId.make("thread:cap:20"));
      assert.lengthOf(result.threads[0]!.files, 200);
      assert.isTrue(result.threads[0]!.filesTruncated);
      assert.isFalse(result.threads[1]!.filesTruncated);
      assert.isFalse(result.threads[1]!.running);
      assert.deepEqual(result.threads[1]!.editingPaths, []);
    }),
  );
});
