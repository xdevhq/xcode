import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopSshEnvironmentTarget,
} from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ConnectionResolver from "./resolver.ts";
import { VerifiedRoutePolicy } from "./verifiedRoute.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionTarget,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as RpcHttp from "../rpc/http.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
};
const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "development",
  hostname: "development.example.test",
  username: "developer",
  port: 22,
};

function catalogEntry(
  target: ConnectionTarget,
  profile: Option.Option<ConnectionProfile> = Option.none(),
): ConnectionCatalogEntry {
  return { target, profile, enabled: true };
}

const makeDependencies = Effect.fn("TestConnectionResolver.makeDependencies")((options?: {
  readonly profiles?: ReadonlyArray<ConnectionProfile>;
  readonly profileStore?: ConnectionProfileStore.ConnectionProfileStore["Service"];
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  readonly onCredentialRead?: (connectionId: string) => void;
  readonly authorizeBearer?: RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeBearer"];
  readonly primaryBearerToken?: string;
  readonly primaryBearerTokenForTarget?: ClientCapabilities.PrimaryEnvironmentAuth["Service"]["bearerTokenForTarget"];
  readonly prepareSsh?: ClientCapabilities.SshEnvironmentGateway["Service"]["prepare"];
  readonly descriptorProtocolVersion?: number | null | undefined;
}) => {
  const profiles = new Map(
    (options?.profiles ?? []).map((profile) => [profile.connectionId, profile]),
  );
  const credentials = new Map(options?.credentials ?? []);

  const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
    get: (connectionId) => Effect.succeed(Option.fromNullishOr(profiles.get(connectionId))),
    put: (profile) => Effect.sync(() => void profiles.set(profile.connectionId, profile)),
    remove: (connectionId) => Effect.sync(() => void profiles.delete(connectionId)),
  });
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (connectionId) =>
      Effect.sync(() => {
        options?.onCredentialRead?.(connectionId);
        return Option.fromNullishOr(credentials.get(connectionId));
      }),
    put: (connectionId, credential) =>
      Effect.sync(() => void credentials.set(connectionId, credential)),
    remove: (connectionId) => Effect.sync(() => void credentials.delete(connectionId)),
  });
  const remote = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
    authorizeBearer:
      options?.authorizeBearer ??
      ((input) =>
        Effect.succeed({
          environmentId: input.expectedEnvironmentId,
          label: "Authorized bearer environment",
          httpBaseUrl: input.httpBaseUrl,
          socketUrl: "wss://authorized.example.test/ws?wsTicket=bearer",
          httpAuthorization: {
            _tag: "Bearer" as const,
            token: input.bearerToken,
          },
        })),
    rememberCheckedDescriptor: () => Effect.void,
  });
  const ssh = ClientCapabilities.SshEnvironmentGateway.of({
    provision: () => Effect.die("unused"),
    prepare:
      options?.prepareSsh ??
      (() =>
        Effect.succeed({
          bootstrap: {
            target: SSH_TARGET,
            httpBaseUrl: "http://127.0.0.1:4010",
            wsBaseUrl: "ws://127.0.0.1:4010",
            pairingToken: null,
          },
          bearerToken: "ssh-bearer",
        })),
    disconnect: () => Effect.void,
  });

  const layerDependencies = Layer.mergeAll(
    RpcHttp.layerRemoteHttpClient((() =>
      Promise.resolve(
        Response.json({
          environmentId: ENVIRONMENT_ID,
          label: "Compatible environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          ...(options?.descriptorProtocolVersion === undefined
            ? { orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION }
            : options.descriptorProtocolVersion === null
              ? {}
              : { orchestrationProtocolVersion: options.descriptorProtocolVersion }),
          capabilities: { repositoryIdentity: true },
        }),
      )) satisfies typeof fetch),
    Layer.succeed(
      ConnectionProfileStore.ConnectionProfileStore,
      options?.profileStore ?? profileStore,
    ),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
    Layer.succeed(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({
        bearerToken: Effect.succeed(Option.fromNullishOr(options?.primaryBearerToken)),
        ...(options?.primaryBearerTokenForTarget === undefined
          ? {}
          : { bearerTokenForTarget: options.primaryBearerTokenForTarget }),
      }),
    ),
    Layer.succeed(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: { label: "Test Client", deviceType: "desktop", surface: "web" },
      }),
    ),
    Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, remote),
    Layer.succeed(ClientCapabilities.SshEnvironmentGateway, ssh),
  );

  return Effect.succeed(ConnectionResolver.layer.pipe(Layer.provide(layerDependencies)));
});

