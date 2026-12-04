import { assert, describe, it } from "@effect/vitest";
import {
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessSetupError,
  HarnessThreadId,
  ThreadId,
  type OrchestrationV2HarnessSession,
  type OrchestrationV2ThreadShell,
  type HarnessAuthState,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HarnessSessionManager from "../orchestration-v2/HarnessSessionManager.ts";
import { AcpHarnessCapabilitiesV2 } from "@xcode/harness-acp/server/adapter";
import type { HarnessInstance } from "@xcode/harness-core/server/driver";
import * as HarnessAuthService from "./HarnessAuthService.ts";
import * as HarnessInstanceRegistry from "./HarnessInstanceRegistry.ts";

const instanceId = HarnessInstanceId.make("antigravity-personal");
const otherInstanceId = HarnessInstanceId.make("antigravity-work");
const unsupportedInstanceId = HarnessInstanceId.make("codex");
const driverKind = HarnessDriverKind.make("antigravity");
const owner = "paired-client-owner";
const otherOwner = "paired-client-other";
const flowId = "test-sign-in-flow";
const callbackUrl = "http://127.0.0.1:48123/?state=test-state&code=test-code";
const now = "2026-09-02T00:00:00.000Z";
const idleAuthState: HarnessAuthState = {
  instanceId,
  phase: "idle",
  flowId: null,
  authorizationUrl: null,
  expiresAt: null,
  message: null,
};
const waitingAuthState: HarnessAuthState = {
  ...idleAuthState,
  phase: "waiting",
  flowId,
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state",
  expiresAt: "2026-09-02T00:05:00.000Z",
};

function makeInstance(input: {
  instanceId: HarnessInstanceId;
  enabled: boolean;
  auth?: HarnessAuthService.HarnessAuthController;
}): HarnessInstance {
  return {
    ...input,
    driverKind,
    displayName: undefined,
    continuationIdentity: { driverKind, continuationKey: input.instanceId },
    get snapshot(): never {
      throw new Error("Auth routing must not refresh the provider snapshot.");
    },
    get orchestrationAdapter(): never {
      throw new Error("Auth routing must not start an adapter session.");
    },
    get textGeneration(): never {
      throw new Error("Auth routing must not generate text.");
    },
  };
}

const nowUtc = DateTime.makeUnsafe(now);

function makeThread(
  thread: string,
  input: { readonly harnessInstanceId?: HarnessInstanceId; readonly active?: boolean } = {},
): OrchestrationV2ThreadShell {
  const shell: Pick<
    OrchestrationV2ThreadShell,
    "id" | "harnessInstanceId" | "activeHarnessThreadId"
  > = {
    id: ThreadId.make(thread),
    harnessInstanceId: input.harnessInstanceId ?? instanceId,
    activeHarnessThreadId: input.active === false ? null : HarnessThreadId.make(`${thread}:native`),
  };
  return shell as unknown as OrchestrationV2ThreadShell;
}

function makeSession(
  session: string,
  status: OrchestrationV2HarnessSession["status"] = "ready",
  harnessInstanceId = instanceId,
): OrchestrationV2HarnessSession {
  return {
    id: HarnessSessionId.make(session),
    driver: driverKind,
    harnessInstanceId,
    status,
    cwd: "/workspace",
    model: null,
    capabilities: AcpHarnessCapabilitiesV2,
    createdAt: nowUtc,
    updatedAt: nowUtc,
    lastError: null,
  };
}

function sessionThreads(list: ReadonlyArray<OrchestrationV2HarnessSession>) {
  return {
    threads: list.map((session) => makeThread(session.id)),
    sessions: new Map(list.map((session) => [ThreadId.make(session.id), [session]])),
  };
}

const makeHarness = Effect.fn("HarnessAuthService.test.makeHarness")(function* (
  input: {
    enabled?: boolean;
    threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    sessions?: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2HarnessSession>>;
    shellError?: boolean;
    stopError?: boolean;
    logoutError?: HarnessSetupError;
    sharedCredentials?: boolean;
    sharedBusy?: boolean;
    sharedBusyEffect?: Effect.Effect<boolean>;
    responds?: boolean;
    beforeLogout?: Effect.Effect<void>;
    beforeStop?: Effect.Effect<void>;
    beforeListSessions?: Effect.Effect<void>;
    onLookup?: Effect.Effect<void>;
    onListThreads?: (instances: HarnessInstance[]) => void;
  } = {},
) {
  const actions: string[] = [];
  const registryChanges = yield* PubSub.unbounded<void>();
  const threads = input.threads ?? [];
  const sessions = new Map(
    [...(input.sessions?.entries() ?? [])].map(([threadId, list]) => [threadId, [...list]]),
  );
  const released: string[] = [];
  const idle = idleAuthState;
  let state = idle;
  let flowOwner: string | undefined;
  let gateClosed = false;

  const checkOwner = Effect.fn("HarnessAuthService.test.checkOwner")(function* (
    ownerSessionId: string,
    requestedFlowId: string,
    operation: string,
  ) {
    if (ownerSessionId !== flowOwner || requestedFlowId !== state.flowId) {
      return yield* new HarnessSetupError({
        instanceId,
        operation,
        detail: "This sign-in belongs to another client or has expired.",
      });
    }
  });

  const auth: HarnessAuthService.HarnessAuthController = {
    ...(input.sharedCredentials
      ? { credentialBinding: { owner: "harness" as const, key: "shared" } }
      : {}),
    ...(input.responds
      ? {
          respond: Effect.fn(function* (ownerSessionId, request) {
            yield* checkOwner(ownerSessionId, request.flowId, "respond");
            actions.push(`respond:${request.response.type}`);
            return state;
          }),
        }
      : {}),
    start: Effect.fn(function* (ownerSessionId, stopSessions) {
      gateClosed = true;
      actions.push("close-gate");
      yield* stopSessions ?? Effect.void;
      flowOwner = ownerSessionId;
      state = waitingAuthState;
      actions.push("start-sign-in");
      return state;
    }),
    complete: Effect.fn(function* (ownerSessionId, request) {
      yield* checkOwner(ownerSessionId, request.flowId, "complete");
      if (request.callbackUrl !== callbackUrl) {
        return yield* new HarnessSetupError({
          instanceId,
          operation: "complete",
          detail: "The redirect URL does not match this sign-in.",
        });
      }
      state = { ...idle, flowId, phase: "succeeded" };
      return state;
    }),
    cancel: Effect.fn(function* (ownerSessionId, requestedFlowId) {
      yield* checkOwner(ownerSessionId, requestedFlowId, "cancel");
      state = { ...idle, flowId, phase: "cancelled" };
      return state;
    }),
    logout: Effect.fn(function* (stopSessions) {
      gateClosed = true;
      actions.push("close-gate");
      yield* stopSessions;
      if (input.logoutError) return yield* input.logoutError;
      yield* input.beforeLogout ?? Effect.void;
      actions.push("native-logout");
      state = idle;
      flowOwner = undefined;
      return state;
    }),
    subscribe: (ownerSessionId) =>
      Stream.fromEffect(Effect.sync(() => (ownerSessionId === flowOwner ? state : idle))),
    isLogoutPrompt: (text, hasAttachments) => !hasAttachments && text.trim() === "/logout",
  };
  const instances = [
    makeInstance({ instanceId, enabled: input.enabled ?? true, auth }),
    makeInstance({ instanceId: unsupportedInstanceId, enabled: true }),
    ...(input.sharedCredentials
      ? [
          makeInstance({
            instanceId: otherInstanceId,
            enabled: true,
            auth: {
              ...auth,
              isChangingCredentials:
                input.sharedBusyEffect ?? Effect.succeed(input.sharedBusy ?? false),
              invalidate: Effect.sync(() => {
                actions.push("invalidate-shared");
              }),
            },
          }),
        ]
      : []),
  ];
  const service = yield* HarnessAuthService.makeHarnessAuthService.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(HarnessInstanceRegistry.HarnessInstanceRegistry)({
          getInstance: (id) =>
            Effect.gen(function* () {
              const found = instances.find((instance) => instance.instanceId === id);
              yield* input.onLookup ?? Effect.void;
              return found;
            }),
          listInstances: Effect.succeed(instances),
          subscribeChanges: PubSub.subscribe(registryChanges),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () =>
            Effect.gen(function* () {
              assert.isTrue(gateClosed);
              actions.push("list-threads");
              input.onListThreads?.(instances);
              yield* input.beforeListSessions ?? Effect.void;
              return yield* input.shellError
                ? Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({
                      threadId: ThreadId.make("shell"),
                      cause: new Error("private database diagnostics"),
                    }),
                  )
                : Effect.succeed(threads.map((thread) => thread.id));
            }),
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              actions.push(`sessions:${threadId}`);
              return {
                harnessSessions: sessions.get(threadId) ?? [],
              } as never;
            }),
        }),
        Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({
          release: ({ harnessSessionId, reason }) =>
            Effect.gen(function* () {
              assert.isTrue(gateClosed);
              actions.push(`stop:${harnessSessionId}`);
              yield* input.beforeStop ?? Effect.void;
              if (input.stopError) {
                return yield* new HarnessSessionManager.HarnessSessionReleaseError({
                  harnessSessionId,
                  reason,
                  cause: new Error("private process diagnostics"),
                });
              }
              released.push(harnessSessionId);
              for (const [threadId, list] of sessions) {
                const remaining = list.filter((session) => session.id !== harnessSessionId);
                if (remaining.length === 0) sessions.delete(threadId);
                else sessions.set(threadId, remaining);
              }
            }),
        }),
      ),
    ),
  );
  return {
    service,
    actions,
    released,
    sessions,
    auth,
    addInstance: (instance: HarnessInstance) => instances.push(instance),
    replaceInstance: (replacement: HarnessInstance) => {
      const index = instances.findIndex(
        (instance) => instance.instanceId === replacement.instanceId,
      );
      assert.isAtLeast(index, 0);
      instances[index] = replacement;
    },
    replaceAuth: (next: HarnessAuthService.HarnessAuthController) => {
      instances[0] = makeInstance({ instanceId, enabled: input.enabled ?? true, auth: next });
    },
  };
});

