// oxlint-disable-next-line effecttsgo/node-builtin-import -- The HTTPS test server needs certificate bytes.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A peer with a certificate this machine does not trust.
import * as NodeHttps from "node:https";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { NodeServices } from "@effect/platform-node";
import { type ExecutionEnvironmentDescriptor, OrchestratorMcpFailure } from "@xcode/contracts";
import { expect, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Tool, Toolkit } from "effect/ai";
import {
  FetchHttpClient,
  HttpClient,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerVerifiedTransport from "./PeerVerifiedTransport.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

/** What B's probe saw: the calling client and the modes it may start work with. */
const Probe = Schema.Struct({ caller: Schema.String, modes: Schema.String });

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Always refuses.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

const probeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
  probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => {
        const modes = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          caller: scope.client?.label ?? "none",
          modes: `${modes.runtimeMode}/${modes.interactionMode}`,
        };
      }),
    ),
  ),
  refuse: McpToolAccess.reads(() =>
    Effect.fail(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such thread." }),
    ),
  ),
});

const serveB = (descriptor: ExecutionEnvironmentDescriptor) =>
  servePeer(descriptor, McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers));

/** Environment A, which links to B. */
const makeA = (
  descriptor: ExecutionEnvironmentDescriptor,
  secrets?: typeof ServerSecretStore.layer,
) =>
  layerLinkingEnvironment(descriptor, secrets).pipe(
    Layer.build,
    Effect.map((context) => ({
      links: Context.get(context, PeerLinks.PeerLinks),
      peer: Context.get(context, PeerMcpClient.PeerMcpClient),
      sql: Context.get(context, SqlClient.SqlClient),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
    })),
  );

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const probe = (
  a: Effect.Success<ReturnType<typeof makeA>>,
  limits: PeerMcpClient.PeerCallLimits = { runtimeMode: "full-access", interactionMode: "default" },
  tool = "probe",
) =>
  a.peer.call({
    environmentId: box.environmentId,
    tool,
    arguments: {},
    limits,
    success: Probe,
  });

const linkedSessions = (b: ServedPeer) => b.linkedSessions;

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
  );

