import {
  McpServerId,
  parseProjectMcpOAuthAuthorizationUrl,
  type ProjectMcpCredentialRef,
  type ProjectMcpOAuthBeginResult,
  type ProjectMcpOAuthStatus,
  type ResolvedProjectMcpServer,
} from "@xcode/contracts";
import * as KeyedLock from "@xcode/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as McpClientOAuth from "./McpClientOAuth.ts";
import type { McpServerSignIn } from "./mcpCredentialFetch.ts";
import * as McpCredentialSources from "./McpCredentialSources.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import * as ProjectMcpSecretStore from "./ProjectMcpSecretStore.ts";

const parseProjectMcpOAuthOrigin = (origin: string): string | undefined => {
  const url = parseCredentialDestination(origin);
  return url !== undefined && url.pathname === "/" && url.search === "" && url.hash === ""
    ? url.origin
    : undefined;
};

/** One Resources server as its sign-in needs it. `serverId` names one definition of the server. */
export interface ProjectMcpOAuthServer {
  readonly serverId: McpServerId;
  readonly name: string;
  readonly resource: string;
  /** The client the user registered; X Code registers its own without one. */
  readonly client?: {
    readonly clientId: string;
    readonly clientSecret?: Effect.Effect<string, McpClientOAuth.McpClientOAuthError>;
    readonly issuer?: string;
    readonly tokenEndpoint?: string;
  };
}

/** What a server's sign-in needs; none for a server without one. */
export const makeServerBinding = Effect.gen(function* () {
  const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
  const sources = yield* McpCredentialSources.McpCredentialSources;
  const readSecret = Effect.fn("ProjectMcpOAuth.readClientSecret")(function* (
    server: Pick<ResolvedProjectMcpServer, "id" | "name">,
    credential: ProjectMcpCredentialRef,
  ) {
    const fail = (detail: string) =>
      new McpClientOAuth.McpClientOAuthError({ server: server.name, detail });
    if (credential.source === undefined)
      return yield* secrets
        .resolve(server.id, credential.id)
        .pipe(
          Effect.mapError(() =>
            fail(`The client secret of ${server.name} is unavailable. Enter it again.`),
          ),
        );
    const { values } = yield* sources
      .read([credential])
      .pipe(Effect.mapError((error) => fail(error.detail)));
    return values.get(credential.id)!;
  });
  return (
    server: Pick<ResolvedProjectMcpServer, "id" | "name" | "transport">,
  ): ProjectMcpOAuthServer | undefined => {
    const { transport } = server;
    if (transport.type === "stdio" || transport.authorization.type !== "oauth") return undefined;
    const { registration } = transport.authorization;
    const binding = { serverId: server.id, name: server.name, resource: transport.url };
    if (registration.type === "automatic") return binding;
    const { clientId, clientSecret, issuer, tokenEndpoint } = registration;
    return {
      ...binding,
      client: {
        clientId,
        ...(clientSecret === undefined ? {} : { clientSecret: readSecret(server, clientSecret) }),
        ...(issuer === undefined ? {} : { issuer }),
        ...(tokenEndpoint === undefined ? {} : { tokenEndpoint }),
      },
    };
  };
});

export type ProjectMcpOAuthAuthorizedHandler = (serverId: McpServerId) => Effect.Effect<void>;

export interface ProjectMcpOAuthShape {
  readonly status: (
    server: ProjectMcpOAuthServer,
  ) => Effect.Effect<ProjectMcpOAuthStatus, McpClientOAuth.McpClientOAuthError>;
  /** A token a request can carry now; `refused` is one the server just turned down. */
  readonly accessToken: (
    server: ProjectMcpOAuthServer,
    refused?: string,
  ) => Effect.Effect<string | undefined>;
  /** The server took the token but wants more access: the next sign-in asks for it. */
  readonly needsScope: (server: ProjectMcpOAuthServer, scope: string) => Effect.Effect<void>;
  /** Whether the server took its sign-in on the last request. */
  readonly answered: (server: ProjectMcpOAuthServer, accepted: boolean) => Effect.Effect<void>;
  /** Whether a server that nobody signed in to yet says it takes a sign-in. */
  readonly offersSignIn: (url: string) => Effect.Effect<boolean>;
  readonly begin: (input: {
    readonly server: ProjectMcpOAuthServer;
    /** Trusted origin derived from the authenticated X Code HTTP request, never client input. */
    readonly redirectOrigin: string | undefined;
  }) => Effect.Effect<ProjectMcpOAuthBeginResult, McpClientOAuth.McpClientOAuthError>;
  readonly completeCallback: (request: Request) => Effect.Effect<Response>;
  readonly disconnect: (
    server: ProjectMcpOAuthServer,
  ) => Effect.Effect<void, McpClientOAuth.McpClientOAuthError>;
  /** Told of each finished sign-in, so sessions that failed without one connect again. */
  readonly setAuthorizedHandler: (handler: ProjectMcpOAuthAuthorizedHandler | undefined) => void;
}

