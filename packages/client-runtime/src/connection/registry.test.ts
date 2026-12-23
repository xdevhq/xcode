import {
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@xcode/contracts";
import { SelfHostedRelayId } from "@xcode/contracts/selfHostedRelay";
import type { SelfHostedRelayDirectoryDiscovery } from "@xcode/contracts/selfHostedRelayDirectory";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  type ConnectionRoute,
  PrimaryConnectionRegistration,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import type { RouteCheck } from "./driver.ts";
import { connectionRouteId, connectionRoutes, routeHttpBaseUrl } from "./routes.ts";
import {
  ConnectionTransientError,
  ConnectionBlockedError,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
  type PersistedConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  catalogDirectoryRoutes,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  setLearnedRoutesInCatalog,
} from "../platform/storageDocument.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as RpcSession from "../rpc/session.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { layer as connectionLayer } from "./layer.ts";
import { ConnectionResolver } from "./resolver.ts";
import { PlatformConnectionSource } from "../platform/source.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import { makeAccountStore, SelfHostedRelayAccountStore } from "../selfHostedRelay/account.ts";
import { v2ShellSnapshot } from "../state/orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

// A second saved route, reachable without a profile because the fake driver dials by target.
const REMOTE_TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-remote"),
  label: "Remote environment",
  connectionId: "remote-connection",
});

const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-bearer"),
  label: "Bearer environment",
  connectionId: "bearer-connection",
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: BEARER_TARGET.environmentId,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://bearer.example.test",
  wsBaseUrl: "wss://bearer.example.test",
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({
  token: "bearer-token",
});
const SSH_CONNECTION = new SshConnectionTarget({
  environmentId: EnvironmentId.make("environment-ssh"),
  label: "SSH environment",
  connectionId: "ssh-connection",
});

const CACHED_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

interface SessionControl {
  readonly closed: Deferred.Deferred<never, ConnectionTransientError>;
}

