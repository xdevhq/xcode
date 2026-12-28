import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  ServerConfig,
  ThreadId,
  VcsListRefsResult,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ConnectionProfile, ConnectionRegistration } from "../connection/catalog.ts";
import { MarkedText } from "../errors/translatable.ts";
import type { DeferredShellSnapshot } from "../state/shellPullRequests.ts";
import type { ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
import type { ShellCacheOrigin } from "./orchestrationCache.ts";

export type { ShellCacheOrigin };

export interface CachedShellSnapshot extends DeferredShellSnapshot {
  readonly origin?: ShellCacheOrigin;
}

export class ConnectionPersistenceError extends Schema.TaggedError<ConnectionPersistenceError>()(
  "ConnectionPersistenceError",
  {
    operation: Schema.Literals([
      "list-targets",
      "list-disabled-targets",
      "list-directory-routes",
      "list-pinned-targets",
      "register-connection",
      "set-connection-routes",
      "remove-connection",
      "set-connection-enabled",
      "set-connection-pinned",
      "load-shell",
      "save-shell",
      "load-thread",
      "save-thread",
      "remove-thread",
      "load-server-config",
      "save-server-config",
      "load-vcs-refs",
      "save-vcs-refs",
      "remove-vcs-refs",
      "clear-vcs-refs",
      "clear-environment",
    ]),
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
  },
) {}

export class ConnectionTargetStore extends Context.Service<
  ConnectionTargetStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<ConnectionTarget>, ConnectionPersistenceError>;
    readonly listDisabled: Effect.Effect<ReadonlyArray<EnvironmentId>, ConnectionPersistenceError>;
    readonly listPinned: Effect.Effect<ReadonlyArray<EnvironmentId>, ConnectionPersistenceError>;
    readonly listLastConnectedRoutes: Effect.Effect<
      ReadonlyMap<EnvironmentId, string>,
      ConnectionPersistenceError
    >;
  }
>()("@xcode/client-runtime/platform/persistence/ConnectionTargetStore") {}

export interface StoredDirectoryRoute {
  readonly environmentId: EnvironmentId;
  readonly connectionId: string;
}

export interface LearnedRouteChanges {
  readonly routeOrder?: ReadonlyArray<string>;
  readonly profiles: ReadonlyArray<ConnectionProfile>;
  readonly removedConnectionIds: ReadonlySet<string>;
}

export class ConnectionRegistrationStore extends Context.Service<
  ConnectionRegistrationStore,
  {
    /** Preserves hidden learned routes unless they or their credential source were removed. */
    readonly register: (
      registration: ConnectionRegistration,
      routes: ReadonlyArray<PersistedConnectionTarget>,
      removedRouteIds?: ReadonlySet<string>,
      sshTunnelClaim?: string,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /** Orders the visible routes and applies explicit removals. */
    readonly setRoutes: (
      environmentId: EnvironmentId,
      routes: ReadonlyArray<PersistedConnectionTarget>,
      removedRouteIds?: ReadonlySet<string>,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly listDirectoryRoutes: (
      source: string,
    ) => Effect.Effect<ReadonlyArray<StoredDirectoryRoute>, ConnectionPersistenceError>;
    /**
     * Commits new targets, changed profiles, and removals against the latest stored catalog.
     * Route order only supplies insertion positions for new targets.
     */
    readonly setLearnedRoutes: (
      environmentId: EnvironmentId,
      addedTargets: ReadonlyArray<PersistedConnectionTarget>,
      changes: LearnedRouteChanges,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly remove: (
      environmentId: EnvironmentId,
      options?: { readonly preservePin?: boolean },
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly setEnabled: (
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly setPinned: (
      environmentId: EnvironmentId,
      pinned: boolean,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly setLastConnectedRoute: (
      environmentId: EnvironmentId,
      routeId: string | null,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@xcode/client-runtime/platform/persistence/ConnectionRegistrationStore") {}

export class EnvironmentCacheStore extends Context.Service<
  EnvironmentCacheStore,
  {
    readonly loadShell: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<CachedShellSnapshot>, ConnectionPersistenceError>;
    /** `origin` only when the rows descend from a server snapshot. */
    readonly saveShell: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationV2ShellSnapshot,
      origin?: ShellCacheOrigin,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly loadThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<
      Option.Option<OrchestrationV2ThreadDetailSnapshot>,
      ConnectionPersistenceError
    >;
    readonly saveThread: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationV2ThreadDetailSnapshot,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Saves a copy fetched for a thread this client holds no state for. It writes only while
     * `wanted()` holds and the stored copy is absent, has a lower sequence, or has another
     * `eventLogId`, all checked at the write, and never removes a copy. Returns whether it wrote.
     */
    readonly saveThreadIfNewer: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationV2ThreadDetailSnapshot,
      wanted: () => boolean,
    ) => Effect.Effect<boolean, ConnectionPersistenceError>;
    readonly removeThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly loadServerConfig: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<ServerConfig>, ConnectionPersistenceError>;
    readonly saveServerConfig: (
      environmentId: EnvironmentId,
      config: ServerConfig,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Query-specific lists are not cached because they are incomplete and unsafe
     * to present as a full picker.
     */
    readonly loadVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
    ) => Effect.Effect<Option.Option<VcsListRefsResult>, ConnectionPersistenceError>;
    readonly saveVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
      refs: VcsListRefsResult,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly removeVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Git ref mutations are repository-wide, and linked worktrees may have
     * cached the same refs under different working-directory keys.
     */
    readonly clearVcsRefs: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly clear: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@xcode/client-runtime/platform/persistence/EnvironmentCacheStore") {}

export class EnvironmentOwnedDataCleanup extends Context.Reference<{
  readonly clearRoute?: (environmentId: EnvironmentId, origin: string) => Effect.Effect<void>;
  readonly clear: (environmentId: EnvironmentId) => Effect.Effect<void>;
}>("@xcode/client-runtime/platform/persistence/EnvironmentOwnedDataCleanup", {
  defaultValue: () => ({
    clear: () => Effect.void,
  }),
}) {}
