import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  McpCatalogName,
  McpCatalogOverrideId,
  OrchestratorMcpFailure,
  ProjectMcpTransportDraft,
  type McpCatalogDefinition,
  type McpCatalogOverride,
  type McpCatalogScope,
  type McpDefinitionId,
  type McpServerId,
  type ProjectId,
  type ProjectMcpCredentialDraft,
  type ProjectMcpCredentialRef,
  type ProjectMcpTransport,
  type SecretRef,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpCatalogClientService from "./McpCatalogClientService.ts";
import { foldName } from "./McpCatalogResolver.ts";
import * as McpCatalogService from "./McpCatalogService.ts";
import { referencedNames } from "./mcpEnvironmentReferences.ts";
import * as McpCredentialSources from "./McpCredentialSources.ts";
import * as ProjectMcpOAuth from "./ProjectMcpOAuth.ts";
import * as ProjectMcpSecretStore from "./ProjectMcpSecretStore.ts";
import { unavailable } from "./threadAccess.ts";

/** A header, variable or client secret as an agent writes it. */
export type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
export interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly eager?: boolean;
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const decodeDraft = Schema.decodeUnknownOption(ProjectMcpTransportDraft);
const decodeName = Schema.decodeUnknownOption(McpCatalogName);

const named = <A extends { readonly name: string }>(items: ReadonlyArray<A>, name: string) =>
  items.find((item) => foldName(item.name) === foldName(name));