const makeHarness = Effect.fn("TestEnvironmentRegistry.makeHarness")(function* (
  initialTargets: ReadonlyArray<ConnectionTarget>,
  initialProfiles: ReadonlyArray<ConnectionProfile> = [],
  initialCredentials: ReadonlyArray<readonly [string, ConnectionCredential]> = [],
  options?: {
    readonly prepareError?: ConnectionBlockedError;
    readonly beforeSessionConnect?: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly beforeRegistrationRegister?: (
      registration: ConnectionRegistration,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly beforeLearnedRouteWrite?: () => Effect.Effect<
      void,
      Persistence.ConnectionPersistenceError
    >;
    readonly profileAvailable?: (profile: ConnectionProfile) => boolean;
    readonly beforeRegistrationRemove?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly beforeCredentialPut?: (
      connectionId: string,
    ) => Effect.Effect<void, ConnectionTransientError>;
    readonly checkRoute?: (route: ConnectionRoute) => RouteCheck;
    readonly prepareRoute?: (target: ConnectionTarget) => ConnectionBlockedError | undefined;
    readonly beforePrepareRoute?: (
      target: ConnectionTarget,
    ) => Effect.Effect<ConnectionBlockedError | undefined>;
    readonly initialDisabled?: ReadonlyArray<EnvironmentId>;
    readonly directEndpoints?: ServerConfig["directEndpoints"];
    readonly configEvents?: Stream.Stream<ServerConfigStreamEvent>;
  },
) {
  const storedTargets = yield* Ref.make<ReadonlyArray<ConnectionTarget>>(initialTargets);
  const shellCache = yield* Ref.make(new Map([[TARGET.environmentId, CACHED_SNAPSHOT]]));
  const cacheClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const routeClears = yield* Ref.make<ReadonlyArray<readonly [EnvironmentId, string]>>([]);
  const ownedDataClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const sessions = yield* Ref.make<ReadonlyArray<SessionControl>>([]);
  const releasedSessions = yield* Ref.make(0);
  const storedProfiles = yield* Ref.make(
    new Map(initialProfiles.map((profile) => [profile.connectionId, profile])),
  );
  const profileReadCount = yield* Ref.make(0);
  const storedCredentials = yield* Ref.make(new Map(initialCredentials));
  const storedRemoteTokens = yield* Ref.make(
    new Map([
      [
        SSH_CONNECTION.environmentId,
        new TokenStore.RemoteDpopAccessToken({
          environmentId: SSH_CONNECTION.environmentId,
          label: SSH_CONNECTION.label,
          endpoint: {
            httpBaseUrl: "https://ssh.example.test",
            wsBaseUrl: "wss://ssh.example.test",
            providerKind: "cloudflare_tunnel",
          },
          accessToken: "cached-token",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          dpopThumbprint: "thumbprint",
        }),
      ],
    ]),
  );
  const disconnectedSshTargets = yield* Ref.make<ReadonlyArray<DesktopSshEnvironmentTarget>>([]);

  const storedDisabled = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(options?.initialDisabled ?? []),
  );
  const targetStore = Persistence.ConnectionTargetStore.of({
    list: Ref.get(storedTargets),
    listDisabled: Ref.get(storedDisabled).pipe(Effect.map((ids) => [...ids])),
    listPinned: Effect.succeed([]),
    listLastConnectedRoutes: Effect.succeed(new Map()),
  });
  const registrationStore = Persistence.ConnectionRegistrationStore.of({
    setPinned: () => Effect.void,
    setLastConnectedRoute: () => Effect.void,
    register: (registration, routes) =>
      Effect.gen(function* () {
        yield* options?.beforeRegistrationRegister?.(registration) ?? Effect.void;
        yield* Ref.update(storedTargets, (current) =>
          replaceRoutes(current, registration.target.environmentId, routes),
        );
        switch (registration._tag) {
          case "RelayConnectionRegistration":
            return;
          case "BearerConnectionRegistration":
          case "SshConnectionRegistration":
            yield* Ref.update(storedProfiles, (current) => {
              const next = new Map(current);
              next.set(registration.profile.connectionId, registration.profile);
              return next;
            });
            yield* Ref.update(storedCredentials, (current) => {
              const next = new Map(current);
              next.set(registration.target.connectionId, registration.credential);
              return next;
            });
            return;
        }
      }),
    setRoutes: (environmentId, routes) =>
      Ref.update(storedTargets, (current) => replaceRoutes(current, environmentId, routes)),
    listDirectoryRoutes: (source) =>
      Ref.get(storedProfiles).pipe(
        Effect.map((profiles) =>
          catalogDirectoryRoutes(
            { ...EMPTY_CONNECTION_CATALOG_DOCUMENT, profiles: [...profiles.values()] },
            source,
          ),
        ),
      ),
    setLearnedRoutes: (environmentId, routes, changes) =>
      Effect.gen(function* () {
        yield* options?.beforeLearnedRouteWrite?.() ?? Effect.void;
        const targets = yield* Ref.get(storedTargets);
        const profiles = yield* Ref.get(storedProfiles);
        const next = setLearnedRoutesInCatalog(
          {
            ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
            targets: targets as ReadonlyArray<PersistedConnectionTarget>,
            profiles: [...profiles.values()],
          },
          environmentId,
          routes,
          changes,
        );
        yield* Ref.set(storedTargets, next.targets);
        yield* Ref.set(
          storedProfiles,
          new Map(next.profiles.map((profile) => [profile.connectionId, profile])),
        );
      }),
    remove: (environmentId) =>
      Effect.gen(function* () {
        yield* options?.beforeRegistrationRemove?.(environmentId) ?? Effect.void;
        const removed = (yield* Ref.get(storedTargets)).filter(
          (target) => target.environmentId === environmentId,
        );
        yield* Ref.update(storedTargets, (current) =>
          current.filter((target) => target.environmentId !== environmentId),
        );
        for (const target of removed) {
          if (target._tag === "BearerConnectionTarget" || target._tag === "SshConnectionTarget") {
            yield* Ref.update(storedProfiles, (current) => {
              const next = new Map(current);
              next.delete(target.connectionId);
              return next;
            });
            yield* Ref.update(storedCredentials, (current) => {
              const next = new Map(current);
              next.delete(target.connectionId);
              return next;
            });
          }
        }
        yield* Ref.update(storedRemoteTokens, (current) => {
          const next = new Map(current);
          next.delete(environmentId);
          return next;
        });
      }),
    setEnabled: (environmentId, enabled) =>
      Ref.update(storedDisabled, (current) => {
        const next = new Set(current);
        if (enabled) {
          next.delete(environmentId);
        } else {
          next.add(environmentId);
        }
        return next;
      }),
  });
  const cacheStore = Persistence.EnvironmentCacheStore.of({
    loadShell: (environmentId) =>
      Ref.get(shellCache).pipe(
        Effect.map((cache) => Option.fromUndefinedOr(cache.get(environmentId))),
      ),
    saveShell: (environmentId, snapshot) =>
      Ref.update(shellCache, (current) => {
        const next = new Map(current);
        next.set(environmentId, snapshot);
        return next;
      }),
    loadThread: (_environmentId, _threadId) => Effect.succeedNone,
    saveThread: (_environmentId, _thread) => Effect.void,
    saveThreadIfNewer: () => Effect.succeed(false),
    removeThread: (_environmentId, _threadId) => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: (environmentId) =>
      Ref.update(shellCache, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }).pipe(
        Effect.andThen(
          Ref.update(cacheClears, (environmentIds) => [...environmentIds, environmentId]),
        ),
      ),
  });
  const ownedDataCleanup = Persistence.EnvironmentOwnedDataCleanup.of({
    clearRoute: (environmentId: EnvironmentId, origin: string) =>
      Ref.update(routeClears, (routes) => [...routes, [environmentId, origin] as const]),
    clear: (environmentId) =>
      Ref.update(ownedDataClears, (environmentIds) => [...environmentIds, environmentId]),
  });
  const networkStatus = yield* SubscriptionRef.make<"unknown" | "offline" | "online">("online");
  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });
  const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
    get: (connectionId) =>
      Ref.update(profileReadCount, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(storedProfiles)),
        Effect.map((current) =>
          Option.fromUndefinedOr(current.get(connectionId)).pipe(
            Option.filter((profile) => options?.profileAvailable?.(profile) ?? true),
          ),
        ),
      ),
    put: (profile) =>
      Ref.update(storedProfiles, (current) => {
        const next = new Map(current);
        next.set(profile.connectionId, profile);
        return next;
      }),
    remove: (connectionId) =>
      Ref.update(storedProfiles, (current) => {
        const next = new Map(current);
        next.delete(connectionId);
        return next;
      }),
  });
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (connectionId) =>
      Ref.get(storedCredentials).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(connectionId))),
      ),
    put: (connectionId, credential) =>
      (options?.beforeCredentialPut?.(connectionId) ?? Effect.void).pipe(
        Effect.andThen(
          Ref.update(storedCredentials, (current) => {
            const next = new Map(current);
            next.set(connectionId, credential);
            return next;
          }),
        ),
      ),
    remove: (connectionId) =>
      Ref.update(storedCredentials, (current) => {
        const next = new Map(current);
        next.delete(connectionId);
        return next;
      }),
  });
  const sshGateway = ClientCapabilities.SshEnvironmentGateway.of({
    provision: () => Effect.die(new Error("SSH provisioning is not used.")),
    prepare: () => Effect.die(new Error("SSH preparation is not used.")),
    disconnect: (target) => Ref.update(disconnectedSshTargets, (current) => [...current, target]),
  });
  const connectedRoutes = yield* Ref.make<ReadonlyArray<string>>([]);
  const checkRoute = (route: ConnectionRoute) =>
    Effect.succeed(options?.checkRoute?.(route) ?? "unchecked");
  const connectRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    Effect.gen(function* () {
      const target = route.target;
      const credential =
        target._tag === "BearerConnectionTarget"
          ? yield* credentialStore.get(target.connectionId)
          : Option.none();
      const prepared: PreparedConnection = {
        ...PREPARED,
        environmentId: target.environmentId,
        label: target.label,
        httpAuthorization:
          Option.isSome(credential) && credential.value._tag === "BearerConnectionCredential"
            ? { _tag: "Bearer", token: credential.value.token }
            : null,
        target,
      };
      if (options?.prepareError) return yield* options.prepareError;
      const heldError = options?.beforePrepareRoute
        ? yield* options.beforePrepareRoute(target)
        : undefined;
      if (heldError !== undefined) return yield* heldError;
      const routeError = options?.prepareRoute?.(target);
      if (routeError !== undefined) return yield* routeError;
      yield* Ref.update(connectedRoutes, (current) => [...current, connectionRouteId(target)]);
      yield* options?.beforeSessionConnect?.(target.environmentId) ?? Effect.void;
      const closed = yield* Deferred.make<never, ConnectionTransientError>();
      yield* Ref.update(sessions, (current) => [...current, { closed }]);
      const session = yield* Effect.acquireRelease(
        Effect.succeed({
          client: {} as RpcSession.RpcSession["client"],
          initialConfig:
            options?.directEndpoints === undefined
              ? Effect.die(new Error("Config is not used by registry tests."))
              : Effect.succeed({ directEndpoints: options.directEndpoints } as ServerConfig),
          subscribeServerConfig: () =>
            options?.configEvents ??
            (options?.directEndpoints === undefined
              ? Stream.never
              : Stream.make({
                  version: 1 as const,
                  type: "snapshot" as const,
                  config: { directEndpoints: options.directEndpoints } as ServerConfig,
                })),
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          awaitingReply: Effect.succeed(false),
          closed: Deferred.await(closed),
        } satisfies RpcSession.RpcSession),
        () => Ref.update(releasedSessions, (count) => count + 1),
      );
      yield* session.ready;
      return { prepared, session };
    });
  const driver = ConnectionDriver.ConnectionDriver.of({
    connect: (entry, reportProgress) =>
      reportProgress({ stage: "preparing" }).pipe(
        Effect.andThen(
          ConnectionDriver.connectOverRoutes(entry, checkRoute, (route) =>
            connectRoute(entry, route),
          ),
        ),
      ),
    preflight: (_entry, route) =>
      checkRoute(route).pipe(
        Effect.map((check): ConnectionDriver.RoutePreflight =>
          check === "answered" ? "ready" : check,
        ),
      ),
    checkHost: () => Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
  });

  const layerCache = Layer.succeed(Persistence.EnvironmentCacheStore, cacheStore);
  const platform = Layer.mergeAll(
    Layer.succeed(Persistence.ConnectionTargetStore, targetStore),
    Layer.succeed(Persistence.ConnectionRegistrationStore, registrationStore),
    Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, profileStore),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
    Layer.succeed(ClientCapabilities.SshEnvironmentGateway, sshGateway),
    Layer.succeed(Connectivity.Connectivity, connectivity),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
    ),
    layerCache,
    Layer.succeed(Persistence.EnvironmentOwnedDataCleanup, ownedDataCleanup),
  );
  const layer = EnvironmentRegistry.layer.pipe(
    Layer.provide(Layer.merge(platform, Layer.succeed(ConnectionDriver.ConnectionDriver, driver))),
  );

  return {
    layer,
    platform,
    storedTargets,
    shellCache,
    cacheClears,
    routeClears,
    ownedDataClears,
    sessions,
    releasedSessions,
    storedProfiles,
    profileReadCount,
    storedCredentials,
    storedRemoteTokens,
    storedDisabled,
    disconnectedSshTargets,
    networkStatus,
    connectedRoutes,
  };
});