it.effect("links with a pairing code, and the peer holds its agents to the limits they carry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);

      const refused = yield* a.links
        .link({ url: b.url, pairingCode: "not-a-code", access: "auto" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* linkedSessions(b)).toEqual([]);

      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect(linked).toMatchObject({
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        access: "auto",
      });
      // B lists the link under A's name, where it can be revoked.
      expect((yield* linkedSessions(b)).map((session) => session.client.label)).toEqual([
        "X Code · Laptop",
      ]);
      expect(
        (yield* a.links.list).map(({ environmentId, status }) => [environmentId, status]),
      ).toEqual([[box.environmentId, "reachable"]]);

      // The caller's limits narrow the link's access; they never widen it.
      expect(
        yield* probe(a, { runtimeMode: "approval-required", interactionMode: "plan" }),
      ).toEqual({ caller: "X Code · Laptop", modes: "approval-required/plan" });
      expect(yield* probe(a)).toEqual({ caller: "X Code · Laptop", modes: "auto/default" });

      // A refusal keeps the peer's reason.
      const notFound = yield* probe(a, undefined, "refuse").pipe(Effect.flip);
      expect(notFound).toMatchObject({ code: "thread_not_found", message: "No such thread." });

      // Linking again ends the session it replaces on B.
      const again = yield* b.auth.issuePairingCredential({
        access: "read-only",
        purpose: "peer-link",
      });
      yield* a.links.link({ url: b.url, pairingCode: again.credential, access: "read-only" });
      expect(yield* linkedSessions(b)).toHaveLength(1);

      // Unlinking ends the session on B too, instead of leaving a live credential behind.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* linkedSessions(b)).toEqual([]);

      // An address that now answers as another environment never receives the token.
      const other = yield* serveApart(descriptorOf("environment-other", "Other"));
      const relink = yield* b.auth.issuePairingCredential({ access: "auto", purpose: "peer-link" });
      yield* a.links.link({ url: b.url, pairingCode: relink.credential, access: "auto" });
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([other.url])}`;
      expect(yield* a.links.unlink(box.environmentId)).toEqual({
        removed: true,
        endedThere: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the peer names a linked environment by its current name after it is renamed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const renamable: { -readonly [K in keyof typeof laptop]: (typeof laptop)[K] } = { ...laptop };
      const a = yield* makeA(renamable);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        })).credential,
        access: "auto",
      });
      expect((yield* probe(a)).caller).toBe("X Code · Laptop");

      renamable.label = "Desk";
      expect((yield* probe(a)).caller).toBe("X Code · Desk");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("never follows a peer's redirect with the pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const elsewhere = yield* serveRaw((request) =>
        Ref.update(received, (seen) => [...seen, `${request.method} ${request.url}`]).pipe(
          Effect.as(HttpServerResponse.empty({ status: 404 })),
        ),
      );
      // Answers as B, then sends every linking request on to another address.
      const front = yield* serveRaw((request) =>
        request.url.startsWith("/.well-known/xcode/environment")
          ? HttpClient.get(`${b.url}${request.url}`).pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((body) =>
                HttpServerResponse.text(body, { contentType: "application/json" }),
              ),
              Effect.provide(FetchHttpClient.layer),
              Effect.orDie,
            )
          : Effect.succeed(
              HttpServerResponse.empty({
                status: 307,
                headers: { location: `${elsewhere}${request.url}` },
              }),
            ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links
        .link({ url: front, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(yield* Ref.get(received)).toEqual([]);
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never sends a link's token to an address that stops answering as that peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);
      expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

      // The address now answers as another environment, as a reused LAN address would.
      yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
      yield* Ref.set(b.bearers, []);
      const failed = yield* probe(a).pipe(Effect.flip);
      expect(failed.message).toContain("Box did not answer");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer asleep at every address as unreachable within one probe budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      // Another address of the same machine, asleep too.
      const wake = yield* Deferred.make<void>();
      const elsewhere = yield* serveRaw(() =>
        Deferred.await(wake).pipe(Effect.as(HttpServerResponse.empty({ status: 503 }))),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.millis(1999));
      expect(listing.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.millis(1));
      expect(listing.pollUnsafe()).toBeDefined();
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The served peer's address under a host name that is not this machine's own `localhost`. */
const byHostName = (peer: ServedPeer) => peer.url.replace("127.0.0.1", "localhost.");

const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];

/** The served peer's address under another host name, which the test's resolver decides. */
const underName = (peer: ServedPeer, host: string) => peer.url.replace("127.0.0.1", host);

/** One more link, listed under `label`, to an environment whose only address is `url`. */
const linkAlso = (a: Effect.Success<ReturnType<typeof makeA>>, url: string, label: string) => a.sql`
  INSERT INTO peer_environment_links (
    environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
    last_reached_at, last_error, fenced
  )
  SELECT ${`environment-${label}`}, secret_name, ${label}, ${JSON.stringify([url])}, access,
    linked_at, expires_at, last_reached_at, last_error, fenced
  FROM peer_environment_links WHERE environment_id = ${box.environmentId}
`;

it.effect("reaches a peer saved under a host name while other peers' names do not resolve", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const slow = Array.from({ length: 8 }, (_, index) => `asleep-${index}.tailnet.ts.net`);
      const stalled = new Map<string, (addresses: typeof LOOPBACK) => void>();
      const allStalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 32,
          lookup: (host) =>
            slow.includes(host)
              ? new Promise((resolve) => {
                  stalled.set(host, resolve);
                  if (stalled.size === slow.length) Deferred.doneUnsafe(allStalled, Effect.void);
                })
              : Promise.resolve(LOOPBACK),
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: byHostName(b), pairingCode: pairing.credential, access: "auto" });
      // Eight more links, listed before Box, whose names the resolver does not answer.
      for (const [index, host] of slow.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(allStalled);
      // A call goes through while all eight lookups are still held.
      expect((yield* probe(a)).caller).toContain("Laptop");
      // The resolver answers at last, with an address where another environment lives.
      for (const resolve of stalled.values()) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        ...slow.map(() => "unreachable"),
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reaches a peer by host name while unseen slow names are held and more names queue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const aliases = Array.from({ length: 8 }, (_, index) => `box-${index}.tailnet.ts.net`);
      const lookedUp: Array<string> = [];
      const sleepers = ["asleep-a.tailnet.ts.net", "asleep-b.tailnet.ts.net"];
      const release: Array<(addresses: typeof LOOPBACK) => void> = [];
      const stalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 3,
          lookup: (host) => {
            lookedUp.push(host);
            if (!sleepers.includes(host)) return Promise.resolve(LOOPBACK);
            return new Promise((resolve) => {
              release.push(resolve);
              if (release.length === sleepers.length) Deferred.doneUnsafe(stalled, Effect.void);
            });
          },
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: byHostName(b), pairingCode: pairing.credential, access: "auto" });
      for (const [index, host] of sleepers.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }
      // More names than may be looked up at once.
      for (const [index, host] of aliases.entries()) {
        yield* linkAlso(a, underName(b, host), `B alias ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      // The sleepers hold two of the three slots; the calls to Box queue for the third.
      expect((yield* probe(a)).caller).toContain("Laptop");
      for (const resolve of release) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(lookedUp).toEqual(expect.arrayContaining([...aliases, "localhost."]));
      expect(listed.map((link) => link.status)).toEqual([
        ...[...sleepers, ...aliases].map(() => "unreachable"),
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer through its relay after a noncanonical direct probe stalls", () =>
  Effect.gen(function* () {
    const canonicalOrigin = "https://canonical.example";
    const direct = "https://direct.example";
    const relay = "https://relay.example";
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "peer-probe-" });
    const relayCredentialPath = `${directory}/credential`;
    yield* fs.writeFileString(
      relayCredentialPath,
      `xcode-session-1.test-relay.1.${"a".repeat(43)}`,
      {
        mode: 0o600,
      },
    );
    const spkiSha256 = "A".repeat(43);
    const config = ConfigProvider.fromEnv({
      env: {
        XCODEAPP_PEER_ENROLLMENTS: JSON.stringify([
          {
            environmentId: box.environmentId,
            canonicalOrigin,
            routes: [
              { origin: relay, spkiSha256, relayCredentialPath },
              { origin: direct, spkiSha256 },
            ],
          },
        ]),
      },
    });
    const entered = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const observed: string[] = [];
    using _transport = vi
      .spyOn(PeerVerifiedTransport, "make")
      .mockImplementation(({ aliasOrigin }) =>
        HttpClient.make((request, url) => {
          if (aliasOrigin === direct) {
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
            );
          }
          observed.push(url.pathname);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                url.pathname === "/.well-known/xcode/environment"
                  ? box
                  : {
                      resource: `${canonicalOrigin}/mcp`,
                      authorization_servers: [canonicalOrigin],
                      scopes_supported: [],
                      bearer_methods_supported: ["header"],
                      resource_name: box.label,
                    },
              ),
            ),
          );
        }),
      );
    const credential = new TextEncoder().encode(
      JSON.stringify({ canonicalOrigin, token: "peer-token" }),
    );
    const secrets = Layer.mock(ServerSecretStore.ServerSecretStore)({
      get: () => Effect.succeedSome(credential),
    });
    const context = yield* layerLinkingEnvironment(laptop, secrets).pipe(
      Layer.provide(ConfigProvider.layer(config)),
      Layer.build,
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* sql`
      INSERT INTO peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
      ) VALUES (
        ${box.environmentId}, 'test-secret', ${box.label}, ${JSON.stringify([direct])}, 'auto',
        '1970-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 1
      )
    `;
    const links = Context.get(context, PeerLinks.PeerLinks);
    const listing = yield* links.list.pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    yield* TestClock.adjust(Duration.millis(1999));
    expect(yield* Deferred.isDone(stopped)).toBe(false);
    expect(observed).toEqual([]);
    yield* TestClock.adjust(Duration.millis(1));
    expect(yield* Deferred.isDone(stopped)).toBe(true);
    yield* TestClock.adjust(Duration.seconds(1));
    expect((yield* Fiber.join(listing)).map((link) => link.status)).toEqual(["reachable"]);
    expect(observed).toEqual([
      "/.well-known/xcode/environment",
      "/.well-known/oauth-protected-resource/mcp",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("uses the approved peer resource until another address is explicitly approved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const primary = yield* serveB(box);
      const alternate = yield* serveApart(box);
      const a = yield* makeA(laptop);
      const pairing = yield* primary.auth.issuePairingCredential();
      yield* a.links.link({
        url: primary.url,
        alternateUrls: [alternate.url],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* probe(a);
      expect((yield* Ref.get(primary.bearers)).length).toBeGreaterThan(0);
      expect(yield* Ref.get(alternate.bearers)).toEqual([]);

      yield* Ref.set(primary.asleep, true);
      const call = yield* probe(a).pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.take(primary.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      const result = yield* Fiber.join(call);
      expect(result.message).toContain("Link it again");
      expect(yield* Ref.get(alternate.bearers)).toEqual([]);

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(primary.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      expect((yield* Fiber.join(listing)).map((link) => link.status)).toEqual(["unreachable"]);

      const reapproval = yield* alternate.auth.issuePairingCredential();
      yield* a.links.link({
        url: alternate.url,
        alternateUrls: [primary.url],
        pairingCode: reapproval.credential,
        access: "auto",
      });
      yield* probe(a);
      expect((yield* Ref.get(alternate.bearers)).length).toBeGreaterThan(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Answers as Box once `release` completes, counting the descriptor requests it holds. */
const serveHeld = Effect.gen(function* () {
  const held = yield* Queue.unbounded<void>();
  const release = yield* Deferred.make<void>();
  const requests = yield* Ref.make(0);
  yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
  const url = yield* serveRaw((request) =>
    Effect.gen(function* () {
      if (request.url === "/ping") return HttpServerResponse.empty();
      if (!request.url.startsWith("/.well-known/xcode/environment")) {
        return HttpServerResponse.jsonUnsafe({ error: "invalid_grant" }, { status: 400 });
      }
      yield* Ref.update(requests, (count) => count + 1);
      yield* Queue.offer(held, undefined);
      yield* Deferred.await(release);
      return HttpServerResponse.jsonUnsafe(box);
    }),
  );
  return {
    url,
    requests,
    release: Deferred.succeed(release, undefined),
    twoHeld: Effect.andThen(Queue.take(held), Queue.take(held)),
    // A request sent before this one has reached the server by the time it is answered.
    settle: HttpClient.get(`${url}/ping`).pipe(Effect.provide(FetchHttpClient.layer)),
  };
});

it.effect("shares two probe slots across simultaneous lookups of a peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      const slow = yield* serveHeld;
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([slow.url])}`;

      const resolve = a.links
        .resolve(box.environmentId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const first = yield* resolve;
      const second = yield* resolve;
      yield* slow.twoHeld;
      const third = yield* resolve;
      yield* slow.settle;
      expect(yield* Ref.get(slow.requests)).toBe(2);

      yield* slow.release;
      const resolved = yield* Fiber.joinAll([first, second, third]);
      expect(resolved.map((peer) => peer.url)).toEqual([slow.url, slow.url, slow.url]);
      expect(yield* Ref.get(slow.requests)).toBe(3);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("bounds initial descriptor discovery before the environment identity is known", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeA(laptop);
      const slow = yield* serveHeld;
      const discover = a.links
        .link({ url: slow.url, pairingCode: "unredeemable", access: "auto" })
        .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
      const first = yield* discover;
      const second = yield* discover;
      yield* slow.twoHeld;
      const third = yield* discover;
      yield* slow.settle;
      expect(yield* Ref.get(slow.requests)).toBe(2);
      yield* slow.release;
      yield* Fiber.joinAll([first, second, third]);
      expect(yield* Ref.get(slow.requests)).toBe(3);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the agent to link again once the peer revokes the link or it expires", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);

      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      const revoked = yield* probe(a).pipe(Effect.flip);
      expect(revoked.code).toBe("capability_denied");
      expect(revoked.message).toContain("revoked there");

      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      // A link made with a peer that later answers without the fence, as
      // one made before the fence or a peer moved back to such a version.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      yield* Ref.set(b.bearers, []);
      const unfenced = yield* probe(a).pipe(Effect.flip);
      expect(unfenced.code).toBe("capability_denied");
      expect(unfenced.message).toContain("cannot keep a linked agent's limits");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      // A link stored before links were marked: its session there is not a
      // link's, so the peer would not fence its work even though it can.
      yield* a.sql`UPDATE peer_environment_links SET fenced = 0`;
      // Linking again is its only way back, as for an expired link.
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      const legacy = yield* probe(a).pipe(Effect.flip);
      expect(legacy.code).toBe("capability_denied");
      expect(legacy.message).toContain("Link it again");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* probe(a);

      yield* TestClock.adjust(Duration.days(31));
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      expect(yield* a.links.names).toEqual([]);
      yield* Ref.set(b.bearers, []);
      const expired = yield* probe(a).pipe(Effect.flip);
      expect(expired.code).toBe("capability_denied");
      expect(expired.message).toContain("expired");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses to link itself, plain http off this machine and the tailnet, or a peer that cannot hold a linked agent to its limits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(
          descriptorOf("environment-box", "Box", { mcpModeLimitHeader: false }),
        );
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const older = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(older.reason).toBe("incompatible");
        // Nor one whose link's work could reach the user's own threads there.
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
        const unfenced = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(unfenced.reason).toBe("incompatible");

        // Plain http to a LAN address would carry the code and token in clear.
        const lan = yield* a.links
          .link({
            url: "http://192.168.1.20:3773",
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lan.message).toContain("plain http");
        const lanAlternate = yield* a.links
          .link({
            url: b.url,
            alternateUrls: ["http://192.168.1.20:3773"],
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lanAlternate.message).toContain("plain http");

        yield* Ref.set(b.descriptor, laptop);
        const self = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(self.reason).toBe("self");
        // Neither attempt spent the pairing code on a session.
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("linking a picked machine requires confirmation and never substitutes an alternate", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      const input = {
        url: impostor.url,
        alternateUrls: [b.url],
        pairingCode: pairing.credential,
        access: "auto" as const,
        expectedEnvironmentId: box.environmentId,
      };
      const unconfirmed = yield* a.links.link(input).pipe(Effect.flip);
      expect(unconfirmed.reason).toBe("pairing_rejected");
      const mismatched = yield* a.links
        .link({ ...input, addressConfirmed: true })
        .pipe(Effect.flip);
      expect(mismatched.reason).toBe("unreachable");
      expect(yield* linkedSessions(b)).toEqual([]);
      const linked = yield* a.links.link({
        ...input,
        url: b.url,
        alternateUrls: [impostor.url],
        addressConfirmed: true,
      });
      expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [b.url] });
      // A picked machine is never linked at this machine's own loopback.
      const own = yield* a.links
        .link({
          url: b.url.replace("127.0.0.1", "localhost"),
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          addressConfirmed: true,
        })
        .pipe(Effect.flip);
      expect(own.message).toContain("is this machine");
      yield* probe(a);
      expect(yield* linkedSessions(impostor)).toEqual([]);
      expect(yield* Ref.get(impostor.bearers)).toEqual([]);
      expect((yield* linkedSessions(b)).length).toBe(1);

      // An address alone that answers as the linked box never takes over its link.
      yield* Ref.set(impostor.descriptor, box);
      const second = yield* impostor.auth.issuePairingCredential();
      const taken = yield* a.links
        .link({ url: impostor.url, pairingCode: second.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(taken.message).toContain("already linked");
      expect(yield* linkedSessions(impostor)).toEqual([]);
      expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);
      // The address the link already has still renews it.
      const renewal = yield* b.auth.issuePairingCredential();
      expect(
        yield* a.links.link({ url: b.url, pairingCode: renewal.credential, access: "auto" }),
      ).toMatchObject({ urls: [b.url] });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("linking an address with nothing listening says so, unlike one that is not X Code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Any test worker can reuse a closed ephemeral port; port 2 is privileged and outside that range.
      const closed = "http://127.0.0.1:2";
      const notXcode = yield* serveRaw(() =>
        Effect.succeed(
          HttpServerResponse.text("<h1>Not Found</h1>", { status: 404, contentType: "text/html" }),
        ),
      );
      const a = yield* makeA(laptop);
      const linking = (url: string) =>
        a.links.link({ url, pairingCode: "unused", access: "auto" }).pipe(Effect.flip);
      expect((yield* linking(closed)).message).toBe(`${closed} did not answer (ECONNREFUSED).`);
      expect((yield* linking(notXcode)).message).toBe(
        `${notXcode} answered, but not as an X Code environment this version understands.`,
      );
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** An https listener whose certificate this machine does not trust. */
const serveUntrusted = Layer.build(
  Layer.fresh(
    NodeHttpServer.layerServer(
      () =>
        NodeHttps.createServer({
          key: NodeFS.readFileSync(new URL("./fixtures/localhost-key.pem", import.meta.url)),
          cert: NodeFS.readFileSync(new URL("./fixtures/localhost-cert.pem", import.meta.url)),
        }),
      { port: 0, host: "127.0.0.1" },
    ),
  ),
).pipe(
  Effect.map((server) => {
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
    return `https://127.0.0.1:${address.port}`;
  }),
);

it.effect("names an untrusted certificate instead of calling the peer something else", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const untrusted = yield* serveUntrusted;
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({ url: untrusted, pairingCode: "unused", access: "auto" })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unreachable");
      expect(failed.message).toContain("certificate this machine rejected");
      expect(failed.message).toContain("DEPTH_ZERO_SELF_SIGNED_CERT");
      expect(yield* a.links.list).toEqual([]);

      const b = yield* serveB(box);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [untrusted],
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