const credentialsOf = (transport: ProjectMcpTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

const registeredClientOf = (transport: ProjectMcpTransport | undefined) =>
  transport !== undefined &&
  transport.type !== "stdio" &&
  transport.authorization.type === "oauth" &&
  transport.authorization.registration.type === "pre-registered"
    ? transport.authorization.registration
    : undefined;

/** Text naming variables is no secret; everything else in Resources is saved as one. */
const valueView = ({ source }: ProjectMcpCredentialRef) =>
  source !== undefined && "environment" in source ? source.environment : { stored: true };

const serverView = (enabled: boolean, transport: ProjectMcpTransport) => {
  const values = Object.fromEntries(
    credentialsOf(transport).map(({ name, credential }) => [name, valueView(credential)]),
  );
  if (transport.type === "stdio")
    return {
      enabled,
      command: transport.command,
      args: transport.args,
      ...(transport.startWithSession === true ? { eager: true } : {}),
      env: values,
    };
  const client = registeredClientOf(transport);
  return {
    enabled,
    url: transport.url,
    headers: values,
    ...(client === undefined
      ? {}
      : {
          oauth: {
            clientId: client.clientId,
            ...(client.clientSecret === undefined
              ? {}
              : { clientSecret: valueView(client.clientSecret) }),
          },
        }),
  };
};
export type McpServerView =
  | (ReturnType<typeof serverView> & { readonly needsUserSignIn?: true })
  // A project's switch on one of the environment's servers.
  | { readonly enabled: boolean };

/** The same connection, naming what is saved for it. */
const kept = (transport: ProjectMcpTransport): ProjectMcpTransportDraft => transport;

interface SaveInput<R> {
  readonly projectId: ProjectId | undefined;
  readonly name: string;
  readonly server: McpServerInput | null;
  readonly readSecret: (ref: SecretRef) => Effect.Effect<string, OrchestratorMcpFailure>;
  /** Fails once the caller may no longer change servers; asked again before the save. */
  readonly check: Effect.Effect<unknown, OrchestratorMcpFailure, R>;
}

/**
 * Resources as agents' tools read and change it, in the shape they also use for the servers of
 * Settings → Tools. The caller has checked who asks.
 */
export class McpCatalogAgentServers extends Context.Service<
  McpCatalogAgentServers,
  {
    /** The environment's servers, or a project's own and its switches on the environment's. */
    readonly list: (
      projectId: ProjectId | undefined,
    ) => Effect.Effect<{ readonly [name: string]: McpServerView }, OrchestratorMcpFailure>;
    /**
     * Adds, replaces or removes (`server: null`) a server. False when it is a new one that
     * Resources can't hold, which leaves everything as it was, its secrets unread.
     */
    readonly save: <R>(input: SaveInput<R>) => Effect.Effect<boolean, OrchestratorMcpFailure, R>;
  }
>()("xcode/mcp/McpCatalogAgentServers") {}

const make = Effect.gen(function* () {
  const catalog = yield* McpCatalogService.McpCatalogService;
  const client = yield* McpCatalogClientService.McpCatalogClientService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const oauth = yield* ProjectMcpOAuth.ProjectMcpOAuth;
  const sources = yield* McpCredentialSources.McpCredentialSources;
  const bindServer = yield* ProjectMcpOAuth.makeServerBinding;
  const random = yield* SecureRandom.SecureRandom;
  const actor = environment.getEnvironmentId.pipe(
    Effect.map((environmentId) => ({
      environmentId,
      scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    })),
  );

  const read = Effect.fn("McpCatalogAgentServers.read")(function* (
    projectId: ProjectId | undefined,
  ) {
    const reader = yield* actor;
    const scopeOf = (scope: McpCatalogScope, scopeId: string) => ({ scope, scopeId });
    const global = yield* catalog.read(scopeOf("global", reader.environmentId), reader);
    const project =
      projectId === undefined
        ? undefined
        : yield* catalog.read(scopeOf("project", projectId), reader);
    /** The environment's servers under the names the project gives them. */
    const inherited = global.definitions.map((definition) => {
      const override = project?.overrides.find(
        ({ targetId }) => targetId === definition.logicalServerId,
      );
      return { name: override?.name ?? definition.name, definition, override };
    });
    return { environmentId: reader.environmentId, global, project, inherited };
  }, Effect.mapError(unavailable));

  const list = Effect.fn("McpCatalogAgentServers.list")(function* (
    projectId: ProjectId | undefined,
  ) {
    const { global, project, inherited } = yield* read(projectId);
    const view = Effect.fnUntraced(function* (
      name: string,
      enabled: boolean,
      server: { readonly logicalServerId: McpServerId; readonly definitionId: McpDefinitionId },
      transport: ProjectMcpTransport,
    ) {
      const connection = yield* sources.connection(transport).pipe(Effect.option);
      const binding = Option.isNone(connection)
        ? undefined
        : bindServer({
            id: ProjectMcpSecretStore.credentialOwnerIdForDefinition(
              server.logicalServerId,
              server.definitionId,
            ),
            name,
            transport: connection.value.transport,
          });
      const signedOut =
        binding !== undefined &&
        (yield* oauth.status(binding).pipe(
          Effect.map((status) => status !== "connected"),
          Effect.orElseSucceed(() => false),
        ));
      return [
        name,
        {
          ...serverView(enabled, transport),
          ...(signedOut ? { needsUserSignIn: true as const } : {}),
        },
      ] as const;
    });
    const own = yield* Effect.forEach((project ?? global).definitions, (definition) =>
      view(definition.name, definition.enabled, definition, definition.transport),
    );
    const switched = yield* Effect.forEach(
      inherited,
      Effect.fnUntraced(function* ({ name, definition, override }) {
        if (override === undefined) return [];
        const enabled = override.enabled ?? definition.enabled;
        const { transport, transportDefinitionId } = override;
        return transport === undefined || transportDefinitionId === undefined
          ? [[name, { enabled }] as const]
          : [
              yield* view(
                name,
                enabled,
                { logicalServerId: override.targetId, definitionId: transportDefinitionId },
                transport,
              ),
            ];
      }),
    );
    return Object.fromEntries([...switched.flat(), ...own]);
  });

  const authorizationFor = Effect.fn("McpCatalogAgentServers.authorizationFor")(function* (
    server: McpServerInput & { readonly url: string },
    existing: ProjectMcpTransport | undefined,
  ) {
    if (Object.keys(server.headers ?? {}).some((name) => foldName(name) === "authorization"))
      return { type: "none" as const };
    if (
      existing !== undefined &&
      existing.type !== "stdio" &&
      existing.url === server.url &&
      registeredClientOf(existing) === undefined
    )
      return existing.authorization;
    return (yield* client.offersSignIn(server.url))
      ? { type: "oauth" as const, registration: { type: "automatic" as const } }
      : { type: "none" as const };
  });

  /** `server` as Resources would hold it, or why it can't. */
  const draftFor = Effect.fn("McpCatalogAgentServers.draftFor")(function* (
    server: McpServerInput,
    existing: ProjectMcpTransport | undefined,
    readSecret: (ref: SecretRef) => Effect.Effect<string, OrchestratorMcpFailure>,
  ) {
    const sameKind =
      existing !== undefined && (existing.type === "stdio") === (server.command !== undefined)
        ? existing
        : undefined;
    const saved = new Map(
      sameKind === undefined
        ? []
        : credentialsOf(sameKind).map(({ name, credential }) => [name as string, credential]),
    );
    const credential = Effect.fnUntraced(function* (
      name: string,
      value: McpValue,
      current: ProjectMcpCredentialRef | undefined,
      missing: string,
    ): Effect.fn.Return<ProjectMcpCredentialDraft, OrchestratorMcpFailure> {
      if (typeof value === "string")
        return referencedNames(value).length > 0
          ? { name, source: { environment: value } }
          : { name, value };
      if ("stored" in value)
        return current === undefined ? yield* invalid(missing) : { id: current.id, name };
      return { name, value: (value.prefix ?? "") + (yield* readSecret(value.secretRef)) };
    });
    const values = Effect.forEach(
      Object.entries((server.command === undefined ? server.headers : server.env) ?? {}),
      ([name, value]) =>
        credential(name, value, saved.get(name), `No secret is stored for ${name}.`).pipe(
          Effect.map((draft) => ({ name, credential: draft })),
        ),
    );
    const client = registeredClientOf(existing);
    const sameClient = client?.clientId === server.oauth?.clientId ? client : undefined;
    return Option.getOrUndefined(
      decodeDraft(
        server.command === undefined
          ? {
              type:
                sameKind !== undefined && sameKind.type !== "stdio"
                  ? sameKind.type
                  : "streamable-http",
              url: server.url,
              headers: yield* values,
              authorization:
                server.oauth === undefined
                  ? yield* authorizationFor({ ...server, url: server.url! }, existing)
                  : {
                      type: "oauth",
                      registration: {
                        type: "pre-registered",
                        clientId: server.oauth.clientId,
                        issuer: sameClient?.issuer,
                        tokenEndpoint: sameClient?.tokenEndpoint,
                        ...(server.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: yield* credential(
                                "OAuth client secret",
                                server.oauth.clientSecret,
                                client?.clientSecret,
                                "No OAuth client secret is stored for this server.",
                              ),
                            }),
                      },
                    },
            }
          : {
              type: "stdio",
              command: server.command,
              args: server.args ?? [],
              cwd: sameKind?.type === "stdio" ? sameKind.cwd : undefined,
              startWithSession:
                server.eager ??
                (sameKind?.type === "stdio" ? sameKind.startWithSession : undefined),
              env: yield* values,
            },
      ),
    );
  });

  const save = Effect.fn("McpCatalogAgentServers.save")(function* <R>({
    projectId,
    name,
    server,
    readSecret,
    check,
  }: SaveInput<R>) {
    const state = yield* read(projectId);
    const scoped = state.project ?? state.global;
    const own = named(scoped.definitions, name);
    const inherited =
      projectId === undefined || own !== undefined ? undefined : named(state.inherited, name);
    const base =
      projectId === undefined
        ? { scope: "global" as const, scopeId: state.environmentId as string }
        : { scope: "project" as const, scopeId: projectId as string };
    const commit = (operation: McpCatalogClientService.CatalogWrite["operation"]) =>
      client
        .writeAs(
          { ...base, expectedRevision: scoped.revision, operation },
          Effect.andThen(check, actor),
        )
        .pipe(
          Effect.catchTags({
            McpCatalogStaleRevisionError: () =>
              invalid("The servers changed meanwhile. Read them and try again."),
            McpCatalogOperationError: () => unavailable(),
            McpCatalogStaleSessionError: () => unavailable(),
            McpCatalogUnsupportedHarnessError: () => unavailable(),
            McpCatalogNameConflictError: () =>
              invalid("Another server in Settings → Resources already has this name."),
            McpCatalogHarnessLimitExceededError: (error) => invalid(error.message),
          }),
          Effect.as(true),
        );
    const override = Effect.fnUntraced(function* (
      target: {
        readonly definition: McpCatalogDefinition;
        readonly override: McpCatalogOverride | undefined;
      },
      enabled: boolean,
      transport: ProjectMcpTransportDraft | undefined,
    ) {
      const { transportDefinitionId: _id, ...current } = target.override ?? {
        id: McpCatalogOverrideId.make(yield* random.uuidV4()),
        scope: "project" as const,
        scopeId: base.scopeId,
        targetId: target.definition.logicalServerId,
      };
      return yield* commit({
        type: "put-override",
        override: { ...current, enabled, ...(transport === undefined ? {} : { transport }) },
      });
    });

    if (server === null) {
      if (own !== undefined)
        return yield* commit({ type: "remove", logicalServerId: own.logicalServerId });
      if (inherited?.override !== undefined)
        return yield* commit({ type: "remove-override", overrideId: inherited.override.id });
      return true;
    }
    const enabled = server.enabled ?? true;
    const define = (transport: ProjectMcpTransportDraft) => {
      const definition = {
        name: own?.name ?? McpCatalogName.make(name),
        enabled,
        harnessInstanceIds: own?.harnessInstanceIds ?? [],
        allHarnesses: own === undefined ? true : own.allHarnesses,
        transport,
      };
      return commit(
        own === undefined
          ? { type: "create", definition }
          : { type: "update", logicalServerId: own.logicalServerId, definition },
      );
    };
    if (server.command === undefined && server.url === undefined) {
      if (own !== undefined) return yield* define(kept(own.transport));
      if (inherited === undefined) return false;
      const { transport } = inherited.override ?? {};
      return yield* override(inherited, enabled, transport && kept(transport));
    }
    const existing = own?.transport ?? inherited?.override?.transport;
    // With stand-ins first: a secret can be read only once, so not for a server that won't fit.
    const fits = yield* draftFor(server, existing, () => Effect.succeed("stand-in"));
    if (fits === undefined || Option.isNone(decodeName(name))) {
      if (own === undefined && inherited === undefined) return false;
      return yield* invalid(
        "This server is in Settings → Resources, which needs an https:// `url`, or an http:// one on this machine, and valid names in `env` and `headers`.",
      );
    }
    const transport = yield* draftFor(server, existing, readSecret);
    if (transport === undefined)
      return yield* invalid("A secret has a value this server can't use.");
    return yield* inherited === undefined
      ? define(transport)
      : override(inherited, enabled, transport);
  });
  return McpCatalogAgentServers.of({ list, save });
});

export const layer = Layer.effect(McpCatalogAgentServers, make);
