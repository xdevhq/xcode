import {
  AuthStandardClientScopes,
  EnvironmentId,
  type AuthEnvironmentScope,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RpcHttp from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget, ConnectionBlockedError } from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import { preparePairingRegistration } from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import { entryWithRoutes, mergeLearnedRoutes } from "./routes.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { VerifiedRoutePolicy } from "./verifiedRoute.ts";

const layerClientPresentation = Layer.succeed(
  ClientCapabilities.ClientPresentation,
  ClientCapabilities.ClientPresentation.of({
    metadata: {
      label: "X Code Test",
      deviceType: "desktop",
      os: "Test OS",
    },
  }),
);

function layerPairingHttp(
  calls: Array<{ readonly url: string; readonly init: RequestInit }>,
  options?: {
    readonly failDescriptor?: boolean;
    readonly failExchange?: boolean;
    readonly protocolVersion?: number;
    readonly selfUpdate?: boolean;
    readonly grantScopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly exchangeGate?: { readonly reached: () => void; readonly release: Promise<void> };
  },
) {
  const grantScopes = options?.grantScopes ?? AuthStandardClientScopes;
  let sessionScopes: ReadonlyArray<string> = [];
  const fetchFn = ((input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });

    if (url.endsWith("/.well-known/xcode/environment")) {
      if (options?.failDescriptor === true) {
        return Promise.resolve(
          Response.json({ message: "descriptor unavailable" }, { status: 503 }),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "environment-paired",
          label: "Paired environment",
          platform: {
            os: "linux",
            arch: "x64",
          },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: options?.protocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: {
            repositoryIdentity: true,
            ...(options?.selfUpdate === true ? { serverSelfUpdate: "boot-service" } : {}),
          },
        }),
      );
    }

    if (url.endsWith("/oauth/token")) {
      if (options?.failExchange === true) {
        return Promise.resolve(
          Response.json(
            {
              _tag: "EnvironmentAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_credential",
              traceId: "trace-pairing-test",
            },
            { status: 401 },
          ),
        );
      }
      const body =
        init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body);
      const requestedScope = new URLSearchParams(body).get("scope");
      sessionScopes = requestedScope === null ? grantScopes : requestedScope.split(" ");
      if (!sessionScopes.every((scope) => grantScopes.some((granted) => granted === scope))) {
        return Promise.resolve(
          Response.json(
            {
              _tag: "EnvironmentRequestInvalidError",
              code: "invalid_request",
              reason: "scope_not_granted",
              traceId: "pairing-scope-test",
            },
            { status: 400 },
          ),
        );
      }
      const granted = Response.json({
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3600,
        scope: sessionScopes.join(" "),
      });
      const gate = options?.exchangeGate;
      if (gate === undefined) return Promise.resolve(granted);
      gate.reached();
      return gate.release.then(() => granted);
    }

    if (url.endsWith("/api/auth/session")) {
      return Promise.resolve(
        Response.json({
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "xcode_session",
          },
          scopes: sessionScopes,
          sessionMethod: "bearer-access-token",
        }),
      );
    }

    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof fetch;

  return RpcHttp.layerRemoteHttpClient(fetchFn);
}

function layerPairingOnboarding(
  options?: Parameters<typeof layerPairingHttp>[1],
  calls: Array<{ readonly url: string; readonly init: RequestInit }> = [],
  provision?: ClientCapabilities.SshEnvironmentGateway["Service"]["provision"],
  savedCredential?: BearerConnectionCredential,
) {
  const dependencies = Layer.mergeAll(
    layerClientPresentation,
    layerPairingHttp(calls, options),
    Layer.mock(Persistence.ConnectionTargetStore)({
      list: Effect.succeed([]),
      listDisabled: Effect.succeed([]),
      listPinned: Effect.succeed([]),
      listLastConnectedRoutes: Effect.succeed(new Map()),
    }),
    Layer.mock(Persistence.ConnectionRegistrationStore)({
      register: () => Effect.void,
      setEnabled: () => Effect.void,
    }),
    Layer.mock(Persistence.EnvironmentCacheStore)({}),
    Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({}),
    Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({
      get: () => Effect.succeed(Option.fromUndefinedOr(savedCredential)),
      put: () => Effect.void,
    }),
    Layer.mock(ClientCapabilities.SshEnvironmentGateway)(provision ? { provision } : {}),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
    ),
    Layer.mock(ConnectionDriver.ConnectionDriver)({ connect: () => Effect.never }),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
    ),
  );
  return Onboarding.layer.pipe(
    Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))),
  );
}

