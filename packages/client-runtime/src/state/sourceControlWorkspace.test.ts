import { EnvironmentId, type GitHistoryResult, type GitIndexStatusResult } from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import { AtomRegistry } from "effect/reactivity";

import {
  applySourceControlHistoryPage,
  beginSourceControlHistoryLoad,
  buildHistoryGraph,
  commitOutcomePresentation,
  createSourceControlHistoryState,
  disconnectSourceControlHistory,
  disconnectSourceControlHistoryEntry,
  indexMutationPaths,
  loadSourceControlHistory,
  repositoryDisplayName,
  resolveSelectedRepositoryRoot,
  sameIndexFingerprint,
  sourceControlHistoryAtom,
  type SourceControlHistoryPageResult,
  sourceControlRepositoryKey,
  type SourceControlHistoryState,
  type SourceControlRepositoryTarget,
  stagedCommitBlocker,
  workspaceRelativeRepositoryPath,
} from "./sourceControlWorkspace.ts";

const target = { environmentId: EnvironmentId.make("environment"), rootPath: "/canonical/repo" };
const commit = (sha: string) => ({
  sha,
  parents: [],
  subject: sha,
  author: "A",
  authoredAt: "2026-10-21",
});
const page = (shas: string[], nextCursor: string | null = null): GitHistoryResult => ({
  commits: shas.map(commit),
  nextCursor,
  stale: false,
});

const applyPage = (
  state: SourceControlHistoryState,
  target: SourceControlRepositoryTarget,
  page: GitHistoryResult,
) => applySourceControlHistoryPage(state, target, page, state.requestVersion);

describe("source control workspace history", () => {
  it("isolates environment and repository selection while an old response arrives", () => {
    const state = beginSourceControlHistoryLoad(createSourceControlHistoryState(target));
    for (const other of [
      { ...target, environmentId: EnvironmentId.make("other") },
      { ...target, rootPath: "/other" },
    ]) {
      expect(sourceControlRepositoryKey(target)).not.toBe(sourceControlRepositoryKey(other));
      expect(applyPage(state, other, page(["old"]))).toBe(state);
    }
    expect(applyPage(state, target, page(["new"])).commits).toEqual([commit("new")]);
  });

  it("deduplicates overlapping pages and stops requesting history at the bound", () => {
    let state = beginSourceControlHistoryLoad(createSourceControlHistoryState(target));
    state = applyPage(state, target, page(["a", "b"], "cursor"));
    state = applyPage(beginSourceControlHistoryLoad(state), target, page(["b", "c"], "next"));
    expect(state.commits.map((entry) => entry.sha)).toEqual(["a", "b", "c"]);
    state = applyPage(
      beginSourceControlHistoryLoad(state),
      target,
      page(
        Array.from({ length: 600 }, (_, i) => String(i)),
        "more",
      ),
    );
    expect(state.commits).toHaveLength(500);
    expect(state.nextCursor).toBeNull();
    state = applyPage(beginSourceControlHistoryLoad(state), target, page(["overflow"], "more"));
    expect(state.commits).toHaveLength(500);
    expect(state.nextCursor).toBeNull();
  });

  it("invalidates a stale cursor and replaces the old chain on reload", () => {
    let state = applyPage(
      beginSourceControlHistoryLoad(createSourceControlHistoryState(target)),
      target,
      page(["old"], "cursor"),
    );
    state = applyPage(beginSourceControlHistoryLoad(state), target, {
      commits: [],
      nextCursor: null,
      stale: true,
    });
    expect(state).toMatchObject({ stale: true, loading: false, nextCursor: null });
    state = applyPage(beginSourceControlHistoryLoad(state), target, page(["new"]));
    expect(state.commits).toEqual([commit("new")]);
    expect(state.stale).toBe(false);
  });

  it("rejects a response after disconnect and reloads from a new chain", () => {
    const pending = beginSourceControlHistoryLoad(createSourceControlHistoryState(target));
    const disconnected = disconnectSourceControlHistory(pending);
    expect(applyPage(disconnected, target, page(["late"]))).toBe(disconnected);
    expect(disconnected).toMatchObject({ stale: true, loading: false, nextCursor: null });
  });

  it("rejects a response from before disconnect after a replacement load starts", () => {
    const pending = beginSourceControlHistoryLoad(createSourceControlHistoryState(target));
    const replacement = beginSourceControlHistoryLoad(disconnectSourceControlHistory(pending));
    expect(
      applySourceControlHistoryPage(replacement, target, page(["late"]), pending.requestVersion),
    ).toBe(replacement);
    expect(
      applySourceControlHistoryPage(replacement, target, page(["new"]), replacement.requestVersion)
        .commits,
    ).toEqual([commit("new")]);
  });

  it("compares every part of the exact reviewed index fingerprint", () => {
    const fingerprint = {
      rootPath: target.rootPath,
      headCommit: "head",
      headRef: "refs/heads/main",
      index: "index",
      worktree: "worktree",
    };
    expect(sameIndexFingerprint(fingerprint, { ...fingerprint })).toBe(true);
    for (const changed of [
      { ...fingerprint, rootPath: "/other" },
      { ...fingerprint, headCommit: null },
      { ...fingerprint, headRef: "refs/heads/other" },
      { ...fingerprint, index: "changed" },
      { ...fingerprint, worktree: "changed" },
    ])
      expect(sameIndexFingerprint(fingerprint, changed)).toBe(false);
  });
});

