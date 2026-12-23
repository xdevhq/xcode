import { EnvironmentId } from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

describe("ConnectionDriver", () => {
  describe("relay refusals", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const relay = {
      target: new RelayConnectionTarget(environment),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "relay",
        via: "relay",
        detail: "The relay does not forward connections to this host.",
      }),
    };
    const unlinkedRelay = {
      ...relay,
      failure: new ConnectionBlockedError({
        reason: "authentication",
        hop: "relay",
        via: "relay",
        failureCause: "hosted_relay_admission_required",
        detail: "The relay requires admission for this device.",
      }),
    };
    const unreachable = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "unreachable" }),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };
    const refused = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "refused" }),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      }),
    };

    it.effect.each([
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
      {
        name: "allows retries when the relay refuses for another reason",
        primary: unreachable,
        alternates: [unlinkedRelay],
        expected: unreachable.failure,
      },
      {
        name: "keeps a direct route's host refusal when a second direct route is unreachable",
        primary: refused,
        alternates: [unreachable, relay],
        expected: refused.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );
  });
});

it.effect("re-prepares a saved route after reconnect while the relay is unavailable", () =>
  Effect.gen(function* () {
    const expected = {
      environmentId: EnvironmentId.make("environment-1"),
      label: "Test environment",
    };
    const httpBaseUrl = "https://cached.example.test";
    const wsBaseUrl = "wss://cached.example.test";
    const direct = {
      target: new BearerConnectionTarget({ ...expected, connectionId: "cached" }),
      profile: Option.some(
        new BearerConnectionProfile({
          ...expected,
          connectionId: "cached",
          httpBaseUrl,
          wsBaseUrl,
        }),
      ),
    };
    const entry: ConnectionCatalogEntry = {
      ...direct,
      enabled: true,
      alternateRoutes: [{ target: new RelayConnectionTarget(expected), profile: Option.none() }],
    };
    const freshKey = yield* Ref.make(true);
    const opened = yield* Ref.make<ReadonlyArray<string>>([]);
    const descriptorReads: Array<{ url: string; cache: RequestCache | undefined }> = [];
    const http = FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(FetchHttpClient.Fetch, async (url, init) => {
          descriptorReads.push({ url: String(url), cache: init?.cache });
          // The wrong key can advertise the same public ID.
          return Response.json({
            ...expected,
            serverVersion: "0.0.0-test",
            platform: { os: "linux", arch: "x64" },
            capabilities: { repositoryIdentity: true },
          });
        }),
      ),
    );
    const driver = yield* ConnectionDriver.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          http,
          Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
            rememberCheckedDescriptor: () => Effect.void,
          }),
          Layer.mock(ConnectionResolver.ConnectionResolver)({
            prepare: ({ target }) =>
              Effect.gen(function* () {
                if (target._tag === "RelayConnectionTarget") {
                  return yield* new ConnectionTransientError({
                    reason: "endpoint-unavailable",
                    detail: "Fixture relay offline",
                  });
                }
                if (!(yield* Ref.get(freshKey))) {
                  return yield* new ConnectionBlockedError({
                    reason: "configuration",
                    detail: "Fixture TLS key mismatch",
                  });
                }
                return {
                  ...expected,
                  target,
                  httpBaseUrl,
                  socketUrl: wsBaseUrl + "/ws",
                  httpAuthorization: { _tag: "Bearer", token: "saved session" },
                } satisfies PreparedConnection;
              }),
          }),
          Layer.mock(RpcSession.RpcSessionFactory)({
            connect: ({ socketUrl }) =>
              Ref.update(opened, (urls) => [...urls, socketUrl]).pipe(
                Effect.andThen(
                  new ConnectionTransientError({
                    reason: "transport",
                    detail: "Fixture closed the established route",
                  }),
                ),
              ),
          }),
        ),
      ),
    );

    // Preparing is the injectable boundary. The loopback TLS proof exercises the actual pin.
    const connect = driver.connect(entry, () => Effect.void).pipe(Effect.scoped, Effect.flip);
    expect((yield* connect).reason).toBe("transport");
    expect(yield* Ref.get(opened)).toEqual([wsBaseUrl + "/ws"]);
    yield* Ref.set(freshKey, false);
    expect((yield* connect).reason).toBe("endpoint-unavailable");
    expect(yield* Ref.get(opened)).toEqual([wsBaseUrl + "/ws"]);
    expect(descriptorReads).toEqual(
      Array.from({ length: 2 }, () => ({
        url: httpBaseUrl + "/.well-known/xcode/environment",
        cache: "no-store",
      })),
    );
  }),
);