const makeStreamingController = Effect.fn("HarnessAuthService.test.makeStreamingController")(
  function* (flowOwner: string) {
    const state = yield* SubscriptionRef.make(idleAuthState);
    const close = yield* Deferred.make<void>();
    const closedSubscriptions = yield* Queue.unbounded<string>();
    const unused = () => Effect.die("Unexpected auth operation in a subscription test.");
    const auth: HarnessAuthService.HarnessAuthController = {
      start: unused,
      complete: unused,
      cancel: unused,
      logout: unused,
      subscribe: (ownerSessionId) =>
        SubscriptionRef.changes(state).pipe(
          Stream.map((current) => (ownerSessionId === flowOwner ? current : idleAuthState)),
          Stream.interruptWhen(Deferred.await(close)),
          Stream.ensuring(Queue.offer(closedSubscriptions, ownerSessionId)),
        ),
    };
    return {
      auth,
      state,
      closedSubscriptions,
      close: Deferred.succeed(close, undefined),
    };
  },
);

const makeSubscriptionHarness = Effect.fn("HarnessAuthService.test.makeSubscriptionHarness")(
  function* (initial: HarnessInstance, replaceDuringFirstLookup?: HarnessInstance) {
    const changes = yield* PubSub.unbounded<void>();
    let current: HarnessInstance | undefined = initial;
    let pendingReplacement = replaceDuringFirstLookup;
    let subscribed = false;
    const service = yield* HarnessAuthService.makeHarnessAuthService.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(HarnessInstanceRegistry.HarnessInstanceRegistry)({
            subscribeChanges: Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(changes);
              subscribed = true;
              return subscription;
            }),
            getInstance: () =>
              Effect.gen(function* () {
                const instance = current;
                if (pendingReplacement) {
                  assert.isTrue(subscribed, "Registry changes must be subscribed before lookup.");
                  current = pendingReplacement;
                  pendingReplacement = undefined;
                  yield* PubSub.publish(changes, undefined);
                }
                return instance;
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(HarnessSessionManager.HarnessSessionManagerV2)({}),
        ),
      ),
    );
    return {
      service,
      replace: Effect.fn(function* (replacement: HarnessInstance | undefined) {
        current = replacement;
        yield* PubSub.publish(changes, undefined);
      }),
    };
  },
);