export class ProjectMcpOAuth extends Context.Service<ProjectMcpOAuth, ProjectMcpOAuthShape>()(
  "xcode/mcp/ProjectMcpOAuth",
) {}

/** The sign-in of one server for its transport, which runs outside Effect. */
export const makeServerSignIn = Effect.gen(function* () {
  const oauth = yield* ProjectMcpOAuth;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);
  return (server: ProjectMcpOAuthServer): McpServerSignIn => ({
    accessToken: (refused) => runPromise(oauth.accessToken(server, refused)),
    needsScope: (scope) => runSync(oauth.needsScope(server, scope)),
    answered: (accepted) => runSync(oauth.answered(server, accepted)),
  });
});

/** What sign-ins were saved as before both server lists shared one sign-in service. */
const LegacyRecord = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literal("project-mcp-oauth"),
    resource: Schema.String,
    issuer: Schema.String,
    tokensIssuedAt: Schema.optional(Schema.Number),
    client: Schema.Struct({
      client_id: Schema.String,
      client_secret: Schema.optional(Schema.String),
    }),
    tokens: Schema.Struct({
      access_token: Schema.String,
      refresh_token: Schema.optional(Schema.String),
      expires_in: Schema.optional(Schema.Number),
    }),
    discovery: Schema.Struct({
      authorizationServerMetadata: Schema.Struct({
        issuer: Schema.String,
        token_endpoint: Schema.String,
        token_endpoint_auth_methods_supported: Schema.optional(Schema.Array(Schema.String)),
      }),
    }),
    /** Absent on the oldest records, which don't say whose client they used. */
    registration: Schema.Struct({ clientId: Schema.optional(Schema.String) }),
  }),
);
const decodeLegacy = Schema.decodeUnknownOption(LegacyRecord);
const decodeGrant = Schema.decodeUnknownOption(McpClientOAuth.StoredToken);
const encodeGrant = Schema.encodeEffect(McpClientOAuth.StoredToken);

/** The same sign-in in today's form; none when it can't be shown to be for one issuer and client. */
const convertLegacy = (value: string): Option.Option<McpClientOAuth.StoredToken> =>
  Option.flatMap(decodeLegacy(value), (record) => {
    const { client, tokens, registration, issuer } = record;
    const metadata = record.discovery.authorizationServerMetadata;
    const tokenEndpoint = parseCredentialDestination(metadata.token_endpoint)?.toString();
    const configured = registration.clientId !== undefined;
    if (
      tokenEndpoint === undefined ||
      metadata.issuer !== issuer ||
      (configured && registration.clientId !== client.client_id)
    )
      return Option.none();
    return Option.some({
      accessToken: tokens.access_token,
      ...(tokens.refresh_token === undefined ? {} : { refreshToken: tokens.refresh_token }),
      ...(tokens.expires_in === undefined
        ? {}
        : { expiresAt: (record.tokensIssuedAt ?? 0) + tokens.expires_in * 1000 }),
      tokenEndpoint,
      clientId: client.client_id,
      ...(configured
        ? { configuredClient: true }
        : client.client_secret === undefined
          ? {}
          : { issuedClientSecret: client.client_secret }),
      issuer,
      ...(McpClientOAuth.takesBasicAuthOnly(metadata.token_endpoint_auth_methods_supported)
        ? { basicAuth: true }
        : {}),
      resource: record.resource,
      url: record.resource,
    });
  });

