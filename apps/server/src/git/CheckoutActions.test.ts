import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GitManagerError,
  HarnessDriverKind,
  HarnessInstanceId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@xcode/contracts";
import { ClaudeHarnessCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as HarnessAdapterRegistry from "../orchestration-v2/HarnessAdapterRegistry.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as CheckoutActions from "./CheckoutActions.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshed: string[] = [];
    const error = yield* CheckoutActions.runStackedActionStream(
      { actionId: "action", cwd: "/repo", action: "commit_push" },
      {
        git: { runStackedAction: () => Effect.fail(failure) },
        refreshStatus: (cwd) => Effect.sync(() => void refreshed.push(cwd)),
        beforeCheckout: Effect.void,
        onSuccess: () => Effect.void,
      },
    ).pipe(Stream.runDrain, Effect.flip);
    assert.deepEqual(error, failure);
    assert.deepEqual(refreshed, ["/repo"]);
  }),
);

it.effect("stopping a Git stream interrupts the push and refreshes after cleanup", () =>
  Effect.gen(function* () {
    const pushing = yield* Deferred.make<void>();
    const events: string[] = [];
    const push = Deferred.succeed(pushing, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Effect.sync(() => events.push("interrupted"))),
    );
    const fiber = yield* CheckoutActions.runStackedActionStream(
      { actionId: "action", cwd: "/repo", action: "commit_push" },
      {
        git: { runStackedAction: () => push },
        refreshStatus: (cwd) => Effect.sync(() => void events.push(cwd)),
        beforeCheckout: Effect.void,
        onSuccess: () => Effect.sync(() => void events.push("success")),
      },
    ).pipe(Stream.runDrain, Effect.forkChild);
    yield* Deferred.await(pushing);
    yield* Fiber.interrupt(fiber);
    assert.deepEqual(events, ["interrupted", "/repo"]);
  }),
);

const instanceId = HarnessInstanceId.make("claudeAgent");
const adapter: HarnessAdapter.HarnessAdapter["Service"] = {
  instanceId,
  driver: HarnessDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeHarnessCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No harness process needed"),
};

/** Real Git, threads and task folders; every status refresh is recorded, then fails. */
const layerCheckout = (refreshed: Array<string>) =>
  CheckoutActions.layer.pipe(
    Layer.provide(VcsProvisioningService.layer),
    Layer.provide(pullRequestServiceTestLayer({})),
    Layer.provide(
      Layer.effect(
        VcsStatusBroadcaster.VcsStatusBroadcaster,
        Effect.map(VcsStatusBroadcaster.VcsStatusBroadcaster, (real) =>
          VcsStatusBroadcaster.VcsStatusBroadcaster.of({
            ...real,
            refreshStatus: (cwd) =>
              Effect.sync(() => void refreshed.push(cwd)).pipe(
                Effect.andThen(
                  new GitManagerError({ operation: "refresh", cwd, detail: "refresh failed" }),
                ),
              ),
            refreshAfterCheckout: (cwd) => Effect.sync(() => void refreshed.push(cwd)),
          }),
        ),
      ).pipe(
        Layer.provide(
          VcsStatusBroadcaster.layer.pipe(
            Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
            Layer.provide(
              BackgroundPolicy.layer.pipe(
                Layer.provide(
                  Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make()),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    Layer.provide(
      Layer.effect(
        GitWorkflowService.GitWorkflowService,
        Effect.map(GitWorkflowService.GitWorkflowService, (real) =>
          GitWorkflowService.GitWorkflowService.of({
            ...real,
            worktreeOfBranch: (cwd, branch) => Effect.succeed(`${cwd}/../${branch}`),
            createPullRequest: (input) =>
              Effect.fail(
                new GitManagerError({ operation: "create", cwd: input.cwd, detail: "refused" }),
              ),
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "xcode-checkout-actions-",
        name: "checkout-actions",
        adapterRegistry: HarnessAdapterRegistry.layerFromAdapters([adapter]),
      }),
    ),
  );

const makeRepository = Effect.fn("makeRepository")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const cwd = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
  const run = (...args: ReadonlyArray<string>) =>
    git.execute({ operation: "test", cwd, args }).pipe(Effect.map(({ stdout }) => stdout.trim()));
  yield* run("init", "-b", "main");
  yield* run(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "first",
  );
  yield* run("branch", "topic");
  return { cwd, run };
});

const startWorkIn = Effect.fn("startWorkIn")(function* (workspaceRoot: string) {
  const projectId = ProjectId.make("project:busy");
  const threadId = ThreadId.make("thread:busy");
  const at = "2026-01-01T00:00:00.000Z";
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Busy",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("seed:thread"),
    threadId,
    projectId,
    title: "Working thread",
    modelSelection: { instanceId, model: "claude-test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("seed:run"),
    threadId,
    messageId: MessageId.make("seed:message"),
    text: "Work here.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

it.effect("a branch switch waits for the thread working in the checkout", () => {
  const refreshed: Array<string> = [];
  return Effect.gen(function* () {
    const actions = yield* CheckoutActions.CheckoutActions;
    const { cwd, run } = yield* makeRepository();
    yield* actions.switchRef({ cwd, refName: "topic" });
    assert.equal(yield* run("branch", "--show-current"), "topic");
    assert.deepEqual(refreshed, [cwd]);

    yield* startWorkIn(cwd);
    const refused = yield* Effect.flip(actions.switchRef({ cwd, refName: "main" }));
    assert.include(refused.message, "Working thread");
    assert.equal(yield* run("branch", "--show-current"), "topic");
    assert.deepEqual(refreshed, [cwd]);
  }).pipe(Effect.scoped, Effect.provide(layerCheckout(refreshed)));
});

it.effect("a failed status refresh leaves the change's own result alone", () => {
  const refreshed: Array<string> = [];
  return Effect.gen(function* () {
    const actions = yield* CheckoutActions.CheckoutActions;
    const { cwd, run } = yield* makeRepository();
    const created = yield* actions.createRef({ cwd, refName: "new-topic" });
    assert.equal(created.refName, "new-topic");
    assert.include(yield* run("branch", "--list", "new-topic"), "new-topic");

    // A branch in another worktree is pushed from there, so that is the status that changed.
    const refused = yield* Effect.flip(
      actions.createPullRequest({
        cwd,
        headBranch: "topic",
        projectId: ProjectId.make("project:any"),
        title: "Title",
        body: "",
      }),
    );
    assert.include(refused.message, "refused");
    yield* Effect.yieldNow;
    assert.deepEqual(refreshed, [cwd, `${cwd}/../topic`]);
  }).pipe(Effect.scoped, Effect.provide(layerCheckout(refreshed)));
});