const observeAuth = Effect.fn("HarnessAuthService.test.observeAuth")(function* (
  stream: Stream.Stream<HarnessAuthState, HarnessSetupError>,
) {
  const states = yield* Queue.unbounded<HarnessAuthState>();
  const fiber = yield* stream.pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  return { states, fiber };
});

describe("HarnessAuthService", () => {
  it.effect(
    "stops sessions sharing credentials and invalidates their processes before logout",
    () =>
      Effect.gen(function* () {
        const { service, actions, sessions } = yield* makeHarness({
          sharedCredentials: true,
          ...sessionThreads([
            makeSession("target"),
            makeSession("shared", "ready", otherInstanceId),
            makeSession("unrelated", "ready", unsupportedInstanceId),
          ]),
        });
        yield* service.logout({ instanceId });
        assert.deepStrictEqual([...sessions.keys()], [ThreadId.make("unrelated")]);
        assert.isBelow(actions.indexOf("stop:shared"), actions.indexOf("invalidate-shared"));
        assert.isBelow(actions.indexOf("invalidate-shared"), actions.indexOf("native-logout"));
      }),
  );
  it.effect("rejects overlapping changes to a shared sign-in", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness({
        sharedCredentials: true,
        sharedBusy: true,
      });
      for (const task of [service.start({ instanceId }, owner), service.logout({ instanceId })]) {
        const error = yield* task.pipe(Effect.flip);
        assert.include(error.detail, "shared sign-in");
      }
      assert.deepStrictEqual(actions, []);
    }),
  );
  it.effect("routes typed interactions to the flow owner and rejects unsupported controllers", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness({ responds: true });
      yield* service.start({ instanceId }, owner);
      const request = {
        instanceId,
        flowId,
        interactionId: "consent",
        response: { type: "browser" as const, action: "accept" as const },
      };
      const rejected = yield* service.respond(request, otherOwner).pipe(Effect.flip);
      assert.strictEqual(rejected.operation, "respond");
      yield* service.respond(request, owner);
      assert.strictEqual(actions.at(-1), "respond:browser");
      const unsupported = yield* makeHarness();
      const error = yield* unsupported.service.respond(request, owner).pipe(Effect.flip);
      assert.include(error.detail, "does not accept");
    }),
  );

  it.effect("keeps sign-in state private and accepts the owner's redirect URL", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness();
      const waiting = yield* service.start({ instanceId }, owner);
      const ownerStates = yield* service
        .subscribe({ instanceId }, owner)
        .pipe(Stream.take(1), Stream.runCollect);
      const otherStates = yield* service
        .subscribe({ instanceId }, otherOwner)
        .pipe(Stream.take(1), Stream.runCollect);

      assert.deepStrictEqual(ownerStates, [waiting]);
      assert.strictEqual(otherStates[0]?.authorizationUrl, null);
      assert.strictEqual(otherStates[0]?.flowId, null);

      const otherError = yield* Effect.flip(
        service.complete({ instanceId, flowId, callbackUrl }, otherOwner),
      );
      assert.strictEqual(otherError.operation, "complete");
      const complete = yield* service.complete({ instanceId, flowId, callbackUrl }, owner);
      assert.strictEqual(complete.phase, "succeeded");
      assert.strictEqual(complete.authorizationUrl, null);
    }),
  );

  it.effect("lets only the flow owner cancel sign-in", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness();
      yield* service.start({ instanceId }, owner);
      const error = yield* Effect.flip(service.cancel({ instanceId, flowId }, otherOwner));
      assert.strictEqual(error.operation, "cancel");

      const cancelled = yield* service.cancel({ instanceId, flowId }, owner);
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.strictEqual(cancelled.authorizationUrl, null);
    }),
  );

  it.effect.each([
    { change: "enable", initialEnabled: false, closeBeforeReplacement: true },
    { change: "config", initialEnabled: true, closeBeforeReplacement: false },
  ])(
    "keeps private auth subscriptions current after an instance $change change",
    ({ initialEnabled, closeBeforeReplacement }) =>
      Effect.gen(function* () {
        const first = yield* makeStreamingController(owner);
        const replacement = yield* makeStreamingController(otherOwner);
        yield* SubscriptionRef.set(first.state, waitingAuthState);
        const { service, replace } = yield* makeSubscriptionHarness(
          makeInstance({ instanceId, enabled: initialEnabled, auth: first.auth }),
        );
        const firstClient = yield* observeAuth(service.subscribe({ instanceId }, owner));
        const secondClient = yield* observeAuth(service.subscribe({ instanceId }, otherOwner));
        assert.deepStrictEqual(yield* Queue.take(firstClient.states), waitingAuthState);
        assert.deepStrictEqual(yield* Queue.take(secondClient.states), idleAuthState);

        if (closeBeforeReplacement) {
          yield* first.close;
          const closed = yield* Queue.takeN(first.closedSubscriptions, 2);
          assert.deepStrictEqual(new Set(closed), new Set([owner, otherOwner]));
        }
        yield* replace(makeInstance({ instanceId, enabled: true, auth: replacement.auth }));
        assert.deepStrictEqual(yield* Queue.take(firstClient.states), idleAuthState);
        assert.deepStrictEqual(yield* Queue.take(secondClient.states), idleAuthState);
        if (!closeBeforeReplacement) {
          const closed = yield* Queue.takeN(first.closedSubscriptions, 2);
          assert.deepStrictEqual(new Set(closed), new Set([owner, otherOwner]));
        }

        const staleState: HarnessAuthState = { ...idleAuthState, phase: "cancelled" };
        yield* SubscriptionRef.set(first.state, staleState);
        const newWaiting: HarnessAuthState = {
          ...waitingAuthState,
          flowId: "replacement-flow",
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=replacement-state",
        };
        yield* SubscriptionRef.set(replacement.state, newWaiting);
        assert.deepStrictEqual(yield* Queue.take(firstClient.states), idleAuthState);
        assert.deepStrictEqual(yield* Queue.take(secondClient.states), newWaiting);
      }),
  );

  it.effect("does not miss a replacement during the first instance lookup", () =>
    Effect.gen(function* () {
      const first = yield* makeStreamingController(owner);
      const replacement = yield* makeStreamingController(owner);
      yield* SubscriptionRef.set(replacement.state, waitingAuthState);
      const { service } = yield* makeSubscriptionHarness(
        makeInstance({ instanceId, enabled: false, auth: first.auth }),
        makeInstance({ instanceId, enabled: true, auth: replacement.auth }),
      );

      const states = yield* service.subscribe({ instanceId }, owner).pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.take(1),
        Stream.runCollect,
      );

      assert.deepStrictEqual(states, [waitingAuthState]);
    }),
  );

  it.effect("ends the subscription with a setup error when the instance is removed", () =>
    Effect.gen(function* () {
      const controller = yield* makeStreamingController(owner);
      const { service, replace } = yield* makeSubscriptionHarness(
        makeInstance({ instanceId, enabled: true, auth: controller.auth }),
      );
      const { states, fiber } = yield* observeAuth(service.subscribe({ instanceId }, owner));
      assert.deepStrictEqual(yield* Queue.take(states), idleAuthState);

      yield* replace(undefined);
      const error = yield* Effect.flip(Fiber.join(fiber));

      assert.instanceOf(error, HarnessSetupError);
      assert.strictEqual(error.instanceId, instanceId);
      assert.strictEqual(error.operation, "subscribe");
      assert.include(error.detail, "no longer available");
      assert.strictEqual(yield* Queue.take(controller.closedSubscriptions), owner);
    }),
  );

  it.effect.each([
    { id: HarnessInstanceId.make("missing"), detail: "no longer available" },
    { id: unsupportedInstanceId, detail: "does not support sign-in" },
  ])("rejects setup for unavailable or unsupported instance $id", ({ id, detail }) =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness();
      const operations: Effect.Effect<
        HarnessAuthState | ReadonlyArray<HarnessAuthState>,
        HarnessSetupError
      >[] = [
        service.start({ instanceId: id }, owner),
        service.complete({ instanceId: id, flowId, callbackUrl }, owner),
        service.cancel({ instanceId: id, flowId }, owner),
        service.logout({ instanceId: id }),
        Stream.runCollect(service.subscribe({ instanceId: id }, owner)),
      ];
      for (const operation of operations) {
        const error = yield* Effect.flip(operation);
        assert.instanceOf(error, HarnessSetupError);
        assert.strictEqual(error.instanceId, id);
        assert.include(error.detail, detail);
      }
      assert.deepStrictEqual(actions, []);
    }),
  );

  it.effect("stops every live session on the instance before native logout", () =>
    Effect.gen(function* () {
      const { service, actions, released } = yield* makeHarness({
        threads: [
          makeThread("running"),
          makeThread("starting"),
          makeThread("idle", { active: false }),
          makeThread("other-instance", { harnessInstanceId: otherInstanceId }),
        ],
        sessions: new Map([
          [
            ThreadId.make("running"),
            [
              makeSession("running-session", "running"),
              makeSession("stopped-session", "stopped"),
              makeSession("errored-session", "error"),
              makeSession("foreign-session", "ready", otherInstanceId),
            ],
          ],
          [ThreadId.make("starting"), [makeSession("starting-session", "starting")]],
          [ThreadId.make("idle"), [makeSession("idle-session")]],
          [
            ThreadId.make("other-instance"),
            [makeSession("other-session", "ready", otherInstanceId)],
          ],
        ]),
      });
      const state = yield* service.logout({ instanceId });

      assert.strictEqual(state.phase, "idle");
      assert.deepStrictEqual(actions, [
        "close-gate",
        "list-threads",
        "sessions:running",
        "stop:running-session",
        "sessions:starting",
        "stop:starting-session",
        "sessions:idle",
        "stop:idle-session",
        "sessions:other-instance",
        "native-logout",
      ]);
      assert.deepStrictEqual(released, ["running-session", "starting-session", "idle-session"]);
    }),
  );

  it.effect(
    "releases a shared native session once after a thread's selected provider changes",
    () =>
      Effect.gen(function* () {
        const shared = makeSession("shared-native-session");
        const { service, released } = yield* makeHarness({
          threads: [
            makeThread("changed-selection", { harnessInstanceId: otherInstanceId }),
            makeThread("same-session"),
          ],
          sessions: new Map([
            [ThreadId.make("changed-selection"), [shared]],
            [ThreadId.make("same-session"), [shared]],
          ]),
        });

        yield* service.logout({ instanceId });

        assert.deepStrictEqual(released, [shared.id]);
      }),
  );

  it.effect("does not log out when the thread shell cannot be read", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness({ shellError: true });
      const error = yield* Effect.flip(service.logout({ instanceId }));

      assert.instanceOf(error, HarnessSetupError);
      assert.strictEqual(error.instanceId, instanceId);
      assert.strictEqual(error.operation, "stopSessions");
      assert.notInclude(error.detail, "private database diagnostics");
      assert.deepStrictEqual(actions, ["close-gate", "list-threads"]);
    }),
  );

  it.effect("refuses a chat sign-out that no person sent", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness({});
      const error = yield* Effect.flip(
        service.tryHandlePromptCommand({
          instanceId,
          text: "/logout",
          hasAttachments: false,
          sentByPerson: false,
        }),
      );

      assert.strictEqual(error.operation, "logout");
      assert.deepStrictEqual(actions, []);
      // Any other prompt still goes to the provider.
      assert.isFalse(
        yield* service.tryHandlePromptCommand({
          instanceId,
          text: "hello",
          hasAttachments: false,
          sentByPerson: false,
        }),
      );
    }),
  );

  it.effect("does not log out or consume the command when stopping a session fails", () =>
    Effect.gen(function* () {
      const { service, actions, released } = yield* makeHarness({
        threads: [makeThread("active")],
        sessions: new Map([[ThreadId.make("active"), [makeSession("active-session")]]]),
        stopError: true,
      });
      const error = yield* Effect.flip(
        service.tryHandlePromptCommand({
          instanceId,
          text: "/logout",
          hasAttachments: false,
          sentByPerson: true,
        }),
      );

      assert.instanceOf(error, HarnessSetupError);
      assert.strictEqual(error.operation, "stopSessions");
      assert.notInclude(error.detail, "private process diagnostics");
      assert.deepStrictEqual(released, []);
      assert.deepStrictEqual(actions, [
        "close-gate",
        "list-threads",
        "sessions:active",
        "stop:active-session",
      ]);
    }),
  );
});