/** Sign-ins of Resources servers, kept with each definition's other secrets. */
const makeGrants = Effect.gen(function* () {
  const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
  const lock = yield* KeyedLock.make<string>();
  /** The new copy is saved before the old one goes, so stopping in between loses nothing. */
  const replace = Effect.fnUntraced(function* (owner: McpServerId, grant: string) {
    const saved = yield* secrets.createAuxiliarySecret(owner, grant);
    return { saved, value: yield* secrets.resolve(owner, saved) };
  });
  const removeOthers = Effect.fnUntraced(function* (owner: McpServerId, kept: string) {
    for (const id of yield* secrets.listAuxiliarySecrets(owner))
      if (id !== kept) yield* secrets.removeAuxiliarySecret(owner, id);
  });
  const read = Effect.fnUntraced(function* (owner: McpServerId) {
    const saved = yield* Effect.forEach(yield* secrets.listAuxiliarySecrets(owner), (id) =>
      secrets.resolve(owner, id).pipe(Effect.map((value) => ({ id, value }))),
    );
    const current = saved.findLast(({ value }) => Option.isSome(decodeGrant(value)));
    if (current !== undefined) {
      if (saved.length > 1) yield* removeOthers(owner, current.id).pipe(Effect.ignore);
      return Option.some(current.value);
    }
    const converted = saved
      .map(({ value }) => convertLegacy(value))
      .findLast((grant) => Option.isSome(grant));
    if (converted === undefined) return Option.none<string>();
    const grant = yield* encodeGrant(converted.value).pipe(Effect.orDie);
    const copy = yield* replace(owner, grant);
    if (copy.value === grant) yield* removeOthers(owner, copy.saved).pipe(Effect.ignore);
    return Option.some(grant);
  });
  return {
    keyOf: (server) => Effect.succeed(server.owner ?? server.name),
    get: (key) => lock.withLock(key, read(McpServerId.make(key))),
    set: (key, grant) =>
      lock.withLock(
        key,
        Effect.gen(function* () {
          const owner = McpServerId.make(key);
          const { saved } = yield* replace(owner, grant);
          yield* removeOthers(owner, saved).pipe(Effect.ignore);
        }).pipe(
          // The server was removed meanwhile, and its sign-ins with it: there is nothing to keep.
          Effect.catchTags({ ProjectMcpSecretDraftError: () => Effect.void }),
        ),
      ),
    remove: (key) => lock.withLock(key, secrets.revokeOAuthState(McpServerId.make(key))),
  } satisfies McpClientOAuth.SignInGrants;
});

interface Attempt {
  readonly server: ProjectMcpOAuthServer;
  readonly state: string;
  readonly expiresAt: number;
}

const signInServer = (server: ProjectMcpOAuthServer): McpClientOAuth.SignInServer => ({
  owner: server.serverId,
  name: server.name,
  ...(server.client?.clientSecret === undefined
    ? {}
    : { clientSecret: server.client.clientSecret }),
  transport: {
    type: "http",
    url: server.resource,
    headers: [],
    ...(server.client === undefined
      ? {}
      : {
          oauth: {
            clientId: server.client.clientId,
            ...(server.client.issuer === undefined ? {} : { issuer: server.client.issuer }),
            ...(server.client.tokenEndpoint === undefined
              ? {}
              : { tokenEndpoint: server.client.tokenEndpoint }),
          },
        }),
  },
});

const callbackResponse = (message: string, status: number) =>
  new Response(message, { status, headers: { "cache-control": "no-store" } });

