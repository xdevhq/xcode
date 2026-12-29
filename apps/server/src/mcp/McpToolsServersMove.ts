/**
 * Moves the MCP servers of settings.json (Settings → Tools) into Resources, with their secrets,
 * sign-ins and project versions. It runs at every start and whenever those servers change, so
 * settings.json stays a way to add one. A server that can't move stays as it is, with a reason.
 */
import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  isManagedMcpServer,
  isManagedSettingPath,
  isUndecidedMcpTransport,
  McpCatalogName,
  McpCatalogOverrideId,
  mcpAddressTakesSecrets,
  McpServerName,
  McpServerNotMovedReason,
  type McpServerProjectOverride,
  type McpServerTransport,
  type McpServerVariable,
  ProjectId,
  ProjectMcpTransportDraft,
  type McpCatalogDefinition,
  type McpCatalogOverride,
  type McpServerId,
  type ProjectMcpCredentialDraft,
  type ProjectMcpTransport,
  type ResolvedMcpServer,
  type ServerSettings,
} from "@xcode/contracts";
import { mcpServerStartsEagerly } from "@xcode/shared/agentTools";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import * as McpCatalogApplicationService from "./McpCatalogApplicationService.ts";
import * as McpCatalogClientService from "./McpCatalogClientService.ts";
import { foldName } from "./McpCatalogResolver.ts";
import * as McpCatalogService from "./McpCatalogService.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpCredentialSources from "./McpCredentialSources.ts";
import { referencedNames } from "./mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import * as ProjectMcpSecretStore from "./ProjectMcpSecretStore.ts";

class NotMoved extends Schema.TaggedError<NotMoved>()("NotMoved", {
  /** `name-taken`: Resources has another server of this name, so it goes there under the next one. */
  reason: Schema.Union([McpServerNotMovedReason, Schema.Literal("name-taken")]),
}) {}
const notMoved = (reason: NotMoved["reason"]) => new NotMoved({ reason });
const shownReason = ({ reason }: NotMoved): McpServerNotMovedReason =>
  reason === "name-taken" ? "failed" : reason;

/** `house`, `house-2` and so on, for a server whose name is taken. */
const NAME_LIMIT = 48;
const namesFor = (name: McpServerName) => [
  name,
  ...Array.from({ length: 20 }, (_, index) =>
    McpServerName.make(`${name.slice(0, NAME_LIMIT - 3)}-${index + 2}`),
  ),
];

export class McpToolsServersMove extends Context.Service<
  McpToolsServersMove,
  {
    /** Moves what can move now. */
    readonly run: Effect.Effect<void>;
    /** The policy's servers that sessions get from Resources, by name. */
    readonly fromPolicy: Effect.Effect<ReadonlySet<string>>;
    /** Why each server still in settings.json didn't move, by name. */
    readonly notMoved: Effect.Effect<ReadonlyMap<string, McpServerNotMovedReason>>;
    readonly notMovedChanges: Stream.Stream<ReadonlyMap<string, McpServerNotMovedReason>>;
    /** Asks the servers that couldn't be asked before whether they take a sign-in. */
    readonly settle: Effect.Effect<void>;
  }
>()("xcode/mcp/McpToolsServersMove") {}

const decodeDraft = Schema.decodeUnknownOption(ProjectMcpTransportDraft);
const decodeServerName = Schema.decodeUnknownOption(McpServerName);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A plain reference is no secret; one inside a value marked secret could be shown with the rest of it. */
const WHOLE_REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const credentialDraft = (name: string, value: string, sensitive: boolean) =>
  referencedNames(value).length === 0
    ? { name, value }
    : !sensitive || WHOLE_REFERENCE.test(value)
      ? { name, source: { environment: value } }
      : undefined;

const credentialsOf = (transport: ProjectMcpTransportDraft | ProjectMcpTransport) => {
  if (transport.type === "stdio") return transport.env;
  const { authorization } = transport;
  const secret =
    authorization.type === "oauth" && authorization.registration.type === "pre-registered"
      ? authorization.registration.clientSecret
      : undefined;
  return [
    ...transport.headers,
    ...(secret === undefined ? [] : [{ name: "", credential: secret }]),
  ];
};

