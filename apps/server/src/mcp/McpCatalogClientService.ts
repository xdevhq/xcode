import {
  AuthSettingsWriteScope,
  McpCatalogOperationError,
  McpDefinitionId,
  McpServerId,
  ProjectId,
  ProjectMcpCredentialId,
  ProjectMcpTransport as ProjectMcpTransportSchema,
  type AuthSessionId,
  type McpCatalogCredentialInput,
  type McpCatalogDefinition,
  type McpCatalogSecretPrepareInput,
  type McpCatalogSessionForThreadInput,
  type McpCatalogOAuthTarget,
  type McpCatalogReadInput,
  type McpCatalogSessionMutationInput,
  type McpCatalogSessionRequest,
  type McpCatalogTestConnectionInput,
  type McpCatalogTestCredentialInput,
  type McpCatalogTestTransportInput,
  type McpCatalogTransportInput,
  type McpCatalogWriteInput,
  type ProjectMcpCredentialDraft,
  type ProjectMcpCredentialRef,
  type ProjectMcpTransport,
  type ProjectMcpTransportDraft,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Catalog from "./McpCatalogService.ts";
import * as Application from "./McpCatalogApplicationService.ts";
import { catalogBaselineForProject } from "./McpCatalogResolver.ts";
import { hasCatalogTransportIdentityChange } from "./McpCatalogDefinitionIdentity.ts";
import * as McpServerIcons from "./McpServerIcons.ts";
import { catalogAlias } from "./ProjectMcpBroker.ts";
import * as Secrets from "./ProjectMcpSecretStore.ts";
import type { McpClientOAuthError } from "./McpClientOAuth.ts";
import * as Sources from "./McpCredentialSources.ts";
import * as OAuth from "./ProjectMcpOAuth.ts";
import {
  PROJECT_MCP_HANDSHAKE_TIMEOUT_MS,
  connectProjectMcp,
  describeProjectMcpFailure,
} from "./ProjectMcpConnection.ts";
import { makeProjectMcpTransport } from "./ProjectMcpTransport.ts";

const failure = () =>
  new McpCatalogOperationError({ message: "MCP catalog operation could not be completed." });

const testFailure = (message: string) => new McpCatalogOperationError({ message });
const signInFailure = (error: McpClientOAuthError) => testFailure(error.detail);
const decodeTestTransport = Schema.decodeUnknownEffect(ProjectMcpTransportSchema);
const TEST_TOOL_PAGE_LIMIT = 20;
const TEST_TOOL_LIMIT = 200;
const TEST_TEXT_LIMIT = 500;
const clip = (text: string) =>
  text.length > TEST_TEXT_LIMIT ? `${text.slice(0, TEST_TEXT_LIMIT - 1)}…` : text;

/** A kept credential arrives as its id alone; where it is read from stays as saved. */
const savedCredentials = (
  transport: ProjectMcpTransport | undefined,
): ReadonlyMap<ProjectMcpCredentialId | undefined, ProjectMcpCredentialRef> =>
  new Map(
    transport === undefined
      ? []
      : Secrets.credentialsForTransport(transport).map((credential) => [credential.id, credential]),
  );

type Settled<Transport> = Transport extends { readonly authorization: infer Authorization }
  ? Omit<Transport, "authorization"> & {
      readonly authorization: Exclude<Authorization, { readonly type: "detect" }>;
    }
  : Transport;

const mapTransport = Effect.fn("McpCatalogClientService.mapTransport")(function* (
  transport: Settled<
    McpCatalogTransportInput | McpCatalogTestTransportInput | ProjectMcpTransportDraft
  >,
  credential: (
    input: McpCatalogCredentialInput | McpCatalogTestCredentialInput | ProjectMcpCredentialDraft,
  ) => Effect.Effect<ProjectMcpCredentialDraft, McpCatalogOperationError>,
): Effect.fn.Return<ProjectMcpTransportDraft, McpCatalogOperationError> {
  if (transport.type === "stdio")
    return {
      ...transport,
      env: yield* Effect.forEach(transport.env, (item) =>
        credential(item.credential).pipe(
          Effect.map((value) => ({ name: item.name, credential: value })),
        ),
      ),
    } satisfies ProjectMcpTransportDraft;
  const registration =
    transport.authorization.type === "oauth" ? transport.authorization.registration : undefined;
  return {
    ...transport,
    headers: yield* Effect.forEach(transport.headers, (item) =>
      credential(item.credential).pipe(
        Effect.map((value) => ({ name: item.name, credential: value })),
      ),
    ),
    authorization:
      registration === undefined
        ? {
            type: "none" as const,
            ...("undecided" in transport.authorization && transport.authorization.undecided
              ? { undecided: true }
              : {}),
          }
        : {
            type: "oauth" as const,
            registration:
              registration.type === "automatic"
                ? registration
                : {
                    type: "pre-registered" as const,
                    clientId: registration.clientId,
                    issuer: registration.issuer,
                    tokenEndpoint: registration.tokenEndpoint,
                    ...(registration.clientSecret === undefined
                      ? {}
                      : { clientSecret: yield* credential(registration.clientSecret) }),
                  },
          },
  } satisfies ProjectMcpTransportDraft;
});

type WriteOperation = McpCatalogWriteInput["operation"];
type Submitted<Operation> = Operation extends { readonly definition: infer Definition }
  ? Omit<Operation, "definition"> & {
      readonly definition: Omit<Definition, "transport"> & {
        readonly transport: McpCatalogTransportInput | ProjectMcpTransportDraft;
      };
    }
  : Operation extends { readonly override: infer Override }
    ? Omit<Operation, "override"> & {
        readonly override: Omit<Override, "transport"> & {
          readonly transport?: McpCatalogTransportInput | ProjectMcpTransportDraft | undefined;
        };
      }
    : Operation;
/** A write as clients send it, or with the values of its secrets from a caller on the server. */
export type CatalogWrite = Omit<McpCatalogWriteInput, "operation"> & {
  /** Written for the administrator's policy. Clients can't send it: their input is decoded first. */
  readonly policy?: true;
  readonly operation: Submitted<WriteOperation>;
};

const make = Effect.gen(function* () {
  const catalog = yield* Catalog.McpCatalogService;
  const application = yield* Application.McpCatalogApplicationService;
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const secrets = yield* Secrets.ProjectMcpSecretStore;
  const requests = yield* SecretRequests.SecretRequests;
  const oauth = yield* OAuth.ProjectMcpOAuth;
  const sources = yield* Sources.McpCredentialSources;
  const bindServer = yield* OAuth.makeServerBinding;
  const signInTo = yield* OAuth.makeServerSignIn;
  const random = yield* SecureRandom.SecureRandom;
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  // A WebSocket can outlive its grant; resolve persisted authority on each call.
  const actorFor = Effect.fn("McpCatalogClientService.actorFor")(function* (
    sessionId: AuthSessionId,
  ) {
    const row = yield* sessions.getById({ sessionId }).pipe(Effect.mapError(failure));
    const now = yield* DateTime.now;
    if (
      Option.isNone(row) ||
      row.value.revokedAt !== null ||
      row.value.expiresAt.epochMilliseconds <= now.epochMilliseconds
    )
      return yield* failure();
    return {
      environmentId: yield* environment.getEnvironmentId,
      authSessionId: sessionId,
      scopes: row.value.scopes,
    } satisfies Catalog.McpCatalogActor;
  });
  const read = Effect.fn("McpCatalogClientService.read")(function* (
    input: McpCatalogReadInput,
    sessionId: AuthSessionId,
  ) {
    return yield* catalog.read(input, yield* actorFor(sessionId));
  });
  const sessionGet = Effect.fn("McpCatalogClientService.sessionGet")(function* (
    input: McpCatalogSessionRequest,
    sessionId: AuthSessionId,
  ) {
    return yield* catalog.getSession(input, yield* actorFor(sessionId));
  });
  const sessionForThread = Effect.fn("McpCatalogClientService.sessionForThread")(function* (
    input: McpCatalogSessionForThreadInput,
    sessionId: AuthSessionId,
  ) {
    const snapshot = yield* catalog.activeSessionForThread(
      input.threadId,
      yield* actorFor(sessionId),
    );
    return { snapshot: snapshot ?? null };
  });
  const sessionSubscribeForThread = (
    input: McpCatalogSessionForThreadInput,
    sessionId: AuthSessionId,
  ) =>
    Stream.unwrap(catalog.subscribeSessionChanges).pipe(
      Stream.mapEffect(() => sessionForThread(input, sessionId)),
    );
  const secretPrepare = Effect.fn("McpCatalogClientService.secretPrepare")(function* (
    input: McpCatalogSecretPrepareInput,
    sessionId: AuthSessionId,
  ) {
    yield* catalog.authorizeWrite(input, yield* actorFor(sessionId));
    return {
      secretRef: yield* requests
        .prepareCatalog({ ...input, authSessionId: sessionId })
        .pipe(Effect.mapError(failure)),
    };
  });
  /** Whether `url`, with its variables filled in, says it takes a sign-in. */
  const offersSignIn = Effect.fn("McpCatalogClientService.offersSignIn")(
    function* (url: string) {
      const { transport } = yield* sources.connection({
        type: "streamable-http",
        url,
        headers: [],
        authorization: { type: "none" },
      });
      return transport.type !== "stdio" && (yield* oauth.offersSignIn(transport.url));
    },
    (effect) => Effect.orElseSucceed(effect, () => false),
  );
  const settleSignIn = Effect.fn("McpCatalogClientService.settleSignIn")(function* <
    Transport extends
      | McpCatalogTransportInput
      | McpCatalogTestTransportInput
      | ProjectMcpTransportDraft,
  >(transport: Transport) {
    if (transport.type === "stdio" || transport.authorization.type !== "detect")
      return transport as Settled<Transport>;
    const automatic =
      !transport.headers.some(({ name }) => name.toLowerCase() === "authorization") &&
      (yield* offersSignIn(transport.url));
    return {
      ...transport,
      authorization: automatic
        ? { type: "oauth", registration: { type: "automatic" } }
        : { type: "none" },
    } as Settled<Transport>;
  });
  const testConnection = Effect.fn("McpCatalogClientService.testConnection")(
    function* (input: McpCatalogTestConnectionInput, sessionId: AuthSessionId) {
      const actor = yield* actorFor(sessionId);
      const state = yield* catalog.readForWrite(
        { scope: input.scope, scopeId: input.scopeId },
        actor,
      );
      const existing = input.existing;
      const previous =
        existing === undefined
          ? undefined
          : state.definitions.find(
              (item) =>
                item.logicalServerId === existing.logicalServerId &&
                item.definitionId === existing.definitionId,
            );
      if (existing !== undefined && previous === undefined)
        return yield* testFailure("This server changed elsewhere. Reload it and test again.");
      const owner =
        previous === undefined
          ? undefined
          : Secrets.credentialOwnerIdForDefinition(previous.logicalServerId, previous.definitionId);
      // Typed values get throwaway ids so the transport can resolve them in memory only.
      const values = new Map<string, string>();
      const sourced: Array<ProjectMcpCredentialRef> = [];
      const saved = savedCredentials(previous?.transport);
      const draft = yield* mapTransport(yield* settleSignIn(input.transport), (credential) =>
        Effect.gen(function* () {
          if ("secret" in credential && credential.secret !== undefined) {
            const id = ProjectMcpCredentialId.make(yield* random.uuidV4());
            values.set(id, Redacted.value(credential.secret));
            return { name: credential.name, id };
          }
          const source = credential.source ?? saved.get(credential.id)?.source;
          if (source !== undefined) {
            const id = credential.id ?? ProjectMcpCredentialId.make(yield* random.uuidV4());
            sourced.push({ id, name: credential.name, source });
            return { name: credential.name, id };
          }
          const id = credential.id;
          if (id === undefined || owner === undefined)
            return yield* testFailure(`Enter the secret for ${credential.name} before testing.`);
          values.set(
            id,
            yield* secrets
              .resolve(owner, id)
              .pipe(
                Effect.mapError(() =>
                  testFailure(
                    `The stored secret for ${credential.name} is unavailable. Enter it again.`,
                  ),
                ),
              ),
          );
          return { name: credential.name, id };
        }),
      );
      // Asks again, so a test after unlocking a secret provider also unblocks new sessions.
      const read = yield* sources
        .read(sourced, { fresh: true })
        .pipe(Effect.mapError(({ detail }) => testFailure(detail)));
      for (const [id, value] of read.values) values.set(id, value);
      const decoded = yield* decodeTestTransport(draft).pipe(
        Effect.mapError(() => testFailure("This connection isn't valid.")),
      );
      const { transport, secrets: filledIn } = yield* sources
        .connection(decoded)
        .pipe(Effect.mapError(({ detail }) => testFailure(detail)));
      let binding: OAuth.ProjectMcpOAuthServer | undefined;
      if (transport.type !== "stdio" && transport.authorization.type === "oauth") {
        if (
          previous === undefined ||
          owner === undefined ||
          hasCatalogTransportIdentityChange(previous.transport, draft)
        )
          return yield* testFailure("Save the server and sign in to it before testing it.");
        binding = bindServer({
          id: owner,
          name: previous.name,
          transport,
        });
        if (binding === undefined) return yield* failure();
        const status = yield* oauth.status(binding).pipe(Effect.mapError(signInFailure));
        if (status !== "connected")
          return yield* testFailure("Sign in to this server before testing it.");
      }
      const describe = (cause: unknown) =>
        testFailure(
          describeProjectMcpFailure(cause, decoded, [
            ...values.values(),
            ...read.secrets,
            ...filledIn,
          ]),
        );
      const client = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            connectProjectMcp(
              makeProjectMcpTransport({
                serverId: owner ?? McpServerId.make("test"),
                transport,
                resolveSecret: (ref) => values.get(ref),
                signIn: binding && signInTo(binding),
              }),
            ),
          catch: describe,
        }),
        (value) =>
          Effect.promise(() => value.close().catch(() => undefined)).pipe(
            Effect.interruptible,
            Effect.timeoutOption("5 seconds"),
          ),
      );
      const tools: Array<{ name: string; title?: string; description?: string }> = [];
      const seen = new Set<string>();
      const listed = new Set<string>();
      let omittedToolCount = 0;
      let cursor: string | undefined;
      for (let page = 0; page < TEST_TOOL_PAGE_LIMIT; page++) {
        const result = yield* Effect.tryPromise({
          try: () =>
            client.listTools(cursor === undefined ? {} : { cursor }, {
              timeout: PROJECT_MCP_HANDSHAKE_TIMEOUT_MS,
            }),
          catch: describe,
        });
        for (const tool of result.tools) {
          if (seen.has(tool.name)) continue;
          seen.add(tool.name);
          // Clipped names key the result list, so a distinct tool that clips to a listed name is omitted.
          const name = clip(tool.name);
          if (tools.length === TEST_TOOL_LIMIT || listed.has(name)) omittedToolCount += 1;
          else {
            listed.add(name);
            tools.push({
              name,
              ...(tool.title === undefined ? {} : { title: clip(tool.title) }),
              ...(tool.description === undefined ? {} : { description: clip(tool.description) }),
            });
          }
        }
        cursor = result.nextCursor;
        if (cursor === undefined) break;
      }
      const info = client.getServerVersion();
      return {
        ...(info === undefined
          ? {}
          : {
              serverInfo: {
                name: info.name,
                version: info.version,
                ...(info.title === undefined ? {} : { title: info.title }),
              },
            }),
        tools,
        ...(omittedToolCount === 0 ? {} : { omittedToolCount }),
        ...(cursor === undefined ? {} : { truncated: true as const }),
      };
    },
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(testFailure("The test didn't finish within 30 seconds.")),
    }),
  );
  // Reconciling treats a prepared secret the catalog doesn't name yet as abandoned, so no write may
  // be between the two while another one reconciles.
  const writing = yield* Semaphore.make(1);
  const writeAs = Effect.fn("McpCatalogClientService.writeAs")(function* <E, R>(
    input: CatalogWrite,
    /** Read again right before the commit, since a write can wait and authority can end. */
    currentActor: Effect.Effect<Catalog.McpCatalogActor, E, R>,
  ) {
    const actor = yield* currentActor;
    const current = yield* catalog.authorizeWrite(input, actor);
    const operation = input.operation;
    let prepared: Secrets.PreparedProjectMcpSecrets | undefined;
    let preparedDefinitionId: McpDefinitionId | undefined;
    let persisted: Catalog.PersistedMcpCatalogWriteInput["operation"];
    const projectId =
      input.scope === "project" ? ProjectId.make(input.scopeId) : input.credentialProjectId;
    if (projectId !== undefined) {
      yield* catalog.readForWrite({ scope: "project", scopeId: projectId }, actor);
      if (input.scope === "session") yield* catalog.authorizeWrite(input, { ...actor, projectId });
    }
    const consume = (
      logicalServerId: McpServerId,
      credential: McpCatalogCredentialInput | ProjectMcpCredentialDraft,
      saved: ReadonlyMap<ProjectMcpCredentialId | undefined, ProjectMcpCredentialRef>,
    ): Effect.Effect<ProjectMcpCredentialDraft, McpCatalogOperationError> => {
      const { authSessionId } = actor;
      if ("value" in credential && credential.value !== undefined)
        return Effect.succeed({ name: credential.name, value: credential.value });
      if ("secretRef" in credential && credential.secretRef !== undefined)
        return authSessionId === undefined
          ? Effect.fail(failure())
          : requests
              .consume({
                ...(projectId === undefined ? {} : { projectId }),
                ref: credential.secretRef,
                catalogBinding: {
                  authSessionId,
                  scope: input.scope,
                  scopeId: input.scopeId,
                  expectedRevision: input.expectedRevision,
                  logicalServerId,
                },
              })
              .pipe(
                Effect.map((value) => ({ name: credential.name, value })),
                Effect.mapError(failure),
              );
      const source = credential.source ?? saved.get(credential.id)?.source;
      return Effect.succeed({
        name: credential.name,
        ...(credential.id === undefined ? {} : { id: credential.id }),
        ...(source === undefined ? {} : { source }),
      });
    };
    const prepare = Effect.fn("McpCatalogClientService.prepare")(function* (
      logicalServerId: McpServerId,
      transport: McpCatalogTransportInput | ProjectMcpTransportDraft,
      previous?: {
        readonly definitionId: McpDefinitionId;
        readonly transport: ProjectMcpTransport;
      },
    ) {
      const saved = savedCredentials(previous?.transport);
      let draft = yield* mapTransport(yield* settleSignIn(transport), (credential) =>
        consume(logicalServerId, credential, saved),
      );
      if (previous !== undefined && !hasCatalogTransportIdentityChange(previous.transport, draft)) {
        return {
          definitionId: previous.definitionId,
          prepared: yield* secrets
            .prepareUpdate(
              Secrets.credentialOwnerIdForDefinition(logicalServerId, previous.definitionId),
              previous.transport,
              draft,
            )
            .pipe(Effect.mapError(failure)),
        };
      }
      const definitionId = McpDefinitionId.make(yield* random.uuidV4());
      draft = yield* mapTransport(draft, (credential) => {
        if (credential.source !== undefined)
          return Effect.succeed({ name: credential.name, source: credential.source });
        if ("value" in credential && credential.value !== undefined)
          return Effect.succeed({ name: credential.name, value: credential.value });
        if (previous === undefined || credential.id === undefined) return Effect.fail(failure());
        return secrets
          .resolve(
            Secrets.credentialOwnerIdForDefinition(logicalServerId, previous.definitionId),
            credential.id,
          )
          .pipe(
            Effect.map((value) => ({ name: credential.name, value })),
            Effect.mapError(failure),
          );
      });
      return {
        definitionId,
        prepared: yield* secrets
          .prepareCreate(
            Secrets.credentialOwnerIdForDefinition(logicalServerId, definitionId),
            draft,
          )
          .pipe(Effect.mapError(failure)),
      };
    });
    if (operation.type === "create" || operation.type === "update") {
      const logicalServerId = operation.logicalServerId ?? McpServerId.make(yield* random.uuidV4());
      const previous = current.definitions.find((item) => item.logicalServerId === logicalServerId);
      if ((operation.type === "create") === (previous !== undefined)) return yield* failure();
      const result = yield* prepare(logicalServerId, operation.definition.transport, previous);
      prepared = result.prepared;
      preparedDefinitionId = result.definitionId;
      persisted = {
        ...operation,
        logicalServerId,
        definitionId: result.definitionId,
        definition: { ...operation.definition, transport: prepared.transport },
      };
    } else if (operation.type === "put-override" && operation.override.transport !== undefined) {
      const old = current.overrides.find((item) => item.id === operation.override.id);
      const result = yield* prepare(
        operation.override.targetId,
        operation.override.transport,
        old?.transport !== undefined && old.transportDefinitionId !== undefined
          ? { definitionId: old.transportDefinitionId, transport: old.transport }
          : undefined,
      );
      prepared = result.prepared;
      preparedDefinitionId = result.definitionId;
      persisted = {
        type: "put-override",
        override: {
          ...operation.override,
          transportDefinitionId: result.definitionId,
          transport: prepared.transport,
        },
      };
    } else if (operation.type === "put-override") {
      const { transport: _transport, ...override } = operation.override;
      persisted = { type: "put-override", override };
    } else persisted = operation;
    // SQL commit masks cancellation. Finalize its credentials in the same mask so
    // a pending interruption cannot turn an accepted commit into secret rollback.
    const result = yield* currentActor.pipe(
      Effect.tapError(() => prepared?.rollback.pipe(Effect.ignore) ?? Effect.void),
      Effect.flatMap((committer) =>
        catalog.write({ ...input, operation: persisted }, committer).pipe(
          Effect.onError(() => {
            if (prepared === undefined) return Effect.void;
            const pending = prepared;
            // A failed/uncertain commit may have published the references. Only
            // discard bytes when a durable read proves they were not published.
            return catalog.retainedDefinitions().pipe(
              Effect.flatMap((definitions) =>
                definitions.some(
                  (definition) =>
                    definition.definitionId === preparedDefinitionId &&
                    Secrets.credentialIdsForTransport(pending.transport).some((id) =>
                      Secrets.credentialIdsForTransport(definition.transport).includes(id),
                    ),
                )
                  ? Effect.void
                  : pending.rollback,
              ),
              Effect.ignore,
            );
          }),
        ),
      ),
      Effect.tap(() => prepared?.commit.pipe(Effect.mapError(failure)) ?? Effect.void),
      Effect.uninterruptible,
    );
    yield* application.drain().pipe(Effect.ignore);
    // After the drain, which closes the connections still holding a removed server's secrets.
    if (operation.type !== "create")
      yield* application.reconcile().pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not delete unused MCP secrets; the next start tries again.", {
            error: error._tag,
          }),
        ),
      );
    return result;
  }, writing.withPermits(1));
  const write = (input: McpCatalogWriteInput, sessionId: AuthSessionId) =>
    writeAs(input, actorFor(sessionId));
  const sessionReset = Effect.fn("McpCatalogClientService.sessionReset")(function* (
    input: McpCatalogSessionMutationInput,
    sessionId: AuthSessionId,
  ) {
    yield* catalog.getSessionForWrite(input, yield* actorFor(sessionId));
    yield* write(
      {
        scope: "session",
        scopeId: input.mcpCatalogSessionId,
        expectedRevision: input.expectedRevision,
        operation: { type: "reset" },
      },
      sessionId,
    );
    return yield* catalog.getSessionForWrite(input, yield* actorFor(sessionId));
  });
  const oauthBinding = Effect.fn("McpCatalogClientService.oauthBinding")(function* (
    input: McpCatalogOAuthTarget,
    sessionId: AuthSessionId,
    readOnly = false,
  ) {
    const actor = yield* actorFor(sessionId);
    if (!readOnly && !actor.scopes.includes(AuthSettingsWriteScope)) return yield* failure();
    const project = yield* (readOnly ? catalog.read : catalog.readForWrite)(
      { scope: "project", scopeId: input.projectId },
      actor,
    );
    const global = yield* (readOnly ? catalog.read : catalog.readForWrite)(
      { scope: "global", scopeId: actor.environmentId },
      actor,
    );
    const definitions =
      input.threadId !== undefined && input.mcpCatalogSessionId !== undefined
        ? (yield* (readOnly ? catalog.getSession : catalog.getSessionForWrite)(
            { threadId: input.threadId, mcpCatalogSessionId: input.mcpCatalogSessionId },
            { ...actor, projectId: input.projectId },
          )).desired
        : catalogBaselineForProject({
            globalDefinitions: global.definitions,
            projectDefinitions: project.definitions,
            projectOverrides: project.overrides,
            projectId: input.projectId,
          });
    const definition = definitions.find(
      (item) =>
        item.logicalServerId === input.logicalServerId &&
        item.definitionId === input.transportDefinitionId,
    );
    if (definition === undefined) return yield* failure();
    const owner = Secrets.credentialOwnerIdForDefinition(
      definition.logicalServerId,
      definition.definitionId,
    );
    const { transport } = yield* sources
      .connection(definition.transport)
      .pipe(Effect.mapError(({ detail }) => testFailure(detail)));
    const binding = bindServer({ id: owner, name: definition.name, transport });
    if (binding === undefined) return yield* failure();
    if (!readOnly) yield* secrets.ensureOAuthStateOwner(owner).pipe(Effect.mapError(failure));
    return binding;
  });
  const oauthStatus = Effect.fn("McpCatalogClientService.oauthStatus")(function* (
    input: McpCatalogOAuthTarget,
    sessionId: AuthSessionId,
  ) {
    const binding = yield* oauthBinding(input, sessionId, true);
    return { status: yield* oauth.status(binding).pipe(Effect.mapError(signInFailure)) };
  });
  const oauthBegin = Effect.fn("McpCatalogClientService.oauthBegin")(function* (
    input: McpCatalogOAuthTarget,
    sessionId: AuthSessionId,
    redirectOrigin: string | undefined,
  ) {
    const server = yield* oauthBinding(input, sessionId);
    return yield* oauth.begin({ server, redirectOrigin }).pipe(Effect.mapError(signInFailure));
  });
  const oauthContinue = Effect.fn("McpCatalogClientService.oauthContinue")(function* (
    input: McpCatalogOAuthTarget,
    sessionId: AuthSessionId,
  ) {
    const binding = yield* oauthBinding(input, sessionId);
    const status = yield* oauth.status(binding).pipe(Effect.mapError(signInFailure));
    if (status === "authorization-pending")
      return yield* testFailure("Finish the sign-in in your browser first.");
    if (status !== "connected")
      return yield* testFailure(`The sign-in to ${binding.name} didn't finish. Sign in again.`);
    yield* application.drain().pipe(Effect.ignore);
  });
  const oauthDisconnect = Effect.fn("McpCatalogClientService.oauthDisconnect")(function* (
    input: McpCatalogOAuthTarget,
    sessionId: AuthSessionId,
  ) {
    const binding = yield* oauthBinding(input, sessionId);
    yield* oauth.disconnect(binding).pipe(Effect.mapError(signInFailure));
    yield* application.disconnect(binding.serverId).pipe(Effect.ignore);
  });
  const iconOf = Effect.fn("McpCatalogClientService.iconOf")(
    function* (definition: McpCatalogDefinition) {
      if (Option.isNone(icons) || definition.transport.type === "stdio") return undefined;
      const { transport } = yield* sources.connection(definition.transport);
      if (transport.type === "stdio") return undefined;
      const binding = bindServer({
        id: Secrets.credentialOwnerIdForDefinition(
          definition.logicalServerId,
          definition.definitionId,
        ),
        name: definition.name,
        transport,
      });
      // A refresh it starts must finish and save, or a rotated token could be lost.
      const token =
        binding === undefined
          ? undefined
          : yield* oauth.accessToken(binding).pipe(Effect.uninterruptible);
      return yield* icons.value.iconFor(
        transport.url,
        token === undefined ? undefined : { authorization: `Bearer ${token}` },
      );
    },
    Effect.orElseSucceed(() => undefined),
  );
  /** The icons of the servers in Resources, by name and by the name their tools start with. */
  const serverIcons = catalog.retainedDefinitions().pipe(
    Effect.flatMap((definitions) =>
      Effect.forEach(
        new Map(
          definitions.toReversed().map((definition) => [catalogAlias(definition.name), definition]),
        ),
        ([alias, definition]) =>
          iconOf(definition).pipe(
            Effect.map((icon) =>
              icon === undefined
                ? []
                : [
                    [definition.name, icon],
                    [alias, icon],
                  ],
            ),
          ),
        { concurrency: 4 },
      ),
    ),
    Effect.map((found): Readonly<Record<string, string>> => Object.fromEntries(found.flat())),
    Effect.orElseSucceed((): Readonly<Record<string, string>> => ({})),
    Effect.withSpan("McpCatalogClientService.serverIcons"),
  );
  return {
    read,
    serverIcons,
    write,
    writeAs,
    offersSignIn,
    sessionGet,
    sessionForThread,
    sessionSubscribeForThread,
    secretPrepare,
    testConnection,
    sessionReset,
    oauthStatus,
    oauthBegin,
    oauthContinue,
    oauthDisconnect,
  };
});
export class McpCatalogClientService extends Context.Service<
  McpCatalogClientService,
  Effect.Success<typeof make>
>()("xcode/mcp/McpCatalogClientService") {}
export const layer = Layer.effect(McpCatalogClientService, make);
