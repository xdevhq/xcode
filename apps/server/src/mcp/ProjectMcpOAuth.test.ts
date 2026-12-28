import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { McpServerId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { McpClientOAuthError } from "./McpClientOAuth.ts";
import { approve, oauthServer } from "./McpClientOAuth.testkit.ts";
import * as ProjectMcpOAuth from "./ProjectMcpOAuth.ts";
import * as ProjectMcpSecretStore from "./ProjectMcpSecretStore.ts";

const serverId = McpServerId.make("fixture");
const redirectOrigin = "http://127.0.0.1:4100";

const layer = ProjectMcpOAuth.layer.pipe(
  Layer.provideMerge(ProjectMcpSecretStore.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "xcode-mcp-sign-in-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const bindingFor = (resource: string): ProjectMcpOAuth.ProjectMcpOAuthServer => ({
  serverId,
  name: "Tickets",
  resource,
});

const begin = Effect.fnUntraced(function* (server: ProjectMcpOAuth.ProjectMcpOAuthServer) {
  const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
  yield* secrets.ensureOAuthStateOwner(server.serverId);
  return yield* (yield* ProjectMcpOAuth.ProjectMcpOAuth).begin({ server, redirectOrigin });
});

const answer = Effect.fnUntraced(function* (callback: URL | string) {
  const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
  const response = yield* oauth.completeCallback(new Request(callback));
  return { status: response.status, text: yield* Effect.promise(() => response.text()) };
});

const savedValues = Effect.gen(function* () {
  const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
  return yield* Effect.forEach(yield* secrets.listAuxiliarySecrets(serverId), (id) =>
    secrets.resolve(serverId, id),
  );
});

it.effect("signs in through the browser callback, tells sessions, and signs out", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const server = bindingFor(mock.url);
    const told: McpServerId[] = [];
    oauth.setAuthorizedHandler((id) => Effect.sync(() => void told.push(id)));
    assert.strictEqual(yield* oauth.status(server), "not-connected");

    const older = approve((yield* begin(server)).authorizationUrl);
    const callback = approve((yield* begin(server)).authorizationUrl);
    assert.strictEqual(
      callback.origin + callback.pathname,
      `${redirectOrigin}/oauth/project-mcp/callback`,
    );
    assert.strictEqual(yield* oauth.status(server), "authorization-pending");
    assert.strictEqual((yield* answer(older)).status, 400);
    assert.strictEqual((yield* answer(callback)).status, 200);
    assert.strictEqual((yield* answer(callback)).status, 400);
    assert.deepStrictEqual(told, [serverId]);
    assert.strictEqual(yield* oauth.status(server), "connected");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
    // The refreshed sign-in replaces the first; no older copy stays behind.
    assert.strictEqual((yield* savedValues).length, 1);

    yield* oauth.disconnect(server);
    assert.strictEqual(yield* oauth.status(server), "not-connected");
    assert.isUndefined(yield* oauth.accessToken(server));
    assert.deepStrictEqual(yield* savedValues, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a declined sign-in says so and is over", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const server = bindingFor(mock.url);
    const callback = approve((yield* begin(server)).authorizationUrl);
    callback.searchParams.delete("code");
    callback.searchParams.set("error", "access_denied");
    const declined = yield* answer(callback);
    assert.strictEqual(declined.status, 400);
    assert.include(declined.text, "was declined");
    assert.strictEqual(yield* oauth.status(server), "not-connected");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a server removed while its sign-in is open keeps no sign-in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
    const server = bindingFor(mock.url);
    yield* answer(approve((yield* begin(server)).authorizationUrl));
    const callback = approve((yield* begin(server)).authorizationUrl);
    yield* secrets.removeServer(serverId);
    // A session that is still open loses the sign-in with the server.
    assert.isUndefined(yield* oauth.accessToken(server));
    assert.strictEqual((yield* answer(callback)).status, 400);
    assert.isUndefined(yield* oauth.accessToken(server));
    assert.deepStrictEqual(yield* secrets.listServerIds(), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("asks for the access a server found missing at the next sign-in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const server = bindingFor(mock.url);
    yield* answer(approve((yield* begin(server)).authorizationUrl));
    yield* oauth.needsScope(server, "files:write");
    assert.strictEqual(yield* oauth.status(server), "error");
    // The sign-in still serves everything else.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    const { authorizationUrl } = yield* begin(server);
    assert.strictEqual(new URL(authorizationUrl).searchParams.get("scope"), "files:write");
    yield* answer(approve(authorizationUrl));
    assert.strictEqual(yield* oauth.status(server), "connected");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("over HTTPS, names itself by its client description where the issuer takes one", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ clientMetadata: true });
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const clientFrom = (origin: string) =>
      oauth
        .begin({ server: bindingFor(mock.url), redirectOrigin: origin })
        .pipe(
          Effect.map(({ authorizationUrl }) =>
            new URL(authorizationUrl).searchParams.get("client_id"),
          ),
        );
    assert.strictEqual(
      yield* clientFrom("https://xcode.example.test"),
      "https://xcode.example.test/oauth/project-mcp/client-metadata",
    );
    assert.strictEqual(yield* clientFrom(redirectOrigin), "registered");
    for (const unsafe of ["http://xcode.example.test", "https://user@xcode.example.test"])
      assert.include((yield* Effect.flip(clientFrom(unsafe))).detail, "over HTTPS");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reads a registered client's secret only when a sign-in sends it", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    let reads = 0;
    let locked = false;
    const server = {
      ...bindingFor(mock.url),
      client: {
        clientId: "mine",
        clientSecret: Effect.suspend(() => {
          reads += 1;
          return locked
            ? Effect.fail(
                new McpClientOAuthError({ server: "Tickets", detail: "Unlock the vault." }),
              )
            : Effect.succeed("client-secret");
        }),
      },
    };
    yield* answer(approve((yield* begin(server)).authorizationUrl));
    assert.deepStrictEqual(
      mock.tokenForms.map((form) => form.get("client_secret") ?? "basic"),
      ["basic"],
    );
    assert.isTrue(mock.tokenRequests[0]?.basic);
    reads = 0;
    // Opening settings must never ask the user to unlock anything.
    assert.strictEqual(yield* oauth.status(server), "connected");
    assert.strictEqual(reads, 0);

    locked = true;
    assert.strictEqual(yield* oauth.accessToken(server), "first");
    const refused = yield* Effect.flip(oauth.begin({ server, redirectOrigin }));
    assert.strictEqual(refused.detail, "Unlock the vault.");
    // The sign-in outlasts a vault that was locked when it came up for renewal.
    locked = false;
    assert.strictEqual(yield* oauth.accessToken(server), "second");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
/** A sign-in as X Code saved it before both server lists shared one service. */
const legacyRecord = (base: string, changes: object = {}) =>
  encodeJson({
    kind: "project-mcp-oauth",
    serverId,
    resource: `${base}/mcp`,
    issuer: base,
    redirectUrl: `${redirectOrigin}/oauth/project-mcp/callback`,
    tokensIssuedAt: 0,
    client: { client_id: "earlier-client", redirect_uris: [], issuer: base },
    tokens: {
      access_token: "earlier",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "r0",
    },
    discovery: {
      authorizationServerUrl: base,
      authorizationServerMetadata: {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        response_types_supported: ["code"],
      },
    },
    generation: "g",
    registration: {},
    ...changes,
  });

it.effect("moves an earlier sign-in over once, and refreshes it without a new sign-in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
    const server = bindingFor(mock.url);
    yield* secrets.ensureOAuthStateOwner(serverId);
    yield* secrets.createAuxiliarySecret(serverId, legacyRecord(mock.base));

    assert.strictEqual(yield* oauth.status(server), "connected");
    assert.strictEqual(yield* oauth.accessToken(server), "earlier");
    const moved = yield* savedValues;
    assert.strictEqual(moved.length, 1);
    assert.notInclude(moved[0], "project-mcp-oauth");

    // Stopped after saving the copy: the next read drops the old one and keeps the copy.
    yield* secrets.revokeOAuthState(serverId);
    yield* secrets.createAuxiliarySecret(serverId, legacyRecord(mock.base));
    yield* secrets.createAuxiliarySecret(serverId, moved[0]!);
    assert.strictEqual(yield* oauth.accessToken(server), "earlier");
    assert.deepStrictEqual(yield* savedValues, moved);

    yield* TestClock.adjust("2 hours");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(mock.tokenForms[0]?.get("refresh_token"), "r0");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each([
  { why: "for another address", changes: { resource: "https://elsewhere.example/mcp" } },
  { why: "for another issuer", changes: { issuer: "https://issuer.example" } },
  { why: "for a client since replaced", changes: { registration: { clientId: "earlier-client" } } },
  { why: "without a record of whose client it used", changes: { registration: undefined } },
])("an earlier sign-in $why needs a new one, and its token stays unused", ({ changes }) =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
    const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
    const server = bindingFor(mock.url);
    yield* secrets.ensureOAuthStateOwner(serverId);
    yield* secrets.createAuxiliarySecret(serverId, legacyRecord(mock.base, changes));
    assert.strictEqual(yield* oauth.status(server), "not-connected");
    assert.isUndefined(yield* oauth.accessToken(server));
    assert.deepStrictEqual(mock.grants, []);
    yield* answer(approve((yield* begin(server)).authorizationUrl));
    assert.strictEqual(yield* oauth.status(server), "connected");
    assert.strictEqual((yield* savedValues).length, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