it.effect("queued logout prompts resolve the current controller after provider replacement", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const lookup = yield* Deferred.make<void>();
    let observeLookup = false;
    const harness = yield* makeHarness({
      beforeLogout: Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      ),
      onLookup: Effect.suspend(() =>
        observeLookup ? Deferred.succeed(lookup, undefined).pipe(Effect.asVoid) : Effect.void,
      ),
    });
    const first = yield* harness.service.logout({ instanceId }).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    observeLookup = true;
    const queued = yield* harness.service
      .tryHandlePromptCommand({
        instanceId,
        text: "/logout",
        hasAttachments: false,
        sentByPerson: true,
      })
      .pipe(Effect.forkChild);
    yield* Deferred.await(lookup);
    let replacementLoggedOut = false;
    harness.replaceAuth({
      ...harness.auth,
      logout: (stopSessions) =>
        stopSessions.pipe(
          Effect.andThen(
            Effect.sync(() => {
              replacementLoggedOut = true;
              return idleAuthState;
            }),
          ),
        ),
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    assert.isTrue(yield* Fiber.join(queued));
    assert.isTrue(replacementLoggedOut);
    assert.strictEqual(harness.actions.filter((action) => action === "native-logout").length, 1);
  }),
);

it.effect.each(["start", "logout", "prompt"] as const)(
  "%s uses the same credential controller for shared exclusion and mutation during replacement",
  (action) =>
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const continueCheck = yield* Deferred.make<void>();
      const replacementPeerId = HarnessInstanceId.make("replacement-shared-peer");
      const harness = yield* makeHarness({
        sharedCredentials: true,
        sharedBusyEffect: Deferred.succeed(checked, undefined).pipe(
          Effect.andThen(Deferred.await(continueCheck)),
          Effect.as(false),
        ),
        ...sessionThreads([
          makeSession("old-shared", "ready", otherInstanceId),
          makeSession("replacement-shared", "ready", replacementPeerId),
        ]),
      });
      harness.addInstance(
        makeInstance({
          instanceId: replacementPeerId,
          enabled: true,
          auth: {
            ...harness.auth,
            credentialBinding: { owner: "harness", key: "replacement-binding" },
            isChangingCredentials: Effect.succeed(true),
            invalidate: Effect.die(
              "The unrelated replacement credential binding must stay intact.",
            ),
          },
        }),
      );
      const operation =
        action === "start"
          ? harness.service.start({ instanceId }, owner)
          : action === "logout"
            ? harness.service.logout({ instanceId })
            : harness.service.tryHandlePromptCommand({
                instanceId,
                text: "/logout",
                hasAttachments: false,
                sentByPerson: true,
              });
      const running = yield* operation.pipe(Effect.forkChild);
      yield* Deferred.await(checked);
      let replacementMutations = 0;
      harness.replaceAuth({
        ...harness.auth,
        credentialBinding: { owner: "harness", key: "replacement-binding" },
        start: () =>
          Effect.sync(() => {
            replacementMutations++;
            return waitingAuthState;
          }),
        logout: () =>
          Effect.sync(() => {
            replacementMutations++;
            return idleAuthState;
          }),
      });
      yield* Deferred.succeed(continueCheck, undefined);
      yield* Fiber.join(running);
      assert.equal(replacementMutations, 0);
      assert.include(harness.actions, action === "start" ? "start-sign-in" : "native-logout");
      assert.isFalse(harness.sessions.has(ThreadId.make("old-shared")));
      assert.isTrue(harness.sessions.has(ThreadId.make("replacement-shared")));
      const blocked = yield* Effect.flip(harness.service.logout({ instanceId }));
      assert.include(blocked.detail, "shared sign-in");
      assert.equal(replacementMutations, 0);
    }),
);

