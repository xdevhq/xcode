import { assertOrdinaryAssistantDestination } from "../assistants/AssistantGuards.ts";
import {
  AuthOrchestrationReadScope,
  AuthEnvironmentScopes,
  type AuthSessionId,
  AuthSettingsWriteScope,
  isManagedMcpServer,
  isMcpServerListManaged,
  McpCatalogDefinition,
  McpCatalogOverride,
  McpCatalogOverrideId,
  McpCatalogOperationError,
  McpCatalogStaleRevisionError,
  type McpCatalogServerFailure,
  McpCatalogSnapshot,
  McpCatalogSessionId,
  McpDefinitionId,
  McpServerId,
  ProjectMcpTransport,
  type AuthEnvironmentScope,
  type EnvironmentId,
  ProjectId,
  ThreadId,
  type HarnessInstanceId,
  type McpCatalogReadInput,
  type McpCatalogWriteInput,
  type McpCatalogMutationError,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import {
  applyMcpCatalogOverrides,
  catalogBaselineForProject,
  foldName,
  resolveSessionCatalog,
  validateEffectiveCatalog,
} from "./McpCatalogResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import { hasCatalogTransportIdentityChange } from "./McpCatalogDefinitionIdentity.ts";

export interface McpCatalogActor {
  readonly environmentId: EnvironmentId;
  /** Set only by the authenticated client bridge; persisted grants override cached scopes. */
  readonly authSessionId?: AuthSessionId;
  readonly scopes: readonly AuthEnvironmentScope[];
  readonly projectId?: ProjectId;
  readonly threadId?: ThreadId;
}
export type PersistedMcpCatalogWriteInput = Omit<McpCatalogWriteInput, "operation"> & {
  /** Written for the administrator's policy, by X Code itself. Never set for a client. */
  readonly policy?: true;
  readonly operation:
    | {
        readonly type: "create";
        readonly logicalServerId?: McpServerId;
        readonly definition: Pick<
          McpCatalogDefinition,
          "name" | "enabled" | "harnessInstanceIds" | "allHarnesses" | "transport"
        >;
        readonly definitionId?: McpDefinitionId;
      }
    | {
        readonly type: "update";
        readonly logicalServerId: McpServerId;
        readonly definition: Pick<
          McpCatalogDefinition,
          "name" | "enabled" | "harnessInstanceIds" | "allHarnesses" | "transport"
        >;
        readonly definitionId?: McpDefinitionId;
      }
    | { readonly type: "remove"; readonly logicalServerId: McpServerId }
    | { readonly type: "put-override"; readonly override: McpCatalogOverride }
    | { readonly type: "remove-override"; readonly overrideId: string }
    | { readonly type: "reset" };
};
export interface MaterializeSessionInput {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly mcpCatalogSessionId?: McpCatalogSessionId;
}
export interface CatalogSessionRequest {
  readonly threadId: ThreadId;
  readonly mcpCatalogSessionId: McpCatalogSessionId;
}
export interface CatalogApplicationInput extends CatalogSessionRequest {
  readonly revision: number;
  readonly status: "applied" | "failed" | "pending" | "restart-required";
  readonly reason?: string;
  /** Servers the applied revision runs without. */
  readonly failures?: ReadonlyArray<McpCatalogServerFailure>;
}
/** The parts of a write that say which server it touches. */
type PolicyCheckedOperation =
  | {
      readonly type: "create" | "update";
      readonly logicalServerId?: McpServerId | undefined;
      readonly definition: { readonly name: string };
    }
  | { readonly type: "remove"; readonly logicalServerId: McpServerId }
  | {
      readonly type: "put-override";
      readonly override: { readonly targetId: McpServerId; readonly name?: string | undefined };
    }
  | { readonly type: "remove-override"; readonly overrideId: string }
  | { readonly type: "reset" };
const fail = (message: string) => new McpCatalogOperationError({ message });
const ScopeState = Schema.Struct({
  revision: Schema.Number,
  definitions: Schema.Array(McpCatalogDefinition),
  overrides: Schema.Array(McpCatalogOverride),
});
type ScopeState = typeof ScopeState.Type;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const empty: ScopeState = { revision: 0, definitions: [], overrides: [] };
interface SessionRow {
  readonly catalog_session_id: string;
  readonly thread_id: string;
  readonly project_id: string;
  readonly snapshot_json: string;
  readonly definitions_json: string;
  readonly overrides_json: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const policy = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  )?.managedPolicy;
  /** Under a policy, its servers stand in for the user's, which come back once it is gone. */
  const underPolicy = (definitions: ReadonlyArray<McpCatalogDefinition>) =>
    definitions.filter(
      ({ managed, name }) => (managed === true) === isManagedMcpServer(policy, name),
    );
  const refuseManaged = (
    input: Pick<PersistedMcpCatalogWriteInput, "policy"> & {
      readonly operation?: PolicyCheckedOperation;
    },
    definitions: ReadonlyArray<McpCatalogDefinition>,
  ) => {
    const { operation } = input;
    if (operation === undefined || operation.type === "reset") return Effect.void;
    const managedTarget = (id: McpServerId | undefined) =>
      definitions.some((definition) => definition.logicalServerId === id && definition.managed);
    const name =
      operation.type === "put-override"
        ? operation.override.name
        : "definition" in operation
          ? operation.definition.name
          : undefined;
    const target =
      operation.type === "put-override"
        ? operation.override.targetId
        : "logicalServerId" in operation
          ? operation.logicalServerId
          : undefined;
    if (input.policy === true || policy === undefined)
      return managedTarget(target) && input.policy !== true
        ? fail("This server is set by a policy.")
        : Effect.void;
    return isMcpServerListManaged(policy) ||
      managedTarget(target) ||
      (name !== undefined && isManagedMcpServer(policy, name))
      ? fail(`Managed by ${policy.organization}.`)
      : Effect.void;
  };
  // One pending invalidation is enough: subscribers always re-read authoritative state.
  const sessionChanges = yield* PubSub.sliding<void>(1);
  const notifySessionChanges = PubSub.publish(sessionChanges, undefined);
  const subscribeSessionChanges = PubSub.subscribe(sessionChanges).pipe(
    Effect.map((subscription) =>
      Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(subscription)),
    ),
  );
  const decode = <S extends Schema.Top>(schema: S, value: unknown) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError(() => fail("Invalid persisted MCP catalog.")),
    );
  const decodeJson = <S extends Schema.Top>(schema: S, value: string) =>
    Schema.decodeEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.mapError(() => fail("Invalid persisted MCP catalog.")),
    );
  const mapSqlErrors = <A, E, R>(program: Effect.Effect<A, E, R>) =>
    program.pipe(
      Effect.mapError((error): Exclude<E, SqlError.SqlError> | McpCatalogOperationError =>
        error && typeof error === "object" && "_tag" in error && error._tag === "SqlError"
          ? fail("MCP catalog persistence failed.")
          : (error as Exclude<E, SqlError.SqlError>),
      ),
    );
  const transaction = <A, E>(program: Effect.Effect<A, E>) =>
    sql.withTransaction(program).pipe(mapSqlErrors);
  const threadProject = Effect.fn("McpCatalogService.threadProject")(function* (threadId: string) {
    const rows = yield* sql<{
      project_id: string;
    }>`SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id=${threadId} AND deleted_at IS NULL`;
    if (!rows[0]) return yield* fail("MCP catalog thread is unavailable.");
    return rows[0].project_id;
  });
  const projectExists = Effect.fn("McpCatalogService.projectExists")(function* (projectId: string) {
    const rows =
      yield* sql`SELECT project_id FROM projection_projects WHERE project_id=${projectId} AND deleted_at IS NULL`;
    if (!rows.length) return yield* fail("MCP catalog project is unavailable.");
  });
  /**
   * A thread's own switches from when its servers came from Settings → Tools, for the ones among
   * `joining` that carry the same name now. Later changes are made to the session itself.
   */
  const threadSwitches = Effect.fn("McpCatalogService.threadSwitches")(function* (
    threadId: string,
    catalogSessionId: string,
    joining: ReadonlyArray<McpCatalogDefinition>,
  ) {
    if (joining.length === 0) return [];
    const rows = yield* sql<{
      switches: string | null;
    }>`SELECT json_extract(payload_json,'$.toolOverrides.mcpServers') AS switches FROM orchestration_v2_projection_threads WHERE thread_id=${threadId}`;
    if (!rows[0]?.switches) return [];
    const switches = yield* decodeJson(
      Schema.Record(Schema.String, Schema.Boolean),
      rows[0].switches,
    );
    const overrides: Array<McpCatalogOverride> = [];
    for (const [name, enabled] of Object.entries(switches)) {
      const server = joining.find((definition) => foldName(definition.name) === foldName(name));
      // Kept even where it changes nothing yet: a project's switch may still follow.
      if (server === undefined) continue;
      overrides.push({
        id: McpCatalogOverrideId.make(yield* random.uuidV4()),
        scope: "session",
        scopeId: catalogSessionId,
        targetId: server.logicalServerId,
        enabled,
      });
    }
    return overrides;
  });
  const sessionRow = Effect.fn("McpCatalogService.sessionRow")(function* (id: string) {
    const rows =
      yield* sql<SessionRow>`SELECT catalog_session_id,thread_id,project_id,snapshot_json,definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_sessions WHERE catalog_session_id=${id}`;
    if (!rows[0]) return yield* fail("MCP catalog session is unavailable.");
    const snapshot = yield* decodeJson(McpCatalogSnapshot, rows[0].snapshot_json);
    if (snapshot.disposedAt) return yield* fail("MCP catalog session is disposed.");
    if ((yield* threadProject(rows[0].thread_id)) !== rows[0].project_id)
      return yield* fail("MCP catalog session owner changed.");
    yield* projectExists(rows[0].project_id);
    return yield* followSettings({
      ...rows[0],
      snapshot,
      definitions: yield* decodeJson(Schema.Array(McpCatalogDefinition), rows[0].definitions_json),
      overrides: yield* decodeJson(Schema.Array(McpCatalogOverride), rows[0].overrides_json),
    });
  });
  /**
   * A session keeps a copy of the servers it inherits. Every read brings the copy up to date, so a
   * settings change costs nothing for the threads nobody has open. The session's own servers and
   * its changes to inherited ones stay.
   */
  const followSettings = Effect.fn("McpCatalogService.followSettings")(function* (
    row: SessionRow & {
      readonly snapshot: McpCatalogSnapshot;
      readonly definitions: ReadonlyArray<McpCatalogDefinition>;
      readonly overrides: ReadonlyArray<McpCatalogOverride>;
    },
  ) {
    const { snapshot } = row;
    const idsOf = (definitions: ReadonlyArray<McpCatalogDefinition>) =>
      new Set(definitions.map(({ logicalServerId }) => logicalServerId));
    const inherited = yield* baseline(row.project_id);
    const inheritedIds = idsOf(inherited);
    const inheritedBefore = idsOf(snapshot.baseline);
    const own = underPolicy(row.definitions).filter(
      ({ scope, logicalServerId }) =>
        scope === "session" &&
        (inheritedIds.has(logicalServerId) || !inheritedBefore.has(logicalServerId)),
    );
    const known = [
      ...row.overrides,
      ...(yield* threadSwitches(
        row.thread_id,
        row.catalog_session_id,
        inherited.filter(({ logicalServerId }) => !inheritedBefore.has(logicalServerId)),
      )),
    ];
    const compose = (definitions: ReadonlyArray<McpCatalogDefinition>) => {
      const ids = idsOf(definitions);
      const overrides = known.filter(({ targetId }) => ids.has(targetId));
      return {
        definitions,
        overrides,
        desired: underPolicy(applyMcpCatalogOverrides(definitions, overrides)),
      };
    };
    const ownIds = idsOf(own);
    const current = compose([
      ...inherited.filter(({ logicalServerId }) => !ownIds.has(logicalServerId)),
      ...own,
    ]);
    const next = (yield* Effect.isSuccess(validate(current.desired)))
      ? current
      : // Its own server clashes with a new one: it keeps what it had, less what was removed.
        compose(
          row.definitions.filter(
            ({ logicalServerId }) =>
              inheritedIds.has(logicalServerId) || ownIds.has(logicalServerId),
          ),
        );
    if (
      encodeJson(next.desired) === encodeJson(snapshot.desired) &&
      encodeJson(inherited) === encodeJson(snapshot.baseline)
    )
      return row;
    const served = (desired: ReadonlyArray<McpCatalogDefinition>) =>
      encodeJson(
        resolveSessionCatalog({
          desired,
          harnessInstanceId: snapshot.harnessInstanceId,
          harnessCapability: "live",
        }),
      );
    // A change to servers this harness doesn't get leaves its agent as it is.
    const changed = served(next.desired) !== served(snapshot.desired);
    const applied =
      snapshot.application?.status === "applied" &&
      snapshot.application.revision === snapshot.desiredRevision;
    yield* sql`UPDATE xcode_workflow_v2_mcp_catalog_sessions SET definitions_json=${encodeJson(next.definitions)},overrides_json=${encodeJson(next.overrides)} WHERE catalog_session_id=${row.catalog_session_id}`;
    return {
      ...row,
      definitions: next.definitions,
      overrides: next.overrides,
      snapshot: yield* saveSession(
        {
          ...snapshot,
          baseline: inherited,
          desired: next.desired,
          ...(changed
            ? { desiredRevision: snapshot.desiredRevision + 1 }
            : applied
              ? { applied: next.desired }
              : {}),
        },
        changed || !applied,
      ),
    };
  });
  const loadScope = Effect.fn("McpCatalogService.loadScope")(function* (
    scope: "global" | "project",
    scopeId: string,
  ) {
    const rows = yield* sql<{
      revision: number;
      definitions_json: string;
      overrides_json: string;
    }>`SELECT revision,definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_scopes WHERE scope=${scope} AND scope_id=${scopeId}`;
    if (!rows[0]) return empty;
    return yield* decode(ScopeState, {
      revision: rows[0].revision,
      definitions: yield* decodeJson(Schema.Array(McpCatalogDefinition), rows[0].definitions_json),
      overrides: yield* decodeJson(Schema.Array(McpCatalogOverride), rows[0].overrides_json),
    });
  });
  const authorize = Effect.fn("McpCatalogService.authorize")(function* (
    input: McpCatalogReadInput,
    actor: McpCatalogActor,
    write: boolean,
  ) {
    let scopes = actor.scopes;
    if (actor.authSessionId !== undefined) {
      const rows = yield* sql<{
        scopes: string;
        expires_at: string;
        revoked_at: string | null;
      }>`SELECT scopes,expires_at,revoked_at FROM auth_sessions WHERE session_id=${actor.authSessionId}`;
      const row = rows[0];
      if (!row || row.revoked_at !== null) return yield* fail("MCP catalog permission denied.");
      const expiresAt = yield* decode(Schema.DateTimeUtcFromString, row.expires_at);
      if (expiresAt.epochMilliseconds <= (yield* DateTime.now).epochMilliseconds)
        return yield* fail("MCP catalog permission denied.");
      scopes = yield* decodeJson(AuthEnvironmentScopes, row.scopes);
    }
    if (!scopes.includes(write ? AuthSettingsWriteScope : AuthOrchestrationReadScope))
      return yield* fail("MCP catalog permission denied.");
    if (input.scope === "global") {
      if (actor.projectId || actor.threadId || input.scopeId !== actor.environmentId)
        return yield* fail("MCP global catalog owner mismatch.");
    } else if (input.scope === "project") {
      if (actor.threadId || (actor.projectId && actor.projectId !== input.scopeId))
        return yield* fail("MCP project catalog owner mismatch.");
      if (write)
        yield* assertOrdinaryAssistantDestination({
          projectId: ProjectId.make(input.scopeId),
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(() =>
            fail("Assistant resources must be selected through its configuration."),
          ),
        );
      yield* projectExists(input.scopeId);
    } else {
      const row = yield* sessionRow(input.scopeId);
      if (write)
        yield* assertOrdinaryAssistantDestination({
          projectId: ProjectId.make(row.project_id),
          threadId: ThreadId.make(row.thread_id),
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(() =>
            fail("Assistant resources must be selected through its configuration."),
          ),
        );
      if (
        (actor.projectId && actor.projectId !== row.project_id) ||
        (actor.threadId && actor.threadId !== row.thread_id)
      )
        return yield* fail("MCP session catalog owner mismatch.");
    }
  });
  const readState = Effect.fn("McpCatalogService.readState")(function* (
    input: McpCatalogReadInput,
  ) {
    if (input.scope !== "session") return yield* loadScope(input.scope, input.scopeId);
    const { snapshot, definitions, overrides } = yield* sessionRow(input.scopeId);
    return { revision: snapshot.desiredRevision, definitions, overrides, snapshot };
  });
  const read = Effect.fn("McpCatalogService.read")(function* (
    input: McpCatalogReadInput,
    actor: McpCatalogActor,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        yield* authorize(input, actor, false);
        return yield* readState(input);
      }),
    );
  });
  const readForWrite = Effect.fn("McpCatalogService.readForWrite")(function* (
    input: McpCatalogReadInput,
    actor: McpCatalogActor,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        yield* authorize(input, actor, true);
        return yield* readState(input);
      }),
    );
  });
  const authorizeWrite = Effect.fn("McpCatalogService.authorizeWrite")(function* (
    input: Pick<McpCatalogWriteInput, "scope" | "scopeId" | "expectedRevision"> & {
      readonly policy?: true;
      /** Checked against the policy too, before any one-use secret is spent on it. */
      readonly operation?: PolicyCheckedOperation;
    },
    actor: McpCatalogActor,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        yield* authorize(input, actor, true);
        const state = yield* readState(input);
        yield* refuseManaged(
          input,
          input.scope === "session"
            ? state.definitions
            : [...(yield* globalDefinitions()), ...state.definitions],
        );
        if (state.revision !== input.expectedRevision)
          return yield* new McpCatalogStaleRevisionError({
            scope: input.scope,
            scopeId: input.scopeId,
            expectedRevision: input.expectedRevision,
            actualRevision: state.revision,
          });
        return state;
      }),
    );
  });
  const saveSession = Effect.fn("McpCatalogService.saveSession")(function* (
    snapshot: McpCatalogSnapshot,
    pending: boolean,
  ) {
    yield* sql`UPDATE xcode_workflow_v2_mcp_catalog_sessions SET snapshot_json=${encodeJson(snapshot)},pending_apply=${pending ? 1 : 0} WHERE catalog_session_id=${snapshot.catalogSessionId}`;
    return snapshot;
  });
  const globalDefinitions = Effect.fn("McpCatalogService.globalDefinitions")(function* () {
    const globals = yield* sql<{
      definitions_json: string;
    }>`SELECT definitions_json FROM xcode_workflow_v2_mcp_catalog_scopes WHERE scope='global'`;
    const definitions: Array<McpCatalogDefinition> = [];
    for (const row of globals)
      definitions.push(
        ...(yield* decodeJson(Schema.Array(McpCatalogDefinition), row.definitions_json)),
      );
    return definitions;
  });
  const baseline = Effect.fn("McpCatalogService.baseline")(function* (projectId: string) {
    const definitions = yield* globalDefinitions();
    const project = yield* loadScope("project", projectId);
    return underPolicy(
      catalogBaselineForProject({
        globalDefinitions: definitions,
        projectDefinitions: project.definitions,
        projectOverrides: project.overrides,
        projectId,
      }),
    );
  });
  const validate = (definitions: readonly McpCatalogDefinition[]) =>
    Effect.try({
      try: () => validateEffectiveCatalog({ definitions: underPolicy(definitions) }),
      catch: (e) => e as McpCatalogMutationError,
    });
  /** A project's changes to a server that is gone would keep its secrets. */
  const removeOverridesOf = Effect.fn("McpCatalogService.removeOverridesOf")(function* (
    removed: McpServerId,
  ) {
    const projects = yield* sql<{
      scope_id: string;
      overrides_json: string;
    }>`SELECT scope_id,overrides_json FROM xcode_workflow_v2_mcp_catalog_scopes WHERE scope='project'`;
    for (const project of projects) {
      const overrides = yield* decodeJson(Schema.Array(McpCatalogOverride), project.overrides_json);
      const kept = overrides.filter(({ targetId }) => targetId !== removed);
      if (kept.length < overrides.length)
        yield* sql`UPDATE xcode_workflow_v2_mcp_catalog_scopes SET overrides_json=${encodeJson(kept)},revision=revision+1 WHERE scope='project' AND scope_id=${project.scope_id}`;
    }
  });
  const write = Effect.fn("McpCatalogService.write")(function* (
    input: PersistedMcpCatalogWriteInput,
    actor: McpCatalogActor,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const current = yield* authorizeWrite(input, actor);
        let definitions = [...current.definitions];
        let overrides = [...current.overrides];
        const operation = input.operation;
        if (operation.type === "create" || operation.type === "update") {
          // Schema decoding strips unknown fields, so reject secret bytes before decoding can hide them.
          if (encodeJson(operation.definition.transport).includes('"value":'))
            return yield* fail("Credential values cannot enter the catalog.");
          const transport = yield* decode(ProjectMcpTransport, operation.definition.transport);
          const id = operation.logicalServerId ?? McpServerId.make(yield* random.uuidV4());
          const previous = definitions.find((d) => d.logicalServerId === id);
          if ((operation.type === "create") === Boolean(previous))
            return yield* fail("MCP catalog logical server identity conflicts.");
          if (
            operation.type === "create" &&
            input.scope === "project" &&
            (yield* globalDefinitions()).some((definition) => definition.logicalServerId === id)
          )
            return yield* fail("MCP catalog logical identity already belongs to the global scope.");
          if (operation.type === "create" && input.scope === "global") {
            const projects = yield* sql<{
              definitions_json: string;
            }>`SELECT definitions_json FROM xcode_workflow_v2_mcp_catalog_scopes WHERE scope='project'`;
            for (const project of projects)
              if (
                (yield* decodeJson(
                  Schema.Array(McpCatalogDefinition),
                  project.definitions_json,
                )).some((definition) => definition.logicalServerId === id)
              )
                return yield* fail(
                  "MCP catalog logical identity already belongs to a project scope.",
                );
          }
          const definitionId =
            operation.definitionId ??
            (previous && !hasCatalogTransportIdentityChange(previous.transport, transport)
              ? previous.definitionId
              : McpDefinitionId.make(yield* random.uuidV4()));
          const definition = yield* decode(McpCatalogDefinition, {
            ...operation.definition,
            transport,
            logicalServerId: id,
            definitionId,
            scope: input.scope,
            scopeId: input.scopeId,
            revision: current.revision + 1,
            ...(input.policy === true ? { managed: true } : {}),
          });
          definitions = definitions.filter((d) => d.logicalServerId !== id).concat(definition);
        } else if (operation.type === "remove") {
          if (!definitions.some((d) => d.logicalServerId === operation.logicalServerId))
            return yield* fail("MCP catalog server not found.");
          definitions = definitions.filter((d) => d.logicalServerId !== operation.logicalServerId);
        } else if (operation.type === "put-override") {
          if (
            input.scope === "global" ||
            operation.override.scope !== input.scope ||
            operation.override.scopeId !== input.scopeId
          )
            return yield* fail("MCP catalog override owner mismatch.");
          if (encodeJson(operation.override).includes('"value":'))
            return yield* fail("Credential values cannot enter the catalog.");
          const patch = yield* decode(McpCatalogOverride, operation.override);
          const candidates = input.scope === "session" ? definitions : yield* globalDefinitions();
          if (!candidates.some((d) => d.logicalServerId === patch.targetId))
            return yield* fail("MCP catalog override target not found.");
          overrides = overrides
            .filter((o) => o.id !== patch.id && o.targetId !== patch.targetId)
            .concat(patch);
        } else if (operation.type === "remove-override") {
          if (input.scope === "global" || !overrides.some((o) => o.id === operation.overrideId))
            return yield* fail("MCP catalog override not found.");
          overrides = overrides.filter((o) => o.id !== operation.overrideId);
        } else {
          if (input.scope !== "session") return yield* fail("Only a session catalog can reset.");
          definitions = [...(yield* baseline((yield* sessionRow(input.scopeId)).project_id))];
          overrides = [];
        }
        if (input.scope === "session") {
          const desired = underPolicy(applyMcpCatalogOverrides(definitions, overrides));
          yield* validate(desired);
          const row = yield* sessionRow(input.scopeId);
          yield* sql`UPDATE xcode_workflow_v2_mcp_catalog_sessions SET definitions_json=${encodeJson(definitions)},overrides_json=${encodeJson(overrides)} WHERE catalog_session_id=${input.scopeId}`;
          const snapshot = yield* saveSession(
            {
              ...row.snapshot,
              desired,
              baseline: operation.type === "reset" ? definitions : row.snapshot.baseline,
              desiredRevision: current.revision + 1,
            },
            true,
          );
          return { revision: snapshot.desiredRevision, definitions, overrides, snapshot };
        }
        yield* validate(
          input.scope === "project"
            ? catalogBaselineForProject({
                globalDefinitions: yield* globalDefinitions(),
                projectDefinitions: definitions,
                projectOverrides: overrides,
                projectId: input.scopeId,
              })
            : definitions,
        );
        if (input.scope === "global") {
          const projects = yield* sql<{
            scope_id: string;
            definitions_json: string;
            overrides_json: string;
          }>`SELECT scope_id,definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_scopes WHERE scope='project'`;
          for (const project of projects)
            yield* validate(
              catalogBaselineForProject({
                globalDefinitions: definitions,
                projectDefinitions: yield* decodeJson(
                  Schema.Array(McpCatalogDefinition),
                  project.definitions_json,
                ),
                projectOverrides: yield* decodeJson(
                  Schema.Array(McpCatalogOverride),
                  project.overrides_json,
                ),
                projectId: project.scope_id,
              }),
            );
        }
        yield* sql`INSERT INTO xcode_workflow_v2_mcp_catalog_scopes(scope,scope_id,revision,definitions_json,overrides_json) VALUES(${input.scope},${input.scopeId},${current.revision + 1},${encodeJson(definitions)},${encodeJson(overrides)}) ON CONFLICT(scope,scope_id) DO UPDATE SET revision=excluded.revision,definitions_json=excluded.definitions_json,overrides_json=excluded.overrides_json`;
        if (operation.type === "remove") yield* removeOverridesOf(operation.logicalServerId);
        return { revision: current.revision + 1, definitions, overrides };
      }),
    ).pipe(Effect.ensuring(notifySessionChanges));
  });
  const sessionAccess = Effect.fn("McpCatalogService.sessionAccess")(function* (
    input: CatalogSessionRequest,
    actor: McpCatalogActor | undefined,
    write: boolean,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        if (actor)
          yield* authorize({ scope: "session", scopeId: input.mcpCatalogSessionId }, actor, write);
        const row = yield* sessionRow(input.mcpCatalogSessionId);
        if (row.thread_id !== input.threadId)
          return yield* fail("MCP catalog thread owner mismatch.");
        return row.snapshot;
      }),
    );
  });
  const getSession = Effect.fn("McpCatalogService.getSession")(function* (
    input: CatalogSessionRequest,
    actor?: McpCatalogActor,
  ) {
    return yield* sessionAccess(input, actor, false);
  });
  const getSessionForWrite = Effect.fn("McpCatalogService.getSessionForWrite")(function* (
    input: CatalogSessionRequest,
    actor: McpCatalogActor,
  ) {
    return yield* sessionAccess(input, actor, true);
  });
  const activeSessionForThread = Effect.fn("McpCatalogService.activeSessionForThread")(function* (
    threadId: ThreadId,
    actor?: McpCatalogActor,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const projectId = yield* threadProject(threadId);
        yield* projectExists(projectId);
        if (actor) yield* authorize({ scope: "project", scopeId: projectId }, actor, false);
        const rows = yield* sql<{
          catalog_session_id: string;
        }>`SELECT catalog_session_id FROM xcode_workflow_v2_mcp_catalog_sessions WHERE thread_id=${threadId} AND json_extract(snapshot_json,'$.disposedAt') IS NULL`;
        return rows[0] ? (yield* sessionRow(rows[0].catalog_session_id)).snapshot : undefined;
      }),
    );
  });
  const materializeSession = Effect.fn("McpCatalogService.materializeSession")(function* (
    input: MaterializeSessionInput,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        yield* projectExists(input.projectId);
        if ((yield* threadProject(input.threadId)) !== input.projectId)
          return yield* fail("MCP catalog thread project mismatch.");
        const rows =
          yield* sql<SessionRow>`SELECT catalog_session_id,thread_id,project_id,snapshot_json,definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_sessions WHERE thread_id=${input.threadId}`;
        for (const row of rows) {
          if ((yield* decodeJson(McpCatalogSnapshot, row.snapshot_json)).disposedAt) continue;
          const { snapshot } = yield* sessionRow(row.catalog_session_id);
          if (input.mcpCatalogSessionId && snapshot.catalogSessionId !== input.mcpCatalogSessionId)
            return yield* fail("MCP catalog session identity mismatch.");
          if (snapshot.harnessInstanceId !== input.harnessInstanceId) {
            const revision = snapshot.desiredRevision + 1;
            // The native lifecycle owner revokes the old gateway first; provider filtering belongs to resolution.
            return yield* saveSession(
              {
                ...snapshot,
                harnessInstanceId: input.harnessInstanceId,
                desiredRevision: revision,
                application: {
                  status: "restart-required",
                  revision,
                  failedAt: DateTime.formatIso(yield* DateTime.now),
                  reason: "The new provider has not acknowledged this MCP catalog.",
                },
              },
              true,
            );
          }
          return snapshot;
        }
        const definitions = yield* baseline(input.projectId);
        const catalogSessionId =
          input.mcpCatalogSessionId ?? McpCatalogSessionId.make(yield* random.uuidV4());
        const overrides = yield* threadSwitches(input.threadId, catalogSessionId, definitions);
        const desired = underPolicy(applyMcpCatalogOverrides(definitions, overrides));
        yield* validate(desired);
        const snapshot: McpCatalogSnapshot = {
          catalogSessionId,
          threadId: input.threadId,
          harnessInstanceId: input.harnessInstanceId,
          baseline: definitions,
          desired,
          applied: [],
          desiredRevision: 1,
          appliedRevision: 0,
        };
        yield* sql`INSERT INTO xcode_workflow_v2_mcp_catalog_sessions(catalog_session_id,thread_id,project_id,snapshot_json,definitions_json,overrides_json,pending_apply) VALUES(${snapshot.catalogSessionId},${input.threadId},${input.projectId},${encodeJson(snapshot)},${encodeJson(definitions)},${encodeJson(overrides)},1)`;
        return snapshot;
      }),
    ).pipe(Effect.ensuring(notifySessionChanges));
  });
  const recordApplication = Effect.fn("McpCatalogService.recordApplication")(function* (
    input: CatalogApplicationInput,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const snapshot = yield* getSession(input);
        if (snapshot.desiredRevision !== input.revision)
          return yield* new McpCatalogStaleRevisionError({
            scope: "session",
            scopeId: input.mcpCatalogSessionId,
            expectedRevision: input.revision,
            actualRevision: snapshot.desiredRevision,
          });
        const now = DateTime.formatIso(yield* DateTime.now);
        return yield* saveSession(
          {
            ...snapshot,
            ...(input.status === "applied"
              ? { applied: snapshot.desired, appliedRevision: input.revision }
              : {}),
            application:
              input.status === "pending"
                ? undefined
                : input.status === "applied"
                  ? {
                      status: "applied",
                      revision: input.revision,
                      appliedAt: now,
                      ...(input.failures?.length ? { failures: input.failures } : {}),
                    }
                  : {
                      status: input.status,
                      revision: input.revision,
                      failedAt: now,
                      reason: (input.reason ?? "MCP catalog application requires attention.").slice(
                        0,
                        512,
                      ),
                    },
          },
          input.status !== "applied",
        );
      }),
    ).pipe(Effect.ensuring(notifySessionChanges));
  });
  const pendingApplications = Effect.fn("McpCatalogService.pendingApplications")(function* (
    input: { readonly after?: string; readonly limit?: number } = {},
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const limit = Number.isFinite(input.limit ?? 100)
          ? Math.min(100, Math.max(1, Math.trunc(input.limit ?? 100)))
          : 100;
        const rows =
          yield* sql<SessionRow>`SELECT catalog_session_id,thread_id,project_id,snapshot_json,definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_sessions WHERE pending_apply=1 AND catalog_session_id>${input.after ?? ""} ORDER BY catalog_session_id LIMIT ${limit}`;
        return yield* Effect.forEach(rows, (row) =>
          decodeJson(McpCatalogSnapshot, row.snapshot_json),
        );
      }),
    );
  });
  const disposeSession = Effect.fn("McpCatalogService.disposeSession")(function* (
    input: CatalogSessionRequest,
  ) {
    yield* transaction(
      Effect.gen(function* () {
        const rows =
          yield* sql<SessionRow>`SELECT catalog_session_id,thread_id,project_id,snapshot_json,definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_sessions WHERE catalog_session_id=${input.mcpCatalogSessionId}`;
        if (!rows[0]) return;
        if (rows[0].thread_id !== input.threadId)
          return yield* fail("MCP catalog thread owner mismatch.");
        const snapshot = yield* decodeJson(McpCatalogSnapshot, rows[0].snapshot_json);
        yield* saveSession(
          { ...snapshot, disposedAt: DateTime.formatIso(yield* DateTime.now) },
          false,
        );
      }),
    ).pipe(Effect.ensuring(notifySessionChanges));
  });
  /** Deleting is final for threads and projects, so nothing of theirs is used or kept again. */
  const ofDeletedThread = sql`(EXISTS(SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id=xcode_workflow_v2_mcp_catalog_sessions.thread_id AND t.deleted_at IS NOT NULL) OR EXISTS(SELECT 1 FROM projection_projects p WHERE p.project_id=xcode_workflow_v2_mcp_catalog_sessions.project_id AND p.deleted_at IS NOT NULL))`;
  const retainedDefinitions = Effect.fn("McpCatalogService.retainedDefinitions")(function* () {
    // Secret reconciliation must finish reading every retained generation before deleting any refs.
    return yield* transaction(
      Effect.gen(function* () {
        const rows = yield* sql<{
          definitions_json: string;
          overrides_json: string;
        }>`SELECT definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_scopes WHERE NOT (scope='project' AND EXISTS(SELECT 1 FROM projection_projects p WHERE p.project_id=scope_id AND p.deleted_at IS NOT NULL))`;
        const definitions: Array<McpCatalogDefinition> = [];
        for (const row of rows) {
          definitions.push(
            ...(yield* decodeJson(Schema.Array(McpCatalogDefinition), row.definitions_json)),
          );
          const overrides = yield* decodeJson(Schema.Array(McpCatalogOverride), row.overrides_json);
          for (const override of overrides)
            if (override.transport && override.transportDefinitionId)
              definitions.push({
                definitionId: override.transportDefinitionId,
                logicalServerId: override.targetId,
                scope: override.scope,
                scopeId: override.scopeId,
                name: override.name ?? "Override",
                transport: override.transport,
                enabled: override.enabled ?? true,
                harnessInstanceIds: override.harnessInstanceIds ?? [],
                revision: 0,
              });
        }
        // Inherited copies follow settings, so only what a session added or changed counts. A
        // connection still open on an older copy holds a lease on its secrets instead.
        const inherited = new Set(definitions.map(({ logicalServerId }) => logicalServerId));
        const sessions = yield* sql<
          Pick<SessionRow, "definitions_json" | "overrides_json">
        >`SELECT definitions_json,overrides_json FROM xcode_workflow_v2_mcp_catalog_sessions WHERE json_extract(snapshot_json,'$.disposedAt') IS NULL AND (overrides_json<>'[]' OR instr(definitions_json,'"scope":"session"')>0) AND NOT ${ofDeletedThread}`;
        for (const row of sessions) {
          const own = (yield* decodeJson(
            Schema.Array(McpCatalogDefinition),
            row.definitions_json,
          )).filter(({ scope }) => scope === "session");
          definitions.push(...own);
          const overrides = yield* decodeJson(Schema.Array(McpCatalogOverride), row.overrides_json);
          for (const override of overrides)
            if (
              override.transport &&
              override.transportDefinitionId &&
              (inherited.has(override.targetId) ||
                own.some(({ logicalServerId }) => logicalServerId === override.targetId))
            )
              definitions.push({
                definitionId: override.transportDefinitionId,
                logicalServerId: override.targetId,
                scope: override.scope,
                scopeId: override.scopeId,
                name: override.name ?? "Override",
                transport: override.transport,
                enabled: override.enabled ?? true,
                harnessInstanceIds: override.harnessInstanceIds ?? [],
                revision: 0,
              });
        }
        return definitions;
      }),
    );
  });
  const requestApplication = Effect.fn("McpCatalogService.requestApplication")(function* (
    input: CatalogSessionRequest & {
      /** The same servers have something new for the agent, such as tools behind a sign-in. */
      readonly advance?: boolean;
    },
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const session = yield* getSession(input);
        const snapshot = input.advance
          ? { ...session, desiredRevision: session.desiredRevision + 1 }
          : session;
        return yield* saveSession(
          {
            ...snapshot,
            application: {
              status: "restart-required",
              revision: snapshot.desiredRevision,
              failedAt: DateTime.formatIso(yield* DateTime.now),
              reason: "The current provider runtime has not acknowledged this MCP catalog.",
            },
          },
          true,
        );
      }),
    ).pipe(Effect.ensuring(notifySessionChanges));
  });
  /** The policy's servers that sessions get from here. */
  const managedServers = Effect.fn("McpCatalogService.managedServers")(function* () {
    if (policy === undefined) return [];
    return underPolicy(yield* mapSqlErrors(globalDefinitions())).filter(({ managed }) => managed);
  });
  return {
    managedServers,
    subscribeSessionChanges,
    read,
    readForWrite,
    write,
    authorizeWrite,
    getSession,
    getSessionForWrite,
    materializeSession,
    activeSessionForThread,
    threadProject,
    pendingApplications,
    recordApplication,
    disposeSession,
    retainedDefinitions,
    requestApplication,
  };
});
export class McpCatalogService extends Context.Service<
  McpCatalogService,
  Effect.Success<typeof make>
>()("xcode/mcp/McpCatalogService") {}
export const layer = Layer.effect(McpCatalogService, make);
