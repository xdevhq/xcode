import { expect } from "@effect/vitest";
import type { EnvironmentId } from "@xcode/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import type { PreparedConnection } from "../../src/connection/model.ts";
import * as Persistence from "../../src/platform/persistence.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  executeConnectedEnvironmentHttpRequest,
} from "../../src/state/environmentHttpAuth.ts";
import type { FakeHost } from "../FakeHost.ts";
import { Client, doStep, expectStep } from "./Actors.ts";
import { createStoryStore, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

const SESSION_PATH = "/api/auth/session";

type SessionRequest = "connected" | "detached";

const httpAuthStore = createStoryStore(() => ({
  capturedPrepared: new Map<EnvironmentId, PreparedConnection>(),
  pendingCalls: new Map<string, Fiber.Fiber<Exit.Exit<unknown, unknown>>>(),
  descriptorBaselines: new Map<EnvironmentId, number>(),
  registryLock: undefined as { readonly release: Effect.Effect<void> } | undefined,
  lastOutcome: undefined as Exit.Exit<unknown, unknown> | undefined,
}));

type HttpAuthContext = ReturnType<typeof httpAuthStore.get>;
type StepFn<E = never> = (
  state: ClientStoryState,
  ctx: HttpAuthContext,
) => Effect.Effect<void, E, Scope.Scope> | void;

const step = <E = never>(label: string, fn: StepFn<E>): StoryStep =>
  doStep(label, (state) => fn(state, httpAuthStore.get(state)));
const check = <E = never>(label: string, fn: StepFn<E>): StoryStep =>
  expectStep(label, (state) => fn(state, httpAuthStore.get(state)));

const descriptorCount = (fakeHost: FakeHost) =>
  fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/xcode/environment").length;

const SESSION_REQUEST = { method: "GET", timeoutMs: 1_000, group: "auth" } as const;

/** Reads the session over the supervised connection, or over one captured earlier. */
const requestSession = Effect.fn("HttpAuthStory.requestSession")(function* (
  state: ClientStoryState,
  ctx: HttpAuthContext,
  host: HostRef,
  kind: SessionRequest,
) {
  if (kind === "connected") {
    return yield* state.registry().run(
      host.environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...SESSION_REQUEST,
        url: (urls) => urls.session(),
        request: ({ client, headers }) => client.session({ headers }),
      }),
    );
  }
  const prepared =
    ctx.capturedPrepared.get(host.environmentId) ??
    (yield* state.currentPrepared(host.environmentId));
  if (prepared === undefined) throw new Error(`No currentPrepared for '${host.environmentId}'`);
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...SESSION_REQUEST,
    prepared,
    url: (urls) => urls.session(),
    request: ({ client, headers }) => client.session({ headers }),
  });
});

const sessionOutcome = (
  state: ClientStoryState,
  ctx: HttpAuthContext,
  host: HostRef,
  kind: SessionRequest,
): Effect.Effect<Exit.Exit<unknown, unknown>> =>
  requestSession(state, ctx, host, kind).pipe(Effect.provide(state.runtimeContext()), Effect.exit);

export const HttpAuth = {
  /** Answers session reads with `status`; null restores the host's own answer. */
  respondToSession: (host: HostRef, status: number | null): StoryStep =>
    step(`host ${host.environmentId} session -> ${status ?? "default"}`, (state) => {
      state
        .host(host)
        .setHttpHandler(
          SESSION_PATH,
          status === null
            ? undefined
            : () => Effect.succeed(Response.json({ message: "boom" }, { status })),
        );
    }),

  fetchSession: (host: HostRef, kind: SessionRequest = "connected"): StoryStep =>
    step(`fetch ${kind} session on ${host.environmentId}`, (state, ctx) =>
      Effect.map(sessionOutcome(state, ctx, host, kind), (outcome) => {
        ctx.lastOutcome = outcome;
      }),
    ),

  startFetchSession: (name: string, host: HostRef, kind: SessionRequest): StoryStep =>
    step(`start ${kind} session fetch '${name}'`, (state, ctx) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(sessionOutcome(state, ctx, host, kind), {
          startImmediately: true,
        });
        ctx.pendingCalls.set(name, fiber);
      }),
    ),

  awaitPending: (name: string): StoryStep =>
    step(`await pending call '${name}'`, (_state, ctx) =>
      Effect.gen(function* () {
        const pending = ctx.pendingCalls.get(name);
        if (pending === undefined) throw new Error(`No pending call '${name}'`);
        ctx.pendingCalls.delete(name);
        ctx.lastOutcome = yield* Fiber.join(pending);
      }),
    ),

  holdRegistryLock: (host: HostRef): StoryStep =>
    step(`hold EnvironmentRegistry lock via ${host.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const current = yield* state.currentPrepared(host.environmentId);
        if (current !== undefined) ctx.capturedPrepared.set(host.environmentId, current);
        const lockEntered = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        const lockErr = new Persistence.ConnectionPersistenceError({
          operation: "register-connection",
          message: "release test lease lock",
        });
        state.storage.beforeRegister = () =>
          Deferred.succeed(lockEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLock)),
            Effect.andThen(Effect.fail(lockErr)),
          );
        const holder = yield* Client.registerBearer(host)
          .run(state)
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(lockEntered);
        const release = Effect.gen(function* () {
          if (ctx.registryLock === undefined) return;
          ctx.registryLock = undefined;
          state.storage.beforeRegister = undefined;
          yield* Deferred.succeed(releaseLock, undefined);
          yield* Fiber.await(holder);
        });
        ctx.registryLock = { release };
        yield* Effect.addFinalizer(() => release);
      }),
    ),

  releaseRegistryLock: (): StoryStep =>
    step("release EnvironmentRegistry lock", (_state, ctx) => {
      if (ctx.registryLock === undefined) throw new Error("HttpAuth: no registry lock held");
      return ctx.registryLock.release;
    }),

  markDescriptors: (host: HostRef): StoryStep =>
    step("mark descriptor baseline", (state, ctx) => {
      ctx.descriptorBaselines.set(host.environmentId, descriptorCount(state.host(host)));
    }),

  expectDescriptorChecks: (host: HostRef, expectedDelta: number): StoryStep =>
    check(`descriptor checks += ${expectedDelta}`, (state, ctx) => {
      const baseline = ctx.descriptorBaselines.get(host.environmentId) ?? 0;
      expect(descriptorCount(state.host(host))).toBe(baseline + expectedDelta);
    }),

  expectFailure: (expected: Record<string, unknown>): StoryStep =>
    check("last HTTP auth call failed", (_state, ctx) => {
      const outcome = ctx.lastOutcome;
      if (outcome === undefined) throw new Error("HttpAuth: no HTTP auth call recorded yet");
      if (!Exit.isFailure(outcome)) {
        throw new Error(`Expected failure, succeeded with: ${JSON.stringify(outcome.value)}`);
      }
      const { cause } = outcome;
      const error = Option.getOrThrowWith(
        Cause.findErrorOption(cause),
        () => new Error(`Expected typed failure, got: ${Cause.pretty(cause)}`),
      );
      expect(error).toMatchObject(expected);
    }),
};