describe("connection application startup", () => {
  it.effect("prepares a direct connection while the relay account gate is unresolved", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);
      yield* SubscriptionRef.set(harness.networkStatus, "offline");
      const attemptingRecovery = yield* Deferred.make<void>();
      const accountGate = yield* Deferred.make<void>();
      const registered = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        harness.platform,
        Layer.succeed(
          SelfHostedRelayAccountStore,
          makeAccountStore({
            read: Effect.succeed(null),
            write: () => Effect.void,
            exclusive: (effect) =>
              Deferred.succeed(attemptingRecovery, undefined).pipe(
                Effect.andThen(Deferred.await(accountGate)),
                Effect.andThen(effect),
              ),
          }),
        ),
        Layer.succeed(PlatformConnectionSource, {
          registrations: Stream.concat(
            Stream.make([new PrimaryConnectionRegistration({ target: TARGET })]),
            Stream.fromEffect(Deferred.succeed(registered, undefined)).pipe(Stream.drain),
          ),
        }),
        Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
          bearerToken: Effect.succeedNone,
        }),
        Layer.succeed(ClientCapabilities.ClientPresentation, {
          metadata: { label: "Test client", deviceType: "desktop", surface: "web" },
        }),
        Layer.succeed(Socket.WebSocketConstructor, () => {
          throw new Error("Offline supervisors must not open sockets.");
        }),
      );
      const app = connectionLayer.pipe(
        Layer.provide(
          dependencies.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                layerRemoteHttpClient(() =>
                  Promise.resolve(
                    Response.json({
                      environmentId: TARGET.environmentId,
                      label: TARGET.label,
                      platform: { os: "linux", arch: "x64" },
                      serverVersion: "0.0.0-test",
                      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                      capabilities: { repositoryIdentity: true },
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      const direct = yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const resolver = yield* ConnectionResolver;
        yield* Deferred.await(registered);
        return yield* resolver.prepare(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)!,
        );
      }).pipe(Effect.provide(app), Effect.forkScoped({ startImmediately: true }));

      yield* Effect.raceFirst(
        Deferred.await(attemptingRecovery),
        Fiber.join(direct).pipe(Effect.andThen(Deferred.await(attemptingRecovery))),
      );
      yield* TestClock.adjust(0);
      expect(direct.pollUnsafe()).toMatchObject({
        _tag: "Success",
        value: { target: TARGET, httpBaseUrl: TARGET.httpBaseUrl },
      });
      expect(yield* Deferred.isDone(accountGate)).toBe(false);
    }),
  );
});

