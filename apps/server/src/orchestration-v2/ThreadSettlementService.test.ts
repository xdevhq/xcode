import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AssistantId,
  EventId,
  ProjectId,
  HarnessInstanceId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type ServerSettings as ContractServerSettings,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    harnessInstanceId: HarnessInstanceId.make("codex"),
    modelSelection: { instanceId: HarnessInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeHarnessThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

const makeProject = (id: ProjectId, assistantId?: AssistantId): OrchestrationProjectShell => ({
  id,
  title: `Project ${id}`,
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: NOW,
  ...(assistantId === undefined ? {} : { assistantId }),
});

const appThread = (
  id: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    harnessInstanceId: HarnessInstanceId.make("codex"),
    modelSelection: { instanceId: HarnessInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeHarnessThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.subtract(DateTime.makeUnsafe(NOW), { days: 10 }),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
};

const createThread = (thread: OrchestrationV2AppThread) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    store.apply({
      type: "thread.created",
      id: EventId.make(`created:${thread.id}`),
      threadId: thread.id,
      occurredAt: thread.createdAt,
      payload: thread,
    }),
  );

/** Runs the first sweep over the stored threads and returns the threads it settled. */
const settledByFirstSweep = Effect.fn("test.settledByFirstSweep")(function* (options: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly settings: Partial<ContractServerSettings>;
}) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const candidatesRead = yield* Deferred.make<void>();
  const settled = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const layerDependencies = Layer.mergeAll(
    PendingSettleScripts.layer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Effect.succeed(options.projects),
    }),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      ...store,
      getSettlementCandidates: (threadId, readOptions) =>
        store
          .getSettlementCandidates(threadId, readOptions)
          .pipe(Effect.ensuring(Deferred.succeed(candidatesRead, undefined))),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamReactorEvents: () => Stream.never,
      dispatch: (command) =>
        command.type === "thread.auto-settle"
          ? Ref.update(settled, (threadIds) => [...threadIds, command.threadId]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            )
          : Effect.die(new Error(`Unexpected command: ${command.type}`)),
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      hasActiveSubprocess: () => Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
    Layer.mock(GitManager.GitManager)({}),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
    Layer.mock(PullRequestService.PullRequestService)({
      pollsChecks: () => false,
      subscribeMerges: Effect.succeed(Stream.never),
      subscribeRefreshes: Stream.never,
    }),
    ServerSettings.layerTest(options.settings),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(1)),
    ),
    FileSystem.layerNoop({}),
    Path.layer,
  );
  return yield* Effect.gen(function* () {
    const service = yield* ThreadSettlementService.make;
    yield* service.start();
    yield* Deferred.await(candidatesRead);
    yield* service.drain;
    return yield* Ref.get(settled);
  }).pipe(Effect.provide(layerDependencies));
});

const layerProjectionStoreSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

describe("assistant project settlement", () => {
  it.effect(
    "settles only opted-in projects, and never an agent Home, while environment settlement is disabled",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const agentProject = ProjectId.make("agent-project");
          const otherProject = ProjectId.make("other-project");
          const thread = appThread("project-opt-in");
          const home = appThread("agent-home", { projectId: agentProject });
          const chat = appThread("agent-chat", {
            projectId: agentProject,
            lineage: {
              rootThreadId: home.id,
              parentThreadId: home.id,
              relationshipToParent: "chat",
            },
          });
          yield* Effect.forEach(
            [thread, appThread("environment-off", { projectId: otherProject }), home, chat],
            createThread,
          );
          const settled = yield* settledByFirstSweep({
            projects: [
              makeProject(PROJECT_ID),
              makeProject(otherProject),
              makeProject(agentProject, AssistantId.make("agent")),
            ],
            settings: {
              sidebarAutoSettleAfterDays: null,
              sidebarAutoSettleOnMerge: false,
              projectSettingsOverrides: {
                [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 },
                [agentProject]: { sidebarAutoSettleAfterDays: 2 },
              },
            },
          });
          expect(settled.toSorted()).toEqual([thread.id, chat.id].toSorted());
        }).pipe(Effect.provide(layerProjectionStoreSql)),
      ),
  );

  it.effect.each([true, false])(
    "settles Home subagents by their own project idle rules through the stored parent (enabled=%s)",
    (enabled) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const agentProject = ProjectId.make("home-project");
          const disabledProject = ProjectId.make("disabled-project");
          const home = appThread("permanent-home", { projectId: agentProject });
          const normalParent = appThread("normal-parent", {
            autoSettleDisabledAt: DateTime.makeUnsafe(NOW),
          });
          const chat = appThread("home-chat", {
            projectId: agentProject,
            autoSettleDisabledAt: DateTime.makeUnsafe(NOW),
            lineage: {
              rootThreadId: home.id,
              parentThreadId: home.id,
              relationshipToParent: "chat",
            },
          });
          const child = (
            id: string,
            parent: OrchestrationV2AppThread,
            overrides: Partial<OrchestrationV2AppThread> = {},
          ) =>
            appThread(id, {
              lineage: {
                rootThreadId: parent.lineage.rootThreadId,
                parentThreadId: parent.id,
                relationshipToParent: "subagent",
              },
              ...overrides,
            });
          const old = child("old-home-child", home);
          yield* Effect.forEach(
            [
              home,
              normalParent,
              chat,
              old,
              child("recent-home-child", home, {
                projectId: agentProject,
                createdAt: DateTime.subtract(DateTime.makeUnsafe(NOW), { days: 1 }),
              }),
              child("normal-child", normalParent),
              child("nested-home-child", chat, { projectId: agentProject }),
              child("disabled-home-child", home, { projectId: disabledProject }),
              child("pinned-home-child", home, { pinnedAt: DateTime.makeUnsafe(NOW) }),
            ],
            createThread,
          );
          const closedChildren: ThreadId[] = [];
          for (const type of ["thread.deleted", "thread.archived", "thread.settled"] as const) {
            const parent = { ...home, id: ThreadId.make(type) };
            const closedChild = child(`child:${type}`, parent);
            yield* createThread(parent);
            yield* createThread(closedChild);
            yield* store.apply({
              type,
              id: EventId.make(`closed:${parent.id}`),
              threadId: parent.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: {
                ...parent,
                deletedAt: type === "thread.deleted" ? DateTime.makeUnsafe(NOW) : null,
                archivedAt: type === "thread.archived" ? DateTime.makeUnsafe(NOW) : null,
                settledOverride: type === "thread.settled" ? "settled" : null,
                settledAt: type === "thread.settled" ? DateTime.makeUnsafe(NOW) : null,
              },
            });
            closedChildren.push(closedChild.id);
          }
          const settled = yield* settledByFirstSweep({
            projects: [
              makeProject(PROJECT_ID),
              makeProject(agentProject, AssistantId.make("home-owner")),
              makeProject(disabledProject),
            ],
            settings: {
              sidebarAutoSettleAfterDays: null,
              sidebarAutoSettleOnMerge: false,
              projectSettingsOverrides: enabled
                ? {
                    [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 },
                    [agentProject]: { sidebarAutoSettleAfterDays: 2 },
                  }
                : {},
            },
          });
          expect(settled.toSorted()).toEqual(
            [...closedChildren, ...(enabled ? [old.id] : [])].toSorted(),
          );
        }).pipe(Effect.provide(layerProjectionStoreSql)),
      ),
  );
});
