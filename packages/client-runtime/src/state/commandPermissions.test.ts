import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  WS_METHODS,
  type AuthSessionState,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { createCommandPermissions } from "./commandPermissions.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const env = EnvironmentId.make("target");
const other = EnvironmentId.make("other");
const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});
const runtime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);
const setup = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  registry.mount(sessions(env));
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return registry;
});

describe("command permissions", () => {
  it.effect("requires the destination settings grant for catalog changes and OAuth", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* setup;
        registry.set(
          sessions(env),
          AsyncResult.success({
            ...grant(false),
            scopes: [AuthSettingsWriteScope],
            permissions: [AuthSettingsWriteScope],
          }),
        );
        registry.set(sessions(other), AsyncResult.success(grant(true)));
        for (const method of [
          WS_METHODS.mcpCatalogWrite,
          WS_METHODS.mcpCatalogSecretPrepare,
          WS_METHODS.mcpCatalogTestConnection,
          WS_METHODS.mcpCatalogSessionReset,
          WS_METHODS.mcpCatalogOAuthBegin,
          WS_METHODS.mcpCatalogOAuthContinue,
          WS_METHODS.mcpCatalogOAuthDisconnect,
        ]) {
          const catalog = createCommandPermissions(runtime, method);
          expect(registry.get(catalog.permissionAtom(env))).toBe(true);
          yield* catalog.authorize(registry, env);
          expect(registry.get(catalog.permissionAtom(other))).toBe(false);
          expect(yield* catalog.authorize(registry, other).pipe(Effect.flip)).toMatchObject({
            requiredPermission: AuthSettingsWriteScope,
          });
        }
      }),
    ),
  );
});

it.effect("delivery availability requires both source control and orchestration grants", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const command = createCommandPermissions(runtime, WS_METHODS.projectWorkDelivery);
    for (const scopes of [
      [AuthSourceControlWriteScope],
      [AuthOrchestrationOperateScope],
      [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
    ] as const) {
      registry.set(
        sessions(env),
        AsyncResult.success({ ...grant(false), scopes, permissions: scopes }),
      );
      const allowed = scopes.length === 2;
      expect(registry.get(command.permissionAtom(env))).toBe(allowed);
      const result = yield* command.authorize(registry, env).pipe(Effect.result);
      expect(result._tag).toBe(allowed ? "Success" : "Failure");
    }
  }).pipe(Effect.scoped),
);

it.effect("assistant memory mutation availability uses the current destination operate grant", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registry = yield* setup;
      const memory = createCommandPermissions(runtime, WS_METHODS.assistantsMemoryWrite);
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(true),
          scopes: [AuthOrchestrationReadScope],
          permissions: [AuthOrchestrationReadScope],
        }),
      );
      expect(registry.get(memory.permissionAtom(env))).toBe(false);
      expect((yield* memory.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(memory.permissionAtom(env))).toBe(true);
      yield* memory.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(memory.permissionAtom(other))).toBe(false);
    }),
  ),
);
