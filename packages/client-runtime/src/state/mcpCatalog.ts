import {
  WS_METHODS,
  type EnvironmentId,
  type McpCatalogScope,
  type McpCatalogSessionForThreadInput,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { request, subscribe } from "../rpc/client.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { bumpMcpServersRevision } from "./mcpServersRevision.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

export interface McpCatalogTarget {
  readonly environmentId: EnvironmentId;
  readonly scope: McpCatalogScope;
  readonly scopeId: string;
}

export const mcpCatalogScopeKey = (target: McpCatalogTarget): string =>
  JSON.stringify([target.environmentId, target.scope, target.scopeId]);

/** An editor can only submit the revision it loaded for its current destination. */
export const isCurrentMcpCatalogDraft = (
  current: McpCatalogTarget & { readonly revision: number },
  draft: McpCatalogTarget & { readonly revision: number },
): boolean =>
  mcpCatalogScopeKey(current) === mcpCatalogScopeKey(draft) && current.revision === draft.revision;

export function createMcpCatalogEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const oauthChanges = Atom.make(0);
  const signals = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.withLabel(`mcp-catalog:${key}`)),
  );
  const streamed = new WeakMap<
    AtomRegistry.AtomRegistry,
    WeakMap<Atom.Atom<number>, { readonly revision: number; readonly signedOut: string }>
  >();
  const sessionForThread = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:mcp-catalog:thread-session",
    subscribe: (input: McpCatalogSessionForThreadInput) =>
      subscribe(WS_METHODS.mcpCatalogSessionSubscribeForThread, input),
    onValue: ({ environmentId }, { snapshot }, registry) =>
      Effect.sync(() => {
        if (snapshot === null) return;
        // The live stream is independent of this signal: refreshing editor reads
        // must not reconnect the subscription that delivered the snapshot.
        const signal = signals(
          mcpCatalogScopeKey({
            environmentId,
            scope: "session",
            scopeId: snapshot.catalogSessionId,
          }),
        );
        let seen = streamed.get(registry);
        if (seen === undefined) {
          seen = new WeakMap();
          streamed.set(registry, seen);
        }
        const previous = seen.get(signal);
        const signedOut =
          snapshot.application?.status === "applied"
            ? (snapshot.application.failures ?? [])
                .flatMap(({ logicalServerId, signIn }) => (signIn ? [logicalServerId] : []))
                .join()
            : (previous?.signedOut ?? "");
        const revision = snapshot.desiredRevision;
        seen.set(signal, { revision, signedOut });
        const revised = previous?.revision !== revision;
        if (revised) registry.update(signal, (n) => n + 1);
        // A sign-in on another device brings a new revision; one that stops working, a failure.
        if (revised || previous.signedOut !== signedOut)
          registry.update(oauthChanges, (n) => n + 1);
      }),
    idleTtlMs: 0,
  });
  /** The servers of settings.json that couldn't move to Resources; empty on an older server. */
  const notMoved = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:mcp-catalog:not-moved",
    subscribe: (_input: null) => subscribe(WS_METHODS.mcpCatalogSubscribeNotMoved, {}),
    // One that did move is new in Resources.
    onValue: ({ environmentId }, _value, registry) =>
      Effect.sync(() =>
        registry.update(
          signals(mcpCatalogScopeKey({ environmentId, scope: "global", scopeId: environmentId })),
          (n) => n + 1,
        ),
      ),
    idleTtlMs: 0,
  });
  return {
    sessionForThread,
    notMoved,
    oauthStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-catalog:oauth-status",
      tag: WS_METHODS.mcpCatalogOAuthStatus,
      refreshTrigger: () => oauthChanges,
      // The browser reports to the environment, so an open sign-in is asked about until it ends.
      execute: Effect.fnUntraced(function* (input, emit) {
        while (true) {
          const answer = yield* request(WS_METHODS.mcpCatalogOAuthStatus, input);
          if (answer.status !== "authorization-pending") return answer;
          yield* emit(answer);
          yield* Effect.sleep("2 seconds");
        }
      }),
    }),
    secretPrepare: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-catalog:secret-prepare",
      tag: WS_METHODS.mcpCatalogSecretPrepare,
    }),
    testConnection: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-catalog:test-connection",
      tag: WS_METHODS.mcpCatalogTestConnection,
    }),
    read: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-catalog:read",
      tag: WS_METHODS.mcpCatalogRead,
      refreshTrigger: ({ environmentId, input }) =>
        signals(mcpCatalogScopeKey({ environmentId, ...input })),
    }),
    sessionGet: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-catalog:session",
      tag: WS_METHODS.mcpCatalogSessionGet,
      refreshTrigger: ({ environmentId, input }) =>
        signals(
          mcpCatalogScopeKey({
            environmentId,
            scope: "session",
            scopeId: input.mcpCatalogSessionId,
          }),
        ),
    }),
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-catalog:write",
      tag: WS_METHODS.mcpCatalogWrite,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => mcpCatalogScopeKey({ environmentId, ...input }),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.update(signals(mcpCatalogScopeKey({ environmentId, ...input })), (n) => n + 1);
          bumpMcpServersRevision(registry, environmentId);
        }),
    }),
    sessionReset: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-catalog:reset",
      tag: WS_METHODS.mcpCatalogSessionReset,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.update(
            signals(
              mcpCatalogScopeKey({
                environmentId,
                scope: "session",
                scopeId: input.mcpCatalogSessionId,
              }),
            ),
            (n) => n + 1,
          );
        }),
    }),
    oauthBegin: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-catalog:oauth-begin",
      tag: WS_METHODS.mcpCatalogOAuthBegin,
      onSuccess: (_input, registry) =>
        Effect.sync(() => registry.update(oauthChanges, (n) => n + 1)),
    }),
    oauthContinue: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-catalog:oauth-continue",
      tag: WS_METHODS.mcpCatalogOAuthContinue,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.update(oauthChanges, (n) => n + 1);
          bumpMcpServersRevision(registry, environmentId);
          if (input.threadId !== undefined)
            registry.refresh(
              sessionForThread({ environmentId, input: { threadId: input.threadId } }),
            );
        }),
    }),
    oauthDisconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-catalog:oauth-disconnect",
      tag: WS_METHODS.mcpCatalogOAuthDisconnect,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.update(oauthChanges, (n) => n + 1);
          bumpMcpServersRevision(registry, environmentId);
          if (input.threadId !== undefined)
            registry.refresh(
              sessionForThread({ environmentId, input: { threadId: input.threadId } }),
            );
        }),
    }),
  };
}