const PAIRED_ENVIRONMENT_ID = EnvironmentId.make("environment-paired");
const PAIRING_INPUT = { host: "remote.example.test", pairingCode: "pairing-token" };
const PAIRED_PROFILE = new BearerConnectionProfile({
  connectionId: "bearer:environment-paired:https://remote.example.test",
  environmentId: PAIRED_ENVIRONMENT_ID,
  label: "Paired environment",
  httpBaseUrl: "https://remote.example.test/",
  wsBaseUrl: "wss://remote.example.test/",
});

describe("connection onboarding", () => {
  it.effect.each([false, true])(
    "requires verified enrollment before pairing (present=%s)",
    (enrolled) =>
      Effect.gen(function* () {
        const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const result = yield* preparePairingRegistration({
          ...PAIRING_INPUT,
          expectedEnvironmentId: PAIRED_ENVIRONMENT_ID,
          verificationRequired: true,
        }).pipe(
          Effect.provide(layerPairingOnboarding(undefined, calls)),
          Effect.provideService(VerifiedRoutePolicy, {
            readEnrollment: (httpsOrigin) =>
              Effect.succeed(
                enrolled ? { httpsOrigin, environmentId: PAIRED_ENVIRONMENT_ID } : null,
              ),
            enforce: () => Effect.succeed(true),
          }),
          Effect.result,
        );
        if (enrolled) {
          expect(result).toMatchObject({
            _tag: "Success",
            success: {
              profile: { verificationRequired: true },
              credential: { token: "bearer-token" },
            },
          });
          expect(calls).toHaveLength(2);
        } else {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "ConnectionBlockedError", reason: "configuration" },
          });
          expect(calls).toEqual([]);
        }
      }),
  );

  it.effect(
    "blocks explicit relay pairing before reading even its descriptor without admission",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const blocked = new ConnectionBlockedError({
          reason: "authentication",
          hop: "relay",
          detail: "Hosted relay admission is required.",
        });
        const result = yield* preparePairingRegistration(PAIRING_INPUT).pipe(
          Effect.provide(layerPairingOnboarding(undefined, calls)),
          Effect.provideService(VerifiedRoutePolicy, {
            readEnrollment: () =>
              Effect.succeed({
                httpsOrigin: new URL(PAIRED_PROFILE.httpBaseUrl).origin,
                environmentId: PAIRED_ENVIRONMENT_ID,
                transportRole: "relay",
              }),
            enforce: () => Effect.succeed(true),
            requireAdmission: () => Effect.fail(blocked),
          }),
          Effect.result,
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: blocked });
        expect(calls).toEqual([]);
      }),
  );

  it.effect("edits the paired bearer when a learned LAN route comes first", () =>
    Effect.gen(function* () {
      const target = new BearerConnectionTarget({
        environmentId: PAIRED_ENVIRONMENT_ID,
        connectionId: PAIRED_PROFILE.connectionId,
        label: PAIRED_PROFILE.label,
      });
      const paired = { target, profile: Option.some(PAIRED_PROFILE) };
      const entry = { ...paired, enabled: true };
      const routes = mergeLearnedRoutes({
        entry,
        activeRoute: paired,
        reported: [{ httpBaseUrl: "https://192.168.1.10:3773" }],
        allowInsecure: false,
      })!;
      expect(routes[0]?.target).not.toBe(target);
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map([[PAIRED_ENVIRONMENT_ID, entryWithRoutes(entry, routes)]]));
      const registrations: Array<BearerConnectionRegistration> = [];
      const lookups: Array<string> = [];
      const onboarding = yield* Onboarding.make.pipe(
        Effect.provideService(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            ...(yield* EnvironmentRegistry.EnvironmentRegistry),
            entries,
            register: (registration) =>
              Effect.sync(() => {
                expect(registration._tag).toBe("BearerConnectionRegistration");
                if (registration._tag === "BearerConnectionRegistration") {
                  registrations.push(registration);
                }
                return true;
              }),
          }),
        ),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, {
          ...(yield* ConnectionCredentialStore.ConnectionCredentialStore),
          get: (connectionId) =>
            Effect.sync(() => {
              lookups.push(connectionId);
              return connectionId === target.connectionId
                ? Option.some(new BearerConnectionCredential({ token: "paired-token" }))
                : Option.none();
            }),
        }),
      );

      yield* onboarding.updateBearer({
        environmentId: PAIRED_ENVIRONMENT_ID,
        httpBaseUrl: PAIRED_PROFILE.httpBaseUrl,
      });

      expect(lookups).toEqual([target.connectionId]);
      expect(registrations).toMatchObject([
        {
          target: { connectionId: target.connectionId, label: target.label },
          credential: { token: "paired-token" },
        },
      ]);
    }).pipe(Effect.provide(layerPairingOnboarding())),
  );
});
