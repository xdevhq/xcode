import {
  HarnessSetupError,
  type ChatGptReconnectProfile,
  type ChatGptTransferredProfile,
  type HarnessAuthRespondInput,
  type HarnessAuthStartInput,
  type HarnessAuthState,
  type HarnessInstanceId,
  type HarnessSessionId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as HarnessSessionManager from "../orchestration-v2/HarnessSessionManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HarnessInstanceRegistry from "./HarnessInstanceRegistry.ts";
import type { HarnessAuthController } from "@xcode/harness-core/server/auth";
import type { HarnessInstance } from "@xcode/harness-core/server/driver";

export type { HarnessAuthController } from "@xcode/harness-core/server/auth";

interface HarnessAuthTarget {
  readonly instanceId: HarnessInstanceId;
}

export class HarnessAuthService extends Context.Service<
  HarnessAuthService,
  {
    readonly reconnectProfile: (
      input: HarnessAuthTarget & { methodId: string },
    ) => Effect.Effect<ChatGptReconnectProfile | null, HarnessSetupError>;
    readonly importProfile: (
      input: HarnessAuthTarget & { profile: ChatGptTransferredProfile },
    ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
    readonly start: (
      input: HarnessAuthStartInput,
      ownerSessionId: string,
    ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
    readonly complete: (
      input: HarnessAuthTarget & { readonly flowId: string; readonly callbackUrl: string },
      ownerSessionId: string,
    ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
    readonly respond: (
      input: HarnessAuthRespondInput,
      ownerSessionId: string,
    ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
    readonly cancel: (
      input: HarnessAuthTarget & { readonly flowId: string },
      ownerSessionId: string,
    ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
    readonly removeMethod: (
      input: HarnessAuthTarget & { readonly methodId: string },
    ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
    readonly logout: (
      input: HarnessAuthTarget,
    ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
    readonly subscribe: (
      input: HarnessAuthTarget,
      ownerSessionId: string,
    ) => Stream.Stream<HarnessAuthState, HarnessSetupError>;
    readonly tryHandlePromptCommand: (
      input: HarnessAuthTarget & {
        readonly text: string;
        readonly hasAttachments: boolean;
        /** False for agent, system and scheduled messages: no RPC scope check covered them. */
        readonly sentByPerson: boolean;
      },
    ) => Effect.Effect<boolean, HarnessSetupError>;
  }
>()("xcode/harness/HarnessAuthService") {}

export const makeWithRelease = Effect.fn("HarnessAuthService.makeWithRelease")(function* (
  release: HarnessSessionManager.HarnessSessionManagerV2Shape["release"],
) {
  const registry = yield* HarnessInstanceRegistry.HarnessInstanceRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const credentialChanges = yield* Semaphore.make(1);
  const lastAttempts = new Map<
    HarnessInstanceId,
    { readonly flowId: string | null; readonly signedOutBefore: boolean }
  >();

  const getAuthInstance = Effect.fn("HarnessAuthService.getAuthInstance")(function* (
    instanceId: HarnessInstanceId,
    operation: string,
  ) {
    const instance = yield* registry.getInstance(instanceId);
    if (!instance?.auth) {
      return yield* new HarnessSetupError({
        instanceId,
        operation,
        detail: instance
          ? "This provider does not support sign-in in X Code."
          : "This provider instance is no longer available.",
      });
    }
    return { auth: instance.auth, snapshot: instance.snapshot };
  });

  const getController = (instanceId: HarnessInstanceId, operation: string) =>
    getAuthInstance(instanceId, operation).pipe(Effect.map(({ auth }) => auth));

  // A provider that was signed out when the attempt began and is signed in now got its login some
  // other way, so the attempt's failure is outdated. A failed account change still applies.
  const dropOutdatedFailure = (
    state: HarnessAuthState,
    snapshot: HarnessInstance["snapshot"],
  ): Stream.Stream<HarnessAuthState> => {
    if (
      (state.phase !== "failed" && state.phase !== "cancelled") ||
      !lastAttempts.get(state.instanceId)?.signedOutBefore
    )
      return Stream.succeed(state);
    // The yield lets the change subscription start before the read, so no check is missed.
    return Stream.merge(
      snapshot.streamChanges,
      Stream.fromEffect(Effect.yieldNow.pipe(Effect.andThen(snapshot.getSnapshot))),
    ).pipe(
      Stream.map((provider): HarnessAuthState =>
        provider.auth.status === "authenticated"
          ? { ...state, phase: "idle", flowId: null, message: null }
          : state,
      ),
      Stream.changesWith((previous, next) => previous.phase === next.phase),
      Stream.takeUntil((next) => next.phase === "idle"),
    );
  };

  // Invalidate credentials using session bindings; model selection may already point to another provider.
  const stopSessions = Effect.fn("HarnessAuthService.stopSessions")(function* (
    instanceId: HarnessInstanceId,
    binding: HarnessAuthController["credentialBinding"],
  ) {
    const failure = (detail: string) =>
      new HarnessSetupError({ instanceId, operation: "stopSessions", detail });
    const affectedIds = new Set([
      instanceId,
      ...(binding === undefined
        ? []
        : (yield* registry.listInstances)
            .filter(
              (instance) =>
                instance.auth?.credentialBinding?.key === binding.key &&
                instance.auth.credentialBinding.owner === binding.owner,
            )
            .map((instance) => instance.instanceId)),
    ]);
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(
        Effect.mapError(() => failure("Could not read the provider's active sessions. Try again.")),
      );
    const released = new Set<HarnessSessionId>();
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        projections.getThreadRecords(threadId, ["harnessSessions"]).pipe(
          Effect.flatMap((projection) =>
            Effect.forEach(
              projection.harnessSessions.filter(
                (session) =>
                  affectedIds.has(session.harnessInstanceId) &&
                  session.status !== "stopped" &&
                  session.status !== "error" &&
                  !released.has(session.id),
              ),
              (session) =>
                Effect.gen(function* () {
                  if (session.harnessInstanceId !== instanceId) {
                    const current = yield* registry.getInstance(session.harnessInstanceId);
                    if (
                      !binding ||
                      current?.auth?.credentialBinding?.key !== binding.key ||
                      current.auth.credentialBinding.owner !== binding.owner
                    )
                      return;
                  }
                  yield* release({
                    harnessSessionId: session.id,
                    reason: "manual_shutdown",
                    detail: "Provider sign-in changed.",
                  }).pipe(Effect.tap(() => Effect.sync(() => released.add(session.id))));
                }),
              { discard: true },
            ),
          ),
          Effect.mapError(() =>
            failure("Could not stop all sessions for this provider. Try again."),
          ),
        ),
      { discard: true },
    );
    if (binding) {
      yield* Effect.forEach(
        (yield* registry.listInstances).filter(
          (instance) =>
            instance.instanceId !== instanceId &&
            affectedIds.has(instance.instanceId) &&
            instance.auth?.credentialBinding?.key === binding.key &&
            instance.auth.credentialBinding.owner === binding.owner,
        ),
        (instance) => instance.auth?.invalidate ?? Effect.void,
        { discard: true },
      );
    }
  });

  const checkSharedBinding = Effect.fnUntraced(function* (
    instanceId: HarnessInstanceId,
    operation: "start" | "logout" | "removeMethod",
    auth: HarnessAuthController,
  ) {
    const binding = auth.credentialBinding;
    if (!binding) return;
    const instances = yield* registry.listInstances;
    for (const instance of instances) {
      if (
        instance.instanceId !== instanceId &&
        instance.auth?.credentialBinding?.key === binding.key &&
        instance.auth.credentialBinding.owner === binding.owner &&
        instance.auth.isChangingCredentials &&
        (yield* instance.auth.isChangingCredentials)
      ) {
        return yield* new HarnessSetupError({
          instanceId,
          operation,
          detail:
            "Another provider instance is changing this shared sign-in. Finish or cancel it first.",
        });
      }
    }
  });

  return HarnessAuthService.of({
    reconnectProfile: Effect.fnUntraced(function* (input) {
      const auth = yield* getController(input.instanceId, "export");
      if (!auth.reconnectProfile)
        return yield* new HarnessSetupError({
          instanceId: input.instanceId,
          operation: "export",
          detail: "This provider does not support ChatGPT profile transfer.",
        });
      return yield* auth.reconnectProfile(input.methodId);
    }),
    importProfile: Effect.fn("HarnessAuthService.importProfile")(function (input) {
      return credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "import");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          if (!auth.importProfile)
            return yield* new HarnessSetupError({
              instanceId: input.instanceId,
              operation: "import",
              detail: "This provider does not support ChatGPT profile transfer.",
            });
          lastAttempts.delete(input.instanceId);
          return yield* auth.importProfile(
            input.profile,
            stopSessions(input.instanceId, auth.credentialBinding),
          );
        }),
      );
    }),
    start: Effect.fn("HarnessAuthService.start")(function* (input, ownerSessionId) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const { auth, snapshot } = yield* getAuthInstance(input.instanceId, "start");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          const before = yield* snapshot.getSnapshot;
          const state = yield* auth.start(
            ownerSessionId,
            stopSessions(input.instanceId, auth.credentialBinding),
            input.methodId,
            input.returnUrl,
            input.callbackMode,
          );
          // Starting again while a sign-in runs rejoins the same flow.
          if (lastAttempts.get(input.instanceId)?.flowId !== state.flowId)
            lastAttempts.set(input.instanceId, {
              flowId: state.flowId,
              // Unknown is no proof: until the first check, the account may well be signed in.
              signedOutBefore: before.auth.status === "unauthenticated",
            });
          return state;
        }),
      );
    }),
    respond: Effect.fn("HarnessAuthService.respond")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "respond");
      if (!auth.respond) {
        return yield* new HarnessSetupError({
          instanceId: input.instanceId,
          operation: "respond",
          detail: "This provider does not accept this sign-in interaction.",
        });
      }
      return yield* auth.respond(ownerSessionId, input);
    }),
    complete: Effect.fn("HarnessAuthService.complete")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "complete");
      return yield* auth.complete(ownerSessionId, input);
    }),
    cancel: Effect.fn("HarnessAuthService.cancel")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "cancel");
      return yield* auth.cancel(ownerSessionId, input.flowId);
    }),
    removeMethod: Effect.fn("HarnessAuthService.removeMethod")(function (input) {
      return credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "removeMethod");
          yield* checkSharedBinding(input.instanceId, "removeMethod", auth);
          if (!auth.removeMethod)
            return yield* new HarnessSetupError({
              instanceId: input.instanceId,
              operation: "removeMethod",
              detail: "This provider does not support removing saved sign-in methods.",
            });
          return yield* auth.removeMethod(input.methodId);
        }),
      );
    }),
    logout: Effect.fn("HarnessAuthService.logout")(function* (input) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "logout");
          yield* checkSharedBinding(input.instanceId, "logout", auth);
          lastAttempts.delete(input.instanceId);
          return yield* auth.logout(stopSessions(input.instanceId, auth.credentialBinding));
        }),
      );
    }),
    subscribe: Function.flow(
      Effect.fn("HarnessAuthService.subscribe")(function* (input, ownerSessionId) {
        const changes = yield* registry.subscribeChanges;
        const initial = yield* getAuthInstance(input.instanceId, "subscribe");
        return Stream.concat(
          Stream.succeed(initial),
          Stream.fromSubscription(changes).pipe(
            Stream.mapEffect(() => getAuthInstance(input.instanceId, "subscribe")),
          ),
        ).pipe(
          Stream.changesWith((previous, next) => previous.auth === next.auth),
          Stream.switchMap(({ auth, snapshot }) =>
            auth
              .subscribe(ownerSessionId)
              .pipe(Stream.switchMap((state) => dropOutdatedFailure(state, snapshot))),
          ),
        );
      }),
      Stream.unwrap,
    ),
    tryHandlePromptCommand: Effect.fn("HarnessAuthService.tryHandlePromptCommand")(
      function* (input) {
        const instance = yield* registry.getInstance(input.instanceId);
        if (!instance?.auth?.isLogoutPrompt?.(input.text, input.hasAttachments)) {
          return false;
        }
        if (!input.sentByPerson) {
          return yield* new HarnessSetupError({
            instanceId: input.instanceId,
            operation: "logout",
            detail: "Only a person can sign out of a provider from chat. Sign out in Settings.",
          });
        }
        return yield* credentialChanges.withPermit(
          Effect.gen(function* () {
            const auth = yield* getController(input.instanceId, "logout");
            if (!auth.isLogoutPrompt?.(input.text, input.hasAttachments)) return false;
            yield* checkSharedBinding(input.instanceId, "logout", auth);
            lastAttempts.delete(input.instanceId);
            yield* auth.logout(stopSessions(input.instanceId, auth.credentialBinding));
            return true;
          }),
        );
      },
    ),
  });
});

const makeHarnessAuthService = Effect.gen(function* () {
  const harnessSessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
  return yield* makeWithRelease(harnessSessions.release);
});

export const layer = Layer.effect(HarnessAuthService, makeHarnessAuthService);