/** Everything about a connection but its credentials, to compare two of them. */
const shapeOf = (transport: ProjectMcpTransportDraft | ProjectMcpTransport) => {
  const names = credentialsOf(transport).map(({ name }) => name);
  if (transport.type === "stdio")
    return encodeJson([
      transport.command,
      transport.args,
      transport.cwd ?? null,
      transport.startWithSession === true,
      names,
    ]);
  const registration =
    transport.authorization.type === "oauth" ? transport.authorization.registration : undefined;
  return encodeJson([
    transport.type,
    transport.url,
    registration?.type ?? null,
    registration?.type === "pre-registered"
      ? [registration.clientId, registration.issuer ?? null, registration.tokenEndpoint ?? null]
      : null,
    names,
  ]);
};

/** The same shape with what is still undecided about it left open. */
const matchesShape = (held: ProjectMcpTransport, draft: ProjectMcpTransportDraft) =>
  shapeOf(
    isUndecidedMcpTransport(draft) && held.type !== "stdio"
      ? { ...held, authorization: { type: "none" } }
      : held,
  ) === shapeOf(draft);

/** One entry of settings.json as Resources would hold it. */
interface Entry {
  readonly enabled: boolean;
  readonly transport: ProjectMcpTransportDraft;
  readonly grant: string | undefined;
  /** The same server as settings.json has it, with its variables filled in. */
  readonly server: ResolvedMcpServer | undefined;
}
interface ProjectEntry {
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  /** None for a switch on the environment's server. */
  readonly own: Entry | undefined;
}
interface Unit {
  readonly name: McpServerName;
  readonly environment: Entry | undefined;
  readonly projects: ReadonlyArray<ProjectEntry>;
}

const projectEntriesOf = (settings: ServerSettings, name: string) =>
  Object.entries(settings.projectSettingsOverrides).flatMap(
    ([id, overrides]): ReadonlyArray<readonly [ProjectId, McpServerProjectOverride]> => {
      const servers = overrides.mcpServers;
      const entry =
        servers !== undefined && Object.hasOwn(servers, name)
          ? servers[McpServerName.make(name)]
          : undefined;
      return entry === undefined ? [] : [[ProjectId.make(id), entry]];
    },
  );