function routesOf(targets: ReadonlyArray<ConnectionTarget>, environmentId: EnvironmentId) {
  return targets.filter((target) => target.environmentId === environmentId);
}

function replaceRoutes(
  current: ReadonlyArray<ConnectionTarget>,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<ConnectionTarget>,
): ReadonlyArray<ConnectionTarget> {
  const firstIndex = current.findIndex((target) => target.environmentId === environmentId);
  const others = current.filter((target) => target.environmentId !== environmentId);
  const insertAt =
    firstIndex === -1
      ? others.length
      : current.slice(0, firstIndex).filter((target) => target.environmentId !== environmentId)
          .length;
  return [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)];
}

function awaitConnectionState(
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  environmentId: EnvironmentId,
  predicate: (state: SupervisorConnectionState) => boolean,
) {
  return Effect.gen(function* () {
    const current = yield* registry.state(environmentId);
    if (predicate(current)) {
      return current;
    }
    return yield* registry
      .stateChanges(environmentId)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  });
}

describe("EnvironmentRegistry routes", () => {
  const directorySource = {
    relayId: SelfHostedRelayId.make("relay-one"),
    key: "saved-relay-account",
  };
  const directorySnapshot = (
    ...environments: ReadonlyArray<
      readonly [
        EnvironmentId,
        SelfHostedRelayDirectoryDiscovery["environments"][number]["addressHints"],
      ]
    >
  ): SelfHostedRelayDirectoryDiscovery => ({
    version: 1,
    environments: environments.map(([environmentId, addressHints]) => ({
      version: 1,
      relayId: directorySource.relayId,
      environmentId,
      name: "Untrusted directory name",
      addressHints,
    })),
  });
  const directoryAddress = "https://directory.example.test/";
  const directoryHint = { kind: "public", httpBaseUrl: directoryAddress } as const;

  it.effect("requires an existing destination bearer and preserves the paired address", () =>
    Effect.gen(function* () {
      const unpaired = EnvironmentId.make("directory-only");
      const missing = new BearerConnectionTarget({
        ...BEARER_TARGET,
        connectionId: "missing-credential",
        environmentId: EnvironmentId.make("missing-credential"),
      });
      const harness = yield* makeHarness(
        [BEARER_TARGET, missing, REMOTE_TARGET],
        [
          BEARER_PROFILE,
          new BearerConnectionProfile({
            ...BEARER_PROFILE,
            ...missing,
            _tag: "BearerConnectionProfile",
          }),
        ],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
          directorySource,
          directorySnapshot(
            [unpaired, [directoryHint]],
            [missing.environmentId, [directoryHint]],
            [REMOTE_TARGET.environmentId, [directoryHint]],
            [
              BEARER_TARGET.environmentId,
              [
                directoryHint,
                { kind: "tailnet", httpBaseUrl: BEARER_PROFILE.httpBaseUrl + "/" },
                { kind: "tailnet", httpBaseUrl: "http://198.51.100.8:3773/" },
                { kind: "vpn", httpBaseUrl: "http://198.51.100.9:3773/" },
              ],
            ],
          ),
        );
        const entries = yield* SubscriptionRef.get(registry.entries);
        expect([...entries.keys()]).toEqual([
          BEARER_TARGET.environmentId,
          missing.environmentId,
          REMOTE_TARGET.environmentId,
        ]);
        expect(entries.get(missing.environmentId)?.alternateRoutes).toBeUndefined();
        expect(entries.get(REMOTE_TARGET.environmentId)?.alternateRoutes).toBeUndefined();
        const routes = connectionRoutes(entries.get(BEARER_TARGET.environmentId)!);
        expect(routes.map(routeHttpBaseUrl)).toEqual([
          BEARER_PROFILE.httpBaseUrl,
          directoryAddress,
        ]);
        expect(routes[0]).toEqual({ target: BEARER_TARGET, profile: Option.some(BEARER_PROFILE) });
        expect(routes[1]?.target.label).toBe(BEARER_TARGET.label);
        expect(Option.getOrNull(routes[1]!.profile)).toMatchObject({
          learned: true,
          verificationRequired: true,
        });
        expect(yield* registry.assertKnownAddress(routes[1]!).pipe(Effect.flip)).toMatchObject({
          reason: "configuration",
        });
        expect([...(yield* Ref.get(harness.storedCredentials))]).toEqual([
          [BEARER_TARGET.connectionId, BEARER_CREDENTIAL],
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "restores directory routes before discovery and withdraws only the refreshed source",
    () =>
      Effect.gen(function* () {
        const descriptorAddress = "https://descriptor.example.test/";
        const otherDirectoryAddress = "https://other-directory.example.test/";
        const otherSource = { ...directorySource, key: "another-saved-relay-account" };
        const harness = yield* makeHarness(
          [BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
          {
            directEndpoints: [{ kind: "lan", httpBaseUrl: descriptorAddress }],
            prepareRoute: (target) =>
              connectionRouteId(target) === BEARER_TARGET.connectionId
                ? new ConnectionBlockedError({
                    reason: "configuration",
                    detail: "Fixture offline.",
                  })
                : undefined,
          },
        );
        yield* Effect.gen(function* () {
          yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
            directorySource,
            directorySnapshot([BEARER_TARGET.environmentId, [directoryHint]]),
          );
          yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
            otherSource,
            directorySnapshot([
              BEARER_TARGET.environmentId,
              [{ kind: "public", httpBaseUrl: otherDirectoryAddress }],
            ]),
          );
        }).pipe(Effect.provide(harness.layer), Effect.scoped);

        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const addresses = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
            connectionRoutes(entries.get(BEARER_TARGET.environmentId)!).map(routeHttpBaseUrl);
          const restoredEntries = yield* SubscriptionRef.get(registry.entries);
          expect(addresses(restoredEntries)).toEqual([
            BEARER_PROFILE.httpBaseUrl,
            directoryAddress,
            otherDirectoryAddress,
          ]);
          yield* registry.start;
          const reported = yield* SubscriptionRef.changes(registry.entries).pipe(
            Stream.map(addresses),
            Stream.filter((urls) => urls.includes(descriptorAddress)),
            Stream.runHead,
          );
          expect(Option.getOrThrow(reported)).toEqual([
            BEARER_PROFILE.httpBaseUrl,
            directoryAddress,
            otherDirectoryAddress,
            descriptorAddress,
          ]);
          const restoredRoute = connectionRoutes(
            restoredEntries.get(BEARER_TARGET.environmentId)!,
          )[1]!;
          expect(yield* Ref.get(harness.connectedRoutes)).toEqual([
            connectionRouteId(restoredRoute.target),
          ]);
          const invalid = yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
            { ...directorySource, relayId: SelfHostedRelayId.make("unrelated-relay") },
            directorySnapshot([BEARER_TARGET.environmentId, []]),
          ).pipe(Effect.flip);
          expect(invalid).toMatchObject({ reason: "configuration" });
          expect(addresses(yield* SubscriptionRef.get(registry.entries))).toEqual(
            Option.getOrThrow(reported),
          );
          yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
            directorySource,
            directorySnapshot(),
          );
          expect(addresses(yield* SubscriptionRef.get(registry.entries))).toEqual([
            BEARER_PROFILE.httpBaseUrl,
            otherDirectoryAddress,
            descriptorAddress,
          ]);
          expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect(
    "ordinary learning in a stale runtime does not restore a withdrawn directory target",
    () =>
      Effect.gen(function* () {
        const descriptorAddress = "https://stale-tab-descriptor.example.test/";
        const otherDirectoryAddress = "https://stale-tab-independent.example.test/";
        const otherSource = { ...directorySource, key: "independent-directory" };
        const harness = yield* makeHarness(
          [BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
          { directEndpoints: [{ kind: "lan", httpBaseUrl: descriptorAddress }] },
        );
        const withRegistry = <A, E>(
          effect: Effect.Effect<A, E, EnvironmentRegistry.EnvironmentRegistry>,
        ) => effect.pipe(Effect.provide(Layer.fresh(harness.layer)));

        yield* withRegistry(
          EnvironmentRegistry.applyRelayDirectorySnapshot(
            directorySource,
            directorySnapshot([BEARER_TARGET.environmentId, [directoryHint]]),
          ).pipe(
            Effect.andThen(
              EnvironmentRegistry.applyRelayDirectorySnapshot(
                otherSource,
                directorySnapshot([
                  BEARER_TARGET.environmentId,
                  [{ kind: "public", httpBaseUrl: otherDirectoryAddress }],
                ]),
              ),
            ),
          ),
        );

        yield* withRegistry(
          Effect.gen(function* () {
            const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
            const addresses = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
              connectionRoutes(entries.get(BEARER_TARGET.environmentId)!).map(routeHttpBaseUrl);
            const staleEntry = (yield* SubscriptionRef.get(registry.entries)).get(
              BEARER_TARGET.environmentId,
            )!;
            const withdrawnTarget = connectionRoutes(staleEntry).find(
              (route) => routeHttpBaseUrl(route) === directoryAddress,
            )!.target;

            yield* withRegistry(
              EnvironmentRegistry.applyRelayDirectorySnapshot(directorySource, directorySnapshot()),
            );
            expect(yield* Ref.get(harness.storedTargets)).not.toContainEqual(withdrawnTarget);
            const renamed = new BearerConnectionTarget({
              ...BEARER_TARGET,
              label: "Current label",
            });
            yield* Ref.update(harness.storedTargets, (targets) =>
              targets.map((target) => (target === BEARER_TARGET ? renamed : target)),
            );

            yield* registry.start;
            yield* SubscriptionRef.changes(registry.entries).pipe(
              Stream.map(addresses),
              Stream.filter((urls) => urls.includes(descriptorAddress)),
              Stream.runHead,
            );
            const targets = yield* Ref.get(harness.storedTargets);
            expect(targets).not.toContainEqual(withdrawnTarget);
            expect(targets[0]).toEqual(renamed);
            const profiles = yield* Ref.get(harness.storedProfiles);
            expect(
              [...profiles.values()].map(
                (profile) => profile._tag === "BearerConnectionProfile" && profile.httpBaseUrl,
              ),
            ).toEqual([BEARER_PROFILE.httpBaseUrl, otherDirectoryAddress, descriptorAddress]);
            expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
          }),
        );
      }),
  );

  it.effect("withdraws a durable directory hint while its profile is unavailable", () =>
    Effect.gen(function* () {
      let bindingMatches = true;
      const otherSource = { ...directorySource, key: "independent-account" };
      const otherAddress = "https://independent-directory.example.test/";
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          directEndpoints: [],
          profileAvailable: (profile) =>
            profile._tag !== "BearerConnectionProfile" || !profile.learned || bindingMatches,
        },
      );
      yield* Effect.gen(function* () {
        yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
          directorySource,
          directorySnapshot([BEARER_TARGET.environmentId, [directoryHint]]),
        );
        yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
          otherSource,
          directorySnapshot([
            BEARER_TARGET.environmentId,
            [{ kind: "public", httpBaseUrl: otherAddress }],
          ]),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);

      const orphaned = new BearerConnectionProfile({
        ...BEARER_PROFILE,
        connectionId: "learned:previously-staged",
        learned: true,
        directorySource: JSON.stringify([directorySource.relayId, directorySource.key]),
      });
      yield* Ref.update(harness.storedProfiles, (profiles) =>
        new Map(profiles).set(orphaned.connectionId, orphaned),
      );

      bindingMatches = false;
      yield* Ref.update(harness.shellCache, (cache) =>
        new Map(cache).set(BEARER_TARGET.environmentId, CACHED_SNAPSHOT),
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entries = yield* SubscriptionRef.get(registry.entries);
        expect(connectionRoutes(entries.get(BEARER_TARGET.environmentId)!)).toHaveLength(1);
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
          directorySource,
          directorySnapshot(),
        );
        expect(yield* Ref.get(harness.connectedRoutes)).toEqual([BEARER_TARGET.connectionId]);
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        expect((yield* Ref.get(harness.shellCache)).get(BEARER_TARGET.environmentId)).toEqual(
          CACHED_SNAPSHOT,
        );
        expect(yield* Ref.get(harness.storedCredentials)).toEqual(
          new Map([[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]]),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);

      bindingMatches = true;
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entries = yield* SubscriptionRef.get(registry.entries);
        expect(
          connectionRoutes(entries.get(BEARER_TARGET.environmentId)!).map(routeHttpBaseUrl),
        ).toEqual([BEARER_PROFILE.httpBaseUrl, otherAddress]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
      expect([...(yield* Ref.get(harness.storedProfiles))].map(([, profile]) => profile)).toEqual([
        BEARER_PROFILE,
        expect.objectContaining({ httpBaseUrl: otherAddress }),
      ]);
    }),
  );

  it.effect.each(["withdrawal", "removal"] as const)(
    "leaves no staged directory profile after a failed save followed by %s",
    (cleanup) =>
      Effect.gen(function* () {
        let failRouteWrite = true;
        const storageError = new Persistence.ConnectionPersistenceError({
          operation: "set-connection-routes",
          message: "Fixture catalog write failed.",
        });
        const harness = yield* makeHarness(
          [BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
          {
            beforeLearnedRouteWrite: () =>
              failRouteWrite ? Effect.fail(storageError) : Effect.void,
          },
        );
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          expect(
            yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
              directorySource,
              directorySnapshot([BEARER_TARGET.environmentId, [directoryHint]]),
            ).pipe(Effect.flip),
          ).toEqual(storageError);
          expect(yield* Ref.get(harness.storedTargets)).toEqual([BEARER_TARGET]);
          expect([...(yield* Ref.get(harness.storedProfiles)).values()]).toEqual([BEARER_PROFILE]);
          failRouteWrite = false;
          if (cleanup === "withdrawal") {
            yield* EnvironmentRegistry.applyRelayDirectorySnapshot(
              directorySource,
              directorySnapshot(),
            );
          } else {
            yield* registry.remove(BEARER_TARGET.environmentId);
          }
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
        expect([...(yield* Ref.get(harness.storedProfiles)).values()]).toEqual(
          cleanup === "withdrawal" ? [BEARER_PROFILE] : [],
        );
      }),
  );

  const LAN_TARGET = new BearerConnectionTarget({
    environmentId: REMOTE_TARGET.environmentId,
    label: REMOTE_TARGET.label,
    connectionId: "bearer:lan",
  });
  const LAN_PROFILE = new BearerConnectionProfile({
    connectionId: LAN_TARGET.connectionId,
    environmentId: LAN_TARGET.environmentId,
    label: LAN_TARGET.label,
    httpBaseUrl: "http://192.168.1.10:3773/",
    wsBaseUrl: "ws://192.168.1.10:3773/",
  });
  const lanRegistration = (target = LAN_TARGET, profile = LAN_PROFILE) =>
    new BearerConnectionRegistration({ target, profile, credential: BEARER_CREDENTIAL });

  it.effect("adds a paired LAN route ahead of a relay instead of replacing it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([REMOTE_TARGET]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.register(lanRegistration());

        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          LAN_TARGET,
          REMOTE_TARGET,
        ]);
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(LAN_TARGET.environmentId);
        expect(entry?.target).toEqual(LAN_TARGET);
        expect(entry?.alternateRoutes?.map((route) => route.target)).toEqual([REMOTE_TARGET]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect.each([false, true])(
    "re-pairs the same address only if verification is preserved (required=%s)",
    (required) =>
      Effect.gen(function* () {
        const original = required
          ? new BearerConnectionProfile({ ...LAN_PROFILE, verificationRequired: true })
          : LAN_PROFILE;
        const harness = yield* makeHarness(
          [LAN_TARGET, REMOTE_TARGET],
          [original],
          [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
        );
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const repaired = new BearerConnectionTarget({
            ...LAN_TARGET,
            connectionId: "bearer:lan-again",
          });
          const result = yield* registry
            .register(
              lanRegistration(
                repaired,
                new BearerConnectionProfile({
                  ...LAN_PROFILE,
                  connectionId: repaired.connectionId,
                }),
              ),
            )
            .pipe(Effect.result);
          expect(result._tag).toBe(required ? "Failure" : "Success");

          expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual(
            [required ? LAN_TARGET : repaired, REMOTE_TARGET],
          );
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("clears only the removed alias when an explicit direct route remains", () =>
    Effect.gen(function* () {
      const alias = new BearerConnectionTarget({ ...LAN_TARGET, connectionId: "bearer:alias" });
      const origin = "https://alias.example.test";
      const aliasProfile = new BearerConnectionProfile({
        ...LAN_PROFILE,
        connectionId: alias.connectionId,
        httpBaseUrl: origin + "/",
        wsBaseUrl: "wss://alias.example.test/",
        verificationRequired: true,
      });
      const harness = yield* makeHarness(
        [LAN_TARGET, alias],
        [LAN_PROFILE, aliasProfile],
        [
          [LAN_TARGET.connectionId, BEARER_CREDENTIAL],
          [alias.connectionId, BEARER_CREDENTIAL],
        ],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRoute(alias.environmentId, alias.connectionId);
        expect(routesOf(yield* Ref.get(harness.storedTargets), alias.environmentId)).toEqual([
          LAN_TARGET,
        ]);
        expect(yield* Ref.get(harness.routeClears)).toEqual([[alias.environmentId, origin]]);
        expect(yield* Ref.get(harness.ownedDataClears)).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