const ENVIRONMENT = EnvironmentId.make("environment-a");
const OTHER_ENVIRONMENT = EnvironmentId.make("environment-b");
const ROOT = "/work/app";

function commitWithParents(sha: string, parents: ReadonlyArray<string> = []) {
  return {
    sha,
    parents: [...parents],
    subject: sha,
    author: "A",
    authoredAt: "2026-10-21T00:00:00Z",
  };
}

function resultPage(
  commits: GitHistoryResult["commits"],
  nextCursor: string | null,
  stale = false,
): SourceControlHistoryPageResult {
  return { _tag: "Page", page: { commits, nextCursor, stale } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function setup() {
  const registry = AtomRegistry.make();
  return {
    registry,
    load: (
      target: SourceControlRepositoryTarget,
      mode: "reset" | "more",
      fetchPage: (cursor: string | undefined) => Promise<SourceControlHistoryPageResult>,
    ) => loadSourceControlHistory(registry, target, mode, fetchPage),
    historyOf: (environmentId = ENVIRONMENT) =>
      registry.get(sourceControlHistoryAtom({ environmentId, rootPath: ROOT })),
  };
}

const status = (overrides: Partial<GitIndexStatusResult> = {}): GitIndexStatusResult => ({
  fingerprint: {
    rootPath: ROOT,
    headCommit: "abc",
    headRef: "refs/heads/main",
    index: "index-1",
    worktree: "worktree-1",
  },
  staged: [{ path: "src/a.ts", status: "M" }],
  unstaged: [],
  ...overrides,
});

describe("source control history", () => {
  it("pages through history and stops at the cursor end", async () => {
    const { load, historyOf } = setup();
    const target = { environmentId: ENVIRONMENT, rootPath: ROOT };
    const cursors: Array<string | undefined> = [];
    const fetchPage = async (cursor: string | undefined) => {
      cursors.push(cursor);
      return cursor === undefined
        ? resultPage([commitWithParents("c3", ["c2"]), commitWithParents("c2", ["c1"])], "after-c2")
        : resultPage([commitWithParents("c2", ["c1"]), commitWithParents("c1")], null);
    };

    await load(target, "reset", fetchPage);
    await load(target, "more", fetchPage);
    await load(target, "more", fetchPage);

    expect(cursors).toEqual([undefined, "after-c2"]);
    expect(historyOf()?.history.commits.map((entry) => entry.sha)).toEqual(["c3", "c2", "c1"]);
    expect(historyOf()?.history.nextCursor).toBeNull();
  });

  it("drops a page that lands after a reload started a new chain", async () => {
    const { load, historyOf } = setup();
    const target = { environmentId: ENVIRONMENT, rootPath: ROOT };
    const slow = deferred<SourceControlHistoryPageResult>();

    const first = load(target, "reset", () => slow.promise);
    await load(target, "reset", async () => resultPage([commitWithParents("new")], null));
    slow.resolve(resultPage([commitWithParents("old")], "old-cursor"));
    await first;

    expect(historyOf()?.history.commits.map((entry) => entry.sha)).toEqual(["new"]);
    expect(historyOf()?.history.nextCursor).toBeNull();
  });

  it("marks a stale cursor chain unusable until the first page is reloaded", async () => {
    const { load, historyOf } = setup();
    const target = { environmentId: ENVIRONMENT, rootPath: ROOT };
    await load(target, "reset", async () =>
      resultPage([commitWithParents("c2", ["c1"])], "after-c2"),
    );
    await load(target, "more", async () => resultPage([], null, true));

    expect(historyOf()?.history.stale).toBe(true);
    let requested = false;
    await load(target, "more", async () => {
      requested = true;
      return resultPage([], null);
    });
    expect(requested).toBe(false);

    await load(target, "reset", async () => resultPage([commitWithParents("c9")], null));
    expect(historyOf()?.history).toMatchObject({ stale: false, loading: false });
    expect(historyOf()?.history.commits.map((entry) => entry.sha)).toEqual(["c9"]);
  });

  it("keeps a failed load recoverable and scopes history per environment", async () => {
    const { load, historyOf } = setup();
    await load({ environmentId: ENVIRONMENT, rootPath: ROOT }, "reset", async () => ({
      _tag: "Failed",
      failure: { fallback: "Disconnected" },
    }));
    await load({ environmentId: OTHER_ENVIRONMENT, rootPath: ROOT }, "reset", async () =>
      resultPage([commitWithParents("remote")], null),
    );

    expect(historyOf()).toMatchObject({ failure: { fallback: "Disconnected" } });
    expect(historyOf()?.history).toMatchObject({ stale: true, nextCursor: null, loading: false });
    expect(historyOf(OTHER_ENVIRONMENT)?.history.commits.map((entry) => entry.sha)).toEqual([
      "remote",
    ]);
  });

  it("drops a page from a lost connection and keeps the old chain marked stale", async () => {
    const { registry, load, historyOf } = setup();
    const target = { environmentId: ENVIRONMENT, rootPath: ROOT };
    await load(target, "reset", async () =>
      resultPage([commitWithParents("c2", ["c1"])], "after-c2"),
    );
    const slow = deferred<SourceControlHistoryPageResult>();
    const more = load(target, "more", () => slow.promise);

    disconnectSourceControlHistoryEntry(registry, target);
    slow.resolve(resultPage([commitWithParents("c1")], "after-c1"));
    await more;

    expect(historyOf()?.history).toMatchObject({ stale: true, loading: false, nextCursor: null });
    expect(historyOf()?.history.commits.map((entry) => entry.sha)).toEqual(["c2"]);
    expect(historyOf()?.failure?.fallback).toMatch(/Disconnected/);

    await load(target, "reset", async () => resultPage([commitWithParents("c3", ["c2"])], null));
    expect(historyOf()).toMatchObject({ failure: null });
    expect(historyOf()?.history.commits.map((entry) => entry.sha)).toEqual(["c3"]);
  });
});

describe("repository selection", () => {
  const discovered = {
    repositories: [{ rootPath: "/work/app/vendor/lib" }, { rootPath: "/work/app" }],
    truncated: false,
  };

  it("defaults to the outermost repository and honors a still-discovered choice", () => {
    expect(resolveSelectedRepositoryRoot(discovered, undefined)).toBe("/work/app");
    expect(resolveSelectedRepositoryRoot(discovered, "/work/app/vendor/lib")).toBe(
      "/work/app/vendor/lib",
    );
    expect(resolveSelectedRepositoryRoot(discovered, "/work/removed")).toBe("/work/app");
    expect(resolveSelectedRepositoryRoot({ repositories: [], truncated: false }, undefined)).toBe(
      null,
    );
  });

  it("names nested repositories relative to the workspace repository", () => {
    expect(repositoryDisplayName("/work/app/vendor/lib", "/work/app")).toBe("vendor/lib");
    expect(repositoryDisplayName("/work/app", "/work/app")).toBe("app");
  });

  it("maps repository files to workspace tabs only inside the workspace", () => {
    expect(workspaceRelativeRepositoryPath("/work/app", "/work/app", "src/a.ts")).toBe("src/a.ts");
    expect(workspaceRelativeRepositoryPath("/work/app/", "/work/app/vendor/lib", "x.ts")).toBe(
      "vendor/lib/x.ts",
    );
    expect(workspaceRelativeRepositoryPath("/work/app", "/work/application", "x.ts")).toBeNull();
  });
});

describe("index actions", () => {
  it("caps a bulk stage at the backend's per-request path limit", () => {
    const unstaged = Array.from({ length: 501 }, (_, index) => ({
      path: `file-${index}.ts`,
      status: "M",
    }));
    expect(indexMutationPaths(status({ unstaged }), "unstaged")).toHaveLength(500);
  });

  it("only offers a staged commit for a settled, attached, permitted repository", () => {
    const ready = {
      status: status(),
      statusStale: false,
      message: "fix",
      busy: false,
      allowed: true,
    };
    expect(stagedCommitBlocker(ready)).toBeNull();
    expect(stagedCommitBlocker({ ...ready, statusStale: true })).toBe("stale");
    expect(stagedCommitBlocker({ ...ready, allowed: false })).toBe("no-permission");
    expect(stagedCommitBlocker({ ...ready, busy: true })).toBe("busy");
    expect(stagedCommitBlocker({ ...ready, message: "  " })).toBe("no-message");
    expect(stagedCommitBlocker({ ...ready, status: status({ staged: [] }) })).toBe(
      "nothing-staged",
    );
    expect(
      stagedCommitBlocker({
        ...ready,
        status: status({ fingerprint: { ...status().fingerprint, headRef: null } }),
      }),
    ).toBe("detached");
  });
});

describe("staged commit outcome", () => {
  const committed = {
    commitSha: "abcdef1234",
    branchRef: "refs/heads/main",
    headChanged: false,
    push: "failed" as const,
    recovery: "push" as const,
  };

  it("keeps a commit whose push failed and offers pushing that branch again", () => {
    expect(commitOutcomePresentation(committed)).toEqual({
      pushed: false,
      pushFailed: true,
      checkoutMoved: false,
      canRetryPush: true,
    });
  });

  it("still offers the reviewed retry after the checkout moved, and none once pushed", () => {
    expect(commitOutcomePresentation({ ...committed, headChanged: true })).toMatchObject({
      checkoutMoved: true,
      canRetryPush: true,
    });
    expect(
      commitOutcomePresentation({ ...committed, push: "succeeded", recovery: null }),
    ).toMatchObject({ pushed: true, pushFailed: false, canRetryPush: false });
  });
});

describe("history graph", () => {
  it("draws a merge as two parent lanes that rejoin", () => {
    const graph = buildHistoryGraph([
      commitWithParents("m", ["a", "b"]),
      commitWithParents("b", ["base"]),
      commitWithParents("a", ["base"]),
      commitWithParents("base"),
    ]);
    expect(graph.rows.map((row) => row.lane)).toEqual([0, 1, 0, 0]);
    expect(graph.laneCount).toBe(2);
    expect(graph.rows[0]!.segments).toEqual([
      { from: null, to: 0 },
      { from: null, to: 1 },
    ]);
    // Both branches expect the base commit; the second lane closes into the first.
    expect(graph.rows[3]!.segments).toEqual([
      { from: 0, to: null },
      { from: 1, to: null },
    ]);
  });

  it("keeps passing lanes straight and ends a root commit's line", () => {
    const graph = buildHistoryGraph([
      commitWithParents("x", ["y"]),
      commitWithParents("z"),
      commitWithParents("y"),
    ]);
    expect(graph.rows[1]).toEqual({
      sha: "z",
      lane: 1,
      segments: [{ from: 0, to: 0 }],
    });
    expect(graph.rows[2]!.segments).toEqual([{ from: 0, to: null }]);
  });
});