it.effect.each(["selection", "drain"] as const)(
  "preserves replacement peer sessions when credentials change during session %s",
  (phase) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const block = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(proceed)),
      );
      const harness = yield* makeHarness({
        sharedCredentials: true,
        ...sessionThreads([
          makeSession("target-draining"),
          makeSession("peer-replacement", "ready", otherInstanceId),
          makeSession("peer-persisted", "running", otherInstanceId),
        ]),
        ...(phase === "selection" ? { beforeListSessions: block } : { beforeStop: block }),
      });
      const logout = yield* harness.service.logout({ instanceId }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      harness.replaceInstance(
        makeInstance({
          instanceId: otherInstanceId,
          enabled: true,
          auth: {
            ...harness.auth,
            credentialBinding: { owner: "harness", key: "replacement-credentials" },
            invalidate: Effect.die("The replacement peer's credentials must not be invalidated."),
          },
        }),
      );
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(logout);
      assert.isTrue(harness.sessions.has(ThreadId.make("peer-replacement")));
      assert.notInclude(harness.actions, "stop:peer-replacement");
      assert.notInclude(harness.actions, "stop:peer-persisted");
      assert.isFalse(harness.sessions.has(ThreadId.make("target-draining")));
      assert.include(harness.actions, "native-logout");
    }),
);