const make = Effect.gen(function* () {
  const grants = yield* makeGrants;
  const engine = yield* McpClientOAuth.makeWith(grants);
  /** The newest unfinished sign-in of each server. The engine refuses every older one. */
  const attempts = new Map<McpServerId, Attempt>();
  const wantedScopes = new Map<McpServerId, ReadonlySet<string>>();
  /** Servers that turned down the sign-in X Code holds for them. */
  const turnedDown = new Set<McpServerId>();
  let authorizedHandler: ProjectMcpOAuthAuthorizedHandler | undefined;
  const fail = (server: ProjectMcpOAuthServer, detail: string) =>
    new McpClientOAuth.McpClientOAuthError({ server: server.name, detail });

  const status: ProjectMcpOAuthShape["status"] = Effect.fn("ProjectMcpOAuth.status")(
    function* (server) {
      const attempt = attempts.get(server.serverId);
      if (attempt !== undefined && attempt.expiresAt > (yield* Clock.currentTimeMillis))
        return "authorization-pending";
      // The engine reads a store that fails as no sign-in; here that would be a false answer.
      yield* grants
        .get(server.serverId)
        .pipe(Effect.mapError(() => fail(server, `Couldn't read the sign-in to ${server.name}.`)));
      if (turnedDown.has(server.serverId) || !(yield* engine.holdsToken(signInServer(server))))
        return "not-connected";
      return wantedScopes.has(server.serverId) ? "error" : "connected";
    },
  );

  const begin: ProjectMcpOAuthShape["begin"] = Effect.fn("ProjectMcpOAuth.begin")(function* ({
    server,
    redirectOrigin,
  }) {
    const origin =
      redirectOrigin === undefined ? undefined : parseProjectMcpOAuthOrigin(redirectOrigin);
    if (origin === undefined)
      return yield* fail(server, "Open X Code over HTTPS or on its own machine to sign in.");
    const scopes = wantedScopes.get(server.serverId);
    const started = yield* engine.start(signInServer(server), {
      redirectUri: `${origin}/oauth/project-mcp/callback`,
      ...(origin.startsWith("https:")
        ? { clientMetadataUrl: `${origin}/oauth/project-mcp/client-metadata` }
        : {}),
      ...(scopes === undefined ? {} : { scope: [...scopes].join(" ") }),
    });
    const authorizationUrl = parseProjectMcpOAuthAuthorizationUrl(started.authorizationUrl);
    const state =
      authorizationUrl === undefined ? null : new URL(authorizationUrl).searchParams.get("state");
    if (authorizationUrl === undefined || state === null)
      return yield* fail(server, `${server.name} sent a sign-in page X Code can't open.`);
    const expiresAt = (yield* Clock.currentTimeMillis) + McpClientOAuth.PENDING_TTL_MS;
    attempts.set(server.serverId, { server, state, expiresAt });
    return { authorizationUrl, expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)) };
  });

  const completeCallback: ProjectMcpOAuthShape["completeCallback"] = Effect.fn(
    "ProjectMcpOAuth.completeCallback",
  )(function* (request) {
    const state = new URL(request.url).searchParams.get("state");
    const now = yield* Clock.currentTimeMillis;
    const attempt = [...attempts.values()].find((candidate) => candidate.state === state);
    if (attempt === undefined || attempt.expiresAt <= now)
      return callbackResponse("This sign-in is no longer open. Start it again in X Code.", 400);
    const { server } = attempt;
    const finished = yield* engine.complete(signInServer(server), request.url).pipe(
      // A server removed meanwhile keeps no sign-in.
      Effect.andThen(engine.holdsToken(signInServer(server))),
      Effect.filterOrFail(
        (held) => held,
        () => fail(server, `Start the sign-in to ${server.name} again.`),
      ),
      Effect.result,
    );
    // Its code is spent either way.
    if (attempts.get(server.serverId) === attempt) attempts.delete(server.serverId);
    if (finished._tag === "Failure") return callbackResponse(finished.failure.detail, 400);
    wantedScopes.delete(server.serverId);
    turnedDown.delete(server.serverId);
    if (authorizedHandler !== undefined) yield* authorizedHandler(server.serverId);
    return callbackResponse(`Signed in to ${server.name}. You can close this page.`, 200);
  });

  return ProjectMcpOAuth.of({
    status,
    accessToken: Effect.fn("ProjectMcpOAuth.accessToken")((server, refused) =>
      engine.accessToken(signInServer(server), refused),
    ),
    needsScope: Effect.fn("ProjectMcpOAuth.needsScope")((server, scope) =>
      Effect.sync(() => {
        const wanted = new Set(wantedScopes.get(server.serverId));
        for (const name of scope.split(" ")) if (name !== "") wanted.add(name);
        wantedScopes.set(server.serverId, wanted);
      }),
    ),
    answered: Effect.fn("ProjectMcpOAuth.answered")((server, accepted) =>
      Effect.sync(() => {
        if (accepted) turnedDown.delete(server.serverId);
        else turnedDown.add(server.serverId);
      }),
    ),
    offersSignIn: Effect.fn("ProjectMcpOAuth.offersSignIn")((url) =>
      engine
        .status(signInServer({ serverId: McpServerId.make(url), name: url, resource: url }))
        .pipe(
          Effect.map((status) => status === "signedOut"),
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(false) }),
        ),
    ),
    begin,
    completeCallback,
    setAuthorizedHandler: (handler) => {
      authorizedHandler = handler;
    },
    disconnect: Effect.fn("ProjectMcpOAuth.disconnect")(function* (server) {
      yield* engine.signOut(signInServer(server));
      attempts.delete(server.serverId);
      wantedScopes.delete(server.serverId);
      turnedDown.delete(server.serverId);
    }),
  });
});

export const layer = Layer.effect(ProjectMcpOAuth, make);