const namesIn = (settings: ServerSettings) => [
  ...new Set([
    ...Object.keys(settings.mcpServers),
    ...Object.values(settings.projectSettingsOverrides).flatMap(({ mcpServers }) =>
      Object.keys(mcpServers ?? {}),
    ),
  ]),
];
/** What settings.json says about one server, to see whether it changed. */
const stateOf = (settings: ServerSettings, name: string) =>
  encodeJson([
    Object.entries(settings.mcpServers).find(([key]) => key === name)?.[1] ?? null,
    projectEntriesOf(settings, name),
    settings.eagerMcpServers.includes(name),
  ]);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const catalog = yield* McpCatalogService.McpCatalogService;
  const client = yield* McpCatalogClientService.McpCatalogClientService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projects = yield* ProjectService.ProjectService;
  const secrets = yield* ProjectMcpSecretStore.ProjectMcpSecretStore;
  const sources = yield* McpCredentialSources.McpCredentialSources;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const grants = yield* McpClientOAuth.settingsGrants;
  const agentServers = yield* AgentMcpServers.AgentMcpServers;
  const random = yield* SecureRandom.SecureRandom;
  const reasons = yield* SubscriptionRef.make<ReadonlyMap<string, McpServerNotMovedReason>>(
    new Map(),
  );
  /** What settings.json said about each server when its reason was found. */
  let judged: ReadonlyMap<string, string> = new Map();
  const applications = yield* McpCatalogApplicationService.McpCatalogApplicationService;
  /** One pass at a time, since each builds on what Resources holds. */
  const passes = yield* Semaphore.make(1);
  const actor = environment.getEnvironmentId.pipe(
    Effect.map((environmentId) => ({
      environmentId,
      scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    })),
  );
  const read = Effect.fnUntraced(function* (projectId?: ProjectId) {
    const reader = yield* actor;
    return yield* catalog
      .readForWrite(
        projectId === undefined
          ? { scope: "global", scopeId: reader.environmentId }
          : { scope: "project", scopeId: projectId },
        reader,
      )
      .pipe(Effect.mapError(() => notMoved("failed")));
  });
  const commit = Effect.fnUntraced(function* (
    projectId: ProjectId | undefined,
    expectedRevision: number,
    operation: McpCatalogClientService.CatalogWrite["operation"],
    policy?: true,
  ) {
    const { environmentId } = yield* actor;
    return yield* client
      .writeAs(
        projectId === undefined
          ? {
              scope: "global",
              scopeId: environmentId,
              expectedRevision,
              operation,
              ...(policy === undefined ? {} : { policy }),
            }
          : { scope: "project", scopeId: projectId, expectedRevision, operation },
        actor,
      )
      .pipe(
        Effect.catchTags({
          McpCatalogNameConflictError: () => notMoved("name-taken"),
          McpCatalogHarnessLimitExceededError: () => notMoved("limit-reached"),
          McpCatalogStaleRevisionError: () => notMoved("failed"),
          McpCatalogStaleSessionError: () => notMoved("failed"),
          McpCatalogUnsupportedHarnessError: () => notMoved("failed"),
          McpCatalogOperationError: () => notMoved("failed"),
        }),
      );
  });

  /** Whether the server takes a sign-in; undefined when it doesn't answer. */
  const takesSignIn = (server: ResolvedMcpServer) =>
    oauth.status(server).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.map((status) => {
        const known = Option.getOrUndefined(status);
        return known === "signedOut" || known === "signedIn"
          ? true
          : known === "noSignIn"
            ? false
            : undefined;
      }),
    );

  const entryFor = Effect.fn("McpToolsServersMove.entryFor")(function* (
    name: McpServerName,
    enabled: boolean,
    transport: McpServerTransport,
    eager: boolean,
  ) {
    const credentials = (variables: ReadonlyArray<McpServerVariable>) =>
      variables.map((variable) => ({
        name: variable.name,
        credential: credentialDraft(variable.name, variable.value, variable.sensitive),
      }));
    const decoded = Effect.fnUntraced(function* (draft: unknown) {
      const result = decodeDraft(draft);
      return Option.isSome(result) ? result.value : yield* notMoved("not-supported");
    });
    if (transport.type === "stdio")
      return {
        enabled,
        transport: yield* decoded({
          type: "stdio",
          command: transport.command,
          args: transport.args,
          ...(eager ? { startWithSession: true } : {}),
          env: credentials(transport.env),
        }),
        grant: undefined,
        server: undefined,
      } satisfies Entry;

    const headers = credentials(transport.headers);
    const { oauth: registered } = transport;
    const carriesSecret = headers.length > 0 || registered !== undefined;
    if (carriesSecret && !mcpAddressTakesSecrets(transport.url))
      return yield* notMoved("needs-https");
    const http = (authorization: unknown) =>
      decoded({ type: "streamable-http", url: transport.url, headers, authorization });
    const filled = yield* sources
      .connection({
        type: "streamable-http",
        url: transport.url,
        headers: [],
        authorization: { type: "none" },
      })
      .pipe(Effect.option);
    // Without a variable's value there is no address to ask; the server says so when it is used.
    const url =
      Option.isSome(filled) && filled.value.transport.type !== "stdio"
        ? filled.value.transport.url
        : undefined;
    const takesSecrets = url === undefined || parseCredentialDestination(url) !== undefined;
    if (carriesSecret && !takesSecrets) return yield* notMoved("needs-https");
    const server: ResolvedMcpServer | undefined =
      url === undefined ? undefined : { name, transport: { ...transport, url } };
    const grant =
      server === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* grants.keyOf(server).pipe(
              Effect.flatMap(grants.get),
              Effect.mapError(() => notMoved("failed")),
            ),
          );
    if (registered !== undefined) {
      const secret = registered.clientSecret;
      return {
        enabled,
        transport: yield* http({
          type: "oauth",
          registration: {
            type: "pre-registered",
            clientId: registered.clientId,
            issuer: registered.issuer,
            tokenEndpoint: registered.tokenEndpoint,
            ...(secret === undefined || secret.value === ""
              ? {}
              : {
                  clientSecret: credentialDraft(
                    "OAuth client secret",
                    secret.value,
                    secret.sensitive,
                  ),
                }),
          },
        }),
        grant,
        server,
      } satisfies Entry;
    }
    const signIn =
      !takesSecrets || headers.some((header) => foldName(header.name) === "authorization")
        ? false
        : grant !== undefined || (server && (yield* takesSignIn(server)));
    return {
      enabled,
      transport: yield* http(
        signIn === true
          ? { type: "oauth", registration: { type: "automatic" } }
          : { type: "none", ...(signIn === undefined ? { undecided: true } : {}) },
      ),
      grant: signIn === true ? grant : undefined,
      server,
    } satisfies Entry;
  });

  const unitFor = Effect.fn("McpToolsServersMove.unitFor")(function* (
    current: ServerSettings,
    text: string,
  ) {
    const parsed = decodeServerName(text);
    if (Option.isNone(parsed)) return yield* notMoved("not-supported");
    const name = parsed.value;
    const saved = Object.hasOwn(current.mcpServers, name) ? current.mcpServers[name] : undefined;
    const found: Array<ProjectEntry> = [];
    for (const [projectId, entry] of projectEntriesOf(current, name)) {
      const project = yield* projects
        .getById(projectId)
        .pipe(Effect.mapError(() => notMoved("failed")));
      // Deleting a project is final, so what it had goes with the rest.
      if (Option.isNone(project)) continue;
      yield* read(projectId);
      found.push({
        projectId,
        enabled: entry.enabled,
        own:
          entry.transport &&
          (yield* entryFor(
            name,
            entry.enabled,
            entry.transport,
            mcpServerStartsEagerly(current, projectId, name),
          )),
      });
    }
    return {
      name,
      environment:
        saved &&
        (yield* entryFor(
          name,
          saved.enabled,
          saved.transport,
          mcpServerStartsEagerly(current, undefined, name),
        )),
      projects: found,
    } satisfies Unit;
  });

  /** Whether Resources holds this very connection, down to the values of its secrets. */
  const holds = Effect.fn("McpToolsServersMove.holds")(function* (
    held: {
      readonly logicalServerId: McpServerId;
      readonly definitionId: McpCatalogDefinition["definitionId"];
      readonly transport: ProjectMcpTransport;
    },
    draft: ProjectMcpTransportDraft,
  ) {
    if (held.transport.type !== draft.type || !matchesShape(held.transport, draft)) return false;
    const owner = ProjectMcpSecretStore.credentialOwnerIdForDefinition(
      held.logicalServerId,
      held.definitionId,
    );
    const wanted: ReadonlyArray<{ readonly credential: ProjectMcpCredentialDraft }> =
      credentialsOf(draft);
    for (const [index, { credential }] of credentialsOf(held.transport).entries()) {
      const { value, source } = wanted[index]!.credential;
      if (source !== undefined || credential.source !== undefined) {
        if (encodeJson(source ?? null) !== encodeJson(credential.source ?? null)) return false;
        continue;
      }
      const stored = yield* secrets.resolve(owner, credential.id!).pipe(Effect.option);
      if (Option.isNone(stored) || stored.value !== value) return false;
    }
    return true;
  });
  const definitionHolds = Effect.fnUntraced(function* (held: McpCatalogDefinition, entry: Entry) {
    return (
      held.enabled === entry.enabled &&
      held.allHarnesses === true &&
      (yield* holds(held, entry.transport))
    );
  });
  const overrideHolds = Effect.fnUntraced(function* (
    held: McpCatalogOverride,
    { enabled, own }: ProjectEntry,
  ) {
    if ((held.enabled ?? enabled) !== enabled) return false;
    if (own === undefined) return true;
    const { transport, transportDefinitionId } = held;
    return (
      transport !== undefined &&
      transportDefinitionId !== undefined &&
      (yield* holds(
        { logicalServerId: held.targetId, definitionId: transportDefinitionId, transport },
        own.transport,
      ))
    );
  });

  const copyGrant = Effect.fn("McpToolsServersMove.copyGrant")(
    function* (
      logicalServerId: McpServerId,
      definitionId: McpCatalogDefinition["definitionId"],
      { grant }: Entry,
    ) {
      if (grant === undefined) return;
      const owner = ProjectMcpSecretStore.credentialOwnerIdForDefinition(
        logicalServerId,
        definitionId,
      );
      yield* secrets.ensureOAuthStateOwner(owner);
      // One already there is newer: the user signed in to the copy.
      if ((yield* secrets.listAuxiliarySecrets(owner)).length > 0) return;
      const saved = yield* secrets.createAuxiliarySecret(owner, grant);
      if ((yield* secrets.resolve(owner, saved)) !== grant) return yield* notMoved("failed");
    },
    Effect.mapError(() => notMoved("failed")),
  );

  const named = <A extends { readonly name: string; readonly managed?: boolean | undefined }>(
    items: ReadonlyArray<A>,
    name: string,
    managed = false,
  ) =>
    items.find(
      (item) => foldName(item.name) === foldName(name) && (item.managed === true) === managed,
    );

  const define = Effect.fn("McpToolsServersMove.define")(function* (
    name: McpServerName,
    projectId: ProjectId | undefined,
    entry: Entry,
  ) {
    const state = yield* read(projectId);
    let held = named(state.definitions, name);
    if (held === undefined) {
      const written = yield* commit(projectId, state.revision, {
        type: "create",
        definition: {
          name: McpCatalogName.make(name),
          enabled: entry.enabled,
          harnessInstanceIds: [],
          allHarnesses: true,
          transport: entry.transport,
        },
      });
      held = named(written.definitions, name);
      if (held === undefined || !(yield* definitionHolds(held, entry))) {
        if (held !== undefined)
          yield* commit(projectId, written.revision, {
            type: "remove",
            logicalServerId: held.logicalServerId,
          });
        return yield* notMoved("failed");
      }
    } else if (!(yield* definitionHolds(held, entry))) return yield* notMoved("name-taken");
    yield* copyGrant(held.logicalServerId, held.definitionId, entry);
    return held.logicalServerId;
  });

  const moveProjectEntry = Effect.fn("McpToolsServersMove.moveProjectEntry")(function* (
    name: McpServerName,
    entry: ProjectEntry,
    target: McpServerId | undefined,
    movedNow: boolean,
  ) {
    const { projectId, enabled, own } = entry;
    if (target === undefined) {
      // A switch on a server that is gone does nothing.
      if (own !== undefined) yield* define(name, projectId, own);
      return;
    }
    const state = yield* read(projectId);
    let override = state.overrides.find(({ targetId }) => targetId === target);
    if (override === undefined) {
      if (!movedNow) return own === undefined ? undefined : yield* notMoved("name-taken");
      const written = yield* commit(projectId, state.revision, {
        type: "put-override",
        override: {
          id: McpCatalogOverrideId.make(yield* random.uuidV4()),
          scope: "project",
          scopeId: projectId,
          targetId: target,
          enabled,
          ...(own === undefined ? {} : { transport: own.transport }),
        },
      });
      override = written.overrides.find(({ targetId }) => targetId === target);
    }
    if (override === undefined || !(yield* overrideHolds(override, entry)))
      return yield* notMoved("name-taken");
    if (own !== undefined && override.transportDefinitionId !== undefined)
      yield* copyGrant(target, override.transportDefinitionId, own);
  });

  /** Takes the server out of settings.json, unless it changed there while it was being copied. */
  const forget = Effect.fn("McpToolsServersMove.forget")(
    function* (
      unit: Unit,
      seen: string,
      serverId: McpServerId | undefined,
      agentOwn: ReadonlySet<string>,
    ) {
      const { name } = unit;
      const current = yield* settings.getSettings;
      if (stateOf(current, name) !== seen) return yield* notMoved("failed");
      // An agent's own server of this name was hidden behind it, and would now come back beside it.
      const hidden =
        unit.environment?.enabled === true &&
        agentOwn.has(name) &&
        !isManagedSettingPath(settings.managedPolicy, "disabledAgentMcpServers");
      yield* settings.updateSettings({
        mcpServers: { [name]: null },
        ...(current.eagerMcpServers.includes(name) &&
        !isManagedSettingPath(settings.managedPolicy, "eagerMcpServers")
          ? { setMcpServerEager: { name, eager: false } }
          : {}),
        ...(hidden ? { setAgentMcpServerOff: { name, off: true } } : {}),
        ...(current.dismissedMcpSignIns.includes(name)
          ? {
              dismissedMcpSignIns: current.dismissedMcpSignIns.flatMap((entry) =>
                entry !== name ? [entry] : serverId === undefined ? [] : [serverId],
              ),
            }
          : {}),
      });
      for (const [projectId] of projectEntriesOf(current, name))
        yield* settings.updateProjectMcpServer(projectId, name, null);
      // The copies hold the sign-in now, and only one of the two may renew it.
      for (const entry of [unit.environment, ...unit.projects.map(({ own }) => own)])
        if (entry?.server !== undefined && entry.grant !== undefined)
          yield* oauth.signOut(entry.server);
    },
    Effect.mapError((error) => (error._tag === "NotMoved" ? error : notMoved("failed"))),
  );

  /** Puts the server and its project versions into Resources as `name`. */
  const place = Effect.fn("McpToolsServersMove.place")(function* (unit: Unit, name: McpServerName) {
    const { environment: shared } = unit;
    const target =
      shared === undefined
        ? named((yield* read()).definitions, name)?.logicalServerId
        : yield* define(name, undefined, shared);
    for (const entry of unit.projects)
      yield* moveProjectEntry(name, entry, target, shared !== undefined);
    return target;
  });

  const move = Effect.fn("McpToolsServersMove.move")(function* (
    unit: Unit,
    seen: string,
    agentOwn: ReadonlySet<string>,
  ) {
    for (const name of namesFor(unit.name)) {
      const placed = yield* place(unit, name).pipe(Effect.result);
      if (placed._tag === "Failure") {
        if (placed.failure.reason === "name-taken") continue;
        return yield* placed.failure;
      }
      yield* forget(unit, seen, placed.success, agentOwn);
      return yield* Effect.logInfo("Moved an MCP server from settings.json to Resources.", {
        server: unit.name,
        ...(name === unit.name ? {} : { as: name }),
      });
    }
    return yield* notMoved("failed");
  });

  const settle = Effect.gen(function* () {
    const undecided = (yield* catalog.retainedDefinitions()).filter(({ transport }) =>
      isUndecidedMcpTransport(transport),
    );
    /** The connection with its sign-in decided, or undefined while the server doesn't answer. */
    const decide = Effect.fnUntraced(function* (name: string, transport: ProjectMcpTransport) {
      if (!isUndecidedMcpTransport(transport)) return undefined;
      const filled = yield* sources.connection(transport).pipe(Effect.option);
      if (Option.isNone(filled) || filled.value.transport.type === "stdio") return undefined;
      const { url } = filled.value.transport;
      const answer =
        parseCredentialDestination(url) === undefined
          ? false
          : yield* takesSignIn({
              name: McpServerName.make("server"),
              transport: { type: "http", url, headers: [] },
            });
      if (answer === undefined || transport.type === "stdio") return undefined;
      yield* Effect.logInfo("An MCP server said whether it takes a sign-in.", {
        server: name,
        signIn: answer,
      });
      return {
        ...transport,
        authorization: answer
          ? { type: "oauth" as const, registration: { type: "automatic" as const } }
          : { type: "none" as const },
      };
    });
    const scopes = new Set(
      undecided.map(({ scope, scopeId }) =>
        scope === "project" ? ProjectId.make(scopeId) : undefined,
      ),
    );
    for (const projectId of scopes) {
      const { definitions, overrides } = yield* read(projectId);
      for (const definition of definitions) {
        const transport = yield* decide(definition.name, definition.transport);
        if (transport === undefined) continue;
        yield* commit(
          projectId,
          (yield* read(projectId)).revision,
          {
            type: "update",
            logicalServerId: definition.logicalServerId,
            definition: { ...definition, transport },
          },
          definition.managed === true ? true : undefined,
        );
      }
      for (const { transportDefinitionId: _id, ...override } of overrides) {
        const transport =
          override.transport && (yield* decide(override.name ?? "", override.transport));
        if (transport === undefined) continue;
        yield* commit(projectId, (yield* read(projectId)).revision, {
          type: "put-override",
          override: { ...override, transport },
        });
      }
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not ask MCP servers whether they take a sign-in.", {
        error: error._tag,
      }),
    ),
    passes.withPermits(1),
    Effect.withSpan("McpToolsServersMove.settle"),
  );
  applications.setUndecidedHandler(settle);

  /** Gives sessions the servers a policy sets, which stay in the policy, and drops its former ones. */
  const provideManaged = Effect.fn("McpToolsServersMove.provideManaged")(function* (
    current: ServerSettings,
    names: ReadonlyArray<string>,
  ) {
    const left = new Map<string, McpServerNotMovedReason>();
    const define = Effect.fnUntraced(function* (text: string) {
      const name = McpServerName.make(text);
      const server = current.mcpServers[name]!;
      const eager = mcpServerStartsEagerly(current, undefined, name);
      const entry = yield* entryFor(name, server.enabled, server.transport, eager);
      const state = yield* read();
      const held = named(state.definitions, name, true);
      if (held !== undefined && (yield* definitionHolds(held, entry))) return;
      const definition = {
        name: McpCatalogName.make(name),
        enabled: entry.enabled,
        harnessInstanceIds: [],
        allHarnesses: true,
        transport: entry.transport,
      };
      yield* commit(
        undefined,
        state.revision,
        held === undefined
          ? { type: "create", definition }
          : { type: "update", logicalServerId: held.logicalServerId, definition },
        true,
      );
    });
    for (const name of names) {
      const result = yield* define(name).pipe(Effect.result);
      if (result._tag === "Failure") left.set(name, shownReason(result.failure));
    }
    const kept = new Set(names.map(foldName));
    for (const { name, managed, logicalServerId } of (yield* read()).definitions) {
      if (managed !== true || kept.has(foldName(name))) continue;
      const { revision } = yield* read();
      yield* commit(undefined, revision, { type: "remove", logicalServerId }, true);
    }
    return left;
  });

  const run = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    const isManaged = (name: string) => isManagedMcpServer(settings.managedPolicy, name);
    // Moving can wait on servers that don't answer; what was wrong before a change no longer counts.
    yield* SubscriptionRef.update(
      reasons,
      (known) =>
        new Map([...known].filter(([name]) => judged.get(name) === stateOf(current, name))),
    );
    judged = new Map(namesIn(current).map((name) => [name, stateOf(current, name)]));
    const left = yield* provideManaged(current, Object.keys(current.mcpServers).filter(isManaged));
    const names = namesIn(current).filter((name) => !isManaged(name));
    if (names.length === 0) return yield* SubscriptionRef.set(reasons, left);
    const units = yield* Effect.forEach(
      names,
      (name) =>
        unitFor(current, name).pipe(
          Effect.result,
          Effect.map((unit) => ({ name, unit })),
        ),
      { concurrency: 4 },
    );
    const agentOwn = new Set(
      (yield* agentServers.list).servers
        .map(({ name }) => name)
        .filter((name) => !name.includes(".")),
    );
    for (const { name, unit } of units) {
      const moved =
        unit._tag === "Failure"
          ? unit
          : yield* move(unit.success, stateOf(current, name), agentOwn).pipe(Effect.result);
      if (moved._tag === "Failure") left.set(name, shownReason(moved.failure));
    }
    if (left.size > 0)
      yield* Effect.logInfo("Some MCP servers stay in settings.json.", {
        servers: Object.fromEntries(left),
      });
    yield* SubscriptionRef.set(reasons, left);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not move MCP servers to Resources.", { error: error._tag }),
    ),
    passes.withPermits(1),
    Effect.withSpan("McpToolsServersMove.run"),
  );
  return McpToolsServersMove.of({
    run,
    fromPolicy: catalog.managedServers().pipe(
      Effect.map((servers) => new Set<string>(servers.map(({ name }) => name))),
      Effect.orElseSucceed(() => new Set<string>()),
    ),
    notMoved: SubscriptionRef.get(reasons),
    notMovedChanges: SubscriptionRef.changes(reasons),
    settle,
  });
});

/** Moves servers at the start and after each change to them, one pass at a time. */
export const follow = Effect.gen(function* () {
  const move = yield* McpToolsServersMove;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const changes = yield* settings.subscribeChanges;
  yield* settings.ready;
  yield* move.settle;
  yield* Stream.concat(Stream.fromEffect(settings.getSettings), changes).pipe(
    Stream.map((current) => encodeJson(namesIn(current).map((name) => stateOf(current, name)))),
    Stream.changes,
    Stream.runForEach(() => move.run),
  );
}).pipe(
  Effect.scoped,
  Effect.catch((error) =>
    Effect.logWarning("Stopped moving MCP servers to Resources.", { error: error._tag }),
  ),
);

export const layer = Layer.effect(McpToolsServersMove, make);