describe("ConnectionResolver", () => {
  it.effect.each([
    { route: "bearer", binding: "absent", supported: false, allowed: false },
    { route: "bearer", binding: "wrong-environment", supported: true, allowed: false },
    { route: "bearer", binding: "right", supported: false, allowed: false },
    { route: "wrong-websocket", binding: "right", supported: true, allowed: false },
    { route: "bearer", binding: "right", supported: true, allowed: true },
    { route: "directory", binding: "absent", supported: true, allowed: false },
    { route: "directory", binding: "wrong-origin", supported: true, allowed: false },
    { route: "directory", binding: "wrong-environment", supported: true, allowed: false },
    { route: "directory", binding: "right", supported: true, allowed: true },
    { route: "explicit", binding: "absent", supported: false, allowed: true },
    { route: "explicit", binding: "right", supported: true, allowed: true },
    { route: "explicit", binding: "right", supported: false, allowed: false },
    { route: "explicit", binding: "wrong-environment", supported: true, allowed: false },
    { route: "explicit-http", binding: "absent", supported: false, allowed: true },
    { route: "explicit-verified", binding: "absent", supported: true, allowed: false },
    { route: "explicit-verified", binding: "invalid", supported: true, allowed: false },
    { route: "explicit-verified", binding: "right", supported: false, allowed: false },
    { route: "explicit-verified", binding: "right", supported: true, allowed: true },
  ])("gates $route with $binding enrollment and support=$supported", (scenario) =>
    Effect.gen(function* () {
      const explicit = scenario.route.startsWith("explicit");
      const connectionId = explicit
        ? "paired"
        : `learned:${ENVIRONMENT_ID}:${ENDPOINT.httpBaseUrl}@paired`;
      const target = new BearerConnectionTarget({
        connectionId,
        environmentId: ENVIRONMENT_ID,
        label: "Test",
      });
      const entry = catalogEntry(
        target,
        Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: ENVIRONMENT_ID,
            label: target.label,
            ...ENDPOINT,
            ...(scenario.route === "explicit-http"
              ? { httpBaseUrl: "http://192.168.1.5:3773", wsBaseUrl: "ws://192.168.1.5:3773" }
              : {}),
            ...(scenario.route === "explicit-verified"
              ? { verificationRequired: true as const }
              : {}),
            ...(scenario.route === "wrong-websocket"
              ? { wsBaseUrl: "wss://other.example.test" }
              : {}),
            ...(scenario.route === "directory"
              ? { directorySource: "saved-relay", learned: true, verificationRequired: true }
              : {}),
          }),
        ),
      );
      const calls: string[] = [];
      const credentialReads: string[] = [];
      const layer = yield* makeDependencies({
        credentials: [["paired", new BearerConnectionCredential({ token: "saved" })]],
        onCredentialRead: (connectionId) => void credentialReads.push(connectionId),
        authorizeBearer: (input) =>
          Effect.sync(() => {
            calls.push(input.bearerToken);
            return {
              ...target,
              httpBaseUrl: input.httpBaseUrl,
              socketUrl: input.wsBaseUrl,
              httpAuthorization: { _tag: "Bearer" as const, token: input.bearerToken },
            };
          }),
      });
      const enforcement: string[] = [];
      const policy = Layer.succeed(VerifiedRoutePolicy, {
        readEnrollment: () =>
          Effect.succeed(
            scenario.binding === "absent"
              ? null
              : {
                  environmentId:
                    scenario.binding === "right" || scenario.binding === "wrong-origin"
                      ? ENVIRONMENT_ID
                      : "different-environment",
                  httpsOrigin:
                    scenario.binding === "wrong-origin"
                      ? "https://different.example.test"
                      : ENDPOINT.httpBaseUrl,
                  leafSpkiSha256: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
                },
          ),
        enforce: (binding) =>
          Effect.sync(() => {
            enforcement.push(binding.environmentId);
            return scenario.supported;
          }),
      });
      yield* Effect.gen(function* () {
        const resolver = yield* ConnectionResolver.ConnectionResolver;
        // The same entry drives initial connection, cached reconnect, and update preflight.
        const first = yield* resolver.prepare(entry).pipe(Effect.result);
        const reconnect = yield* resolver.prepare(entry).pipe(Effect.result);
        const update = yield* resolver.prepareForUpdate(entry).pipe(Effect.result);
        for (const result of [first, reconnect, update]) {
          expect(result._tag).toBe(scenario.allowed ? "Success" : "Failure");
          if (result._tag === "Failure") {
            expect(result.failure).toMatchObject({
              _tag: "ConnectionBlockedError",
              reason: "configuration",
            });
          }
        }
      }).pipe(Effect.provide(layer.pipe(Layer.provide(policy))));
      expect(calls).toEqual(scenario.allowed ? ["saved", "saved", "saved"] : []);
      expect(credentialReads).toEqual(scenario.allowed ? ["paired", "paired", "paired"] : []);
      expect(enforcement).toEqual(
        scenario.binding === "right" && scenario.route !== "wrong-websocket"
          ? [ENVIRONMENT_ID, ENVIRONMENT_ID, ENVIRONMENT_ID]
          : [],
      );
    }),
  );

  it.effect("refuses saved relay targets without dialing them", () =>
    Effect.gen(function* () {
      const layer = yield* makeDependencies({
        authorizeBearer: () => Effect.die("a relay target must not be dialed"),
      });
      const policy = Layer.succeed(VerifiedRoutePolicy, {
        readEnrollment: () => Effect.succeed(null),
        enforce: () => Effect.succeed(false),
      });
      yield* Effect.gen(function* () {
        const resolver = yield* ConnectionResolver.ConnectionResolver;
        const entry = catalogEntry(
          new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Test" }),
        );
        expect(yield* resolver.prepare(entry).pipe(Effect.flip)).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "unsupported",
        });
      }).pipe(Effect.provide(layer.pipe(Layer.provide(policy))));
    }),
  );

  it.effect(
    "pins primary credentials to the requested socket when the registered endpoint changes",
    () =>
      Effect.gen(function* () {
        const requestedTargets: ClientCapabilities.PrimaryEnvironmentCredentialTarget[] = [];
        const credentialReads: string[] = [];
        const targetA = new PrimaryConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "A",
          httpBaseUrl: "https://a.example.test",
          wsBaseUrl: "wss://a.example.test/nested/ws",
        });
        const targetB = new PrimaryConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "B",
          httpBaseUrl: "https://b.example.test",
          wsBaseUrl: "wss://b.example.test/ws",
        });
        const registeredTarget = yield* Ref.make(targetA);
        const layerBroker = yield* makeDependencies({
          primaryBearerToken: "must-not-fall-back",
          primaryBearerTokenForTarget: (requested) =>
            Effect.gen(function* () {
              requestedTargets.push(requested);
              const registered = yield* Ref.get(registeredTarget);
              if (new URL(requested.socketUrl).host !== new URL(registered.wsBaseUrl).host) {
                return yield* new ConnectionBlockedError({
                  reason: "configuration",
                  detail: "Attached credential target changed.",
                });
              }
              credentialReads.push(requested.socketUrl);
              return Option.none<string>();
            }),
          authorizeBearer: () =>
            Effect.die("rejected target must not fall back to ordinary credentials"),
        });
        const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.provide(layerBroker),
        );
        yield* Ref.set(registeredTarget, targetB);
        const error = yield* broker.prepare(catalogEntry(targetA)).pipe(Effect.flip);
        expect(error).toMatchObject({ reason: "configuration" });
        expect(requestedTargets[0]).toEqual({
          environmentId: ENVIRONMENT_ID,
          httpBaseUrl: targetA.httpBaseUrl,
          socketUrl:
            "wss://a.example.test/nested/ws?clientSurface=web&clientDeviceType=desktop&connectionMethod=direct",
        });
        expect(credentialReads).toEqual([]);
        const prepared = yield* broker.prepare(catalogEntry(targetB));
        expect(requestedTargets[1]?.httpBaseUrl).toBe(targetB.httpBaseUrl);
        expect(credentialReads).toHaveLength(1);
        expect(prepared.socketUrl).toContain("wss://b.example.test/ws?");
        expect(prepared.target).toBe(targetB);
      }),
  );

  it.effect("keeps effect-only primary credential providers compatible", () =>
    Effect.gen(function* () {
      const authorized: string[] = [];
      const layerBroker = yield* makeDependencies({
        primaryBearerToken: "ordinary-primary-token",
        authorizeBearer: (input) =>
          Effect.sync(() => {
            authorized.push(input.bearerToken);
            return {
              environmentId: input.expectedEnvironmentId,
              label: "Ordinary primary",
              httpBaseUrl: input.httpBaseUrl,
              socketUrl: `${input.wsBaseUrl}/ws?wsTicket=ordinary`,
              httpAuthorization: { _tag: "Bearer" as const, token: input.bearerToken },
            };
          }),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(layerBroker));
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        ...ENDPOINT,
      });
      const prepared = yield* broker.prepare(catalogEntry(target));
      expect(authorized).toEqual(["ordinary-primary-token"]);
      expect(prepared.httpAuthorization).toEqual({
        _tag: "Bearer",
        token: "ordinary-primary-token",
      });
      expect(prepared.target).toBe(target);
    }),
  );
});
