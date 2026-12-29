import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, SecretRef, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { HarnessInstanceId } from "./harnessInstance.ts";
import { SecretReference } from "./secretReference.ts";

const PROJECT_MCP_NAME_MAX_LENGTH = 120;
const PROJECT_MCP_URL_MAX_LENGTH = 2048;
const PROJECT_MCP_OAUTH_AUTHORIZATION_URL_MAX_LENGTH = 4_096;

export const McpServerId = TrimmedNonEmptyString.pipe(Schema.brand("McpServerId"));
export type McpServerId = typeof McpServerId.Type;

const isLoopbackHostname = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "[::1]" ||
  hostname === "::1" ||
  /^127(?:\.\d{1,3}){3}$/.test(hostname);

const serverUrl = (value: string): URL | undefined => {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === ""
    ? url
    : undefined;
};

const isCredentialUrl = (value: string): boolean => {
  const url = serverUrl(value);
  return url !== undefined && (url.protocol === "https:" || isLoopbackHostname(url.hostname));
};

/**
 * A variable can stand for any part of an address, so this only refuses one that could never be
 * allowed. What the variables make of it is checked each time it is used.
 */
const mayBecome = (value: string, isAllowed: (url: string) => boolean): boolean =>
  value.search(ENVIRONMENT_REFERENCE) === 0 ||
  isAllowed(
    value.replace(ENVIRONMENT_REFERENCE, (_match, _name, _fallback, offset: number) =>
      /:\d*$/.test(value.slice(0, offset)) ? "0" : "localhost",
    ),
  );

export const ProjectMcpUrl = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(PROJECT_MCP_URL_MAX_LENGTH),
  Schema.makeFilter((value) => mayBecome(value, (url) => serverUrl(url) !== undefined), {
    message: "Expected an HTTP or HTTPS MCP URL without a user name or password",
  }),
);
export type ProjectMcpUrl = typeof ProjectMcpUrl.Type;

/** Whether a header or sign-in may go to this address: over HTTPS, or to X Code's own machine. */
export const mcpAddressTakesSecrets = (url: string): boolean => mayBecome(url, isCredentialUrl);

/** An address of a sign-in server the user trusts with their client; a token endpoint may have a query. */
export const ProjectMcpOAuthAddress = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(PROJECT_MCP_URL_MAX_LENGTH),
  Schema.makeFilter(isCredentialUrl, {
    message: "Expected an HTTPS or loopback HTTP sign-in address",
  }),
);

export const parseProjectMcpOAuthAuthorizationUrl = (value: string): string | undefined => {
  if (value.length > PROJECT_MCP_OAUTH_AUTHORIZATION_URL_MAX_LENGTH) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username !== "" ||
      url.password !== ""
    ) {
      return undefined;
    }
    const canonical = url.toString();
    return canonical.length <= PROJECT_MCP_OAUTH_AUTHORIZATION_URL_MAX_LENGTH
      ? canonical
      : undefined;
  } catch {
    return undefined;
  }
};

const PROJECT_MCP_STDIO_COMMAND_MAX_LENGTH = 1024;
const PROJECT_MCP_STDIO_ARGUMENT_MAX_LENGTH = 4096;
const PROJECT_MCP_STDIO_ARGUMENT_LIMIT = 128;
const PROJECT_MCP_ENVIRONMENT_VARIABLE_LIMIT = 64;
const PROJECT_MCP_HEADER_LIMIT = 64;
const PROJECT_MCP_CREDENTIAL_NAME_MAX_LENGTH = 120;
const PROJECT_MCP_CREDENTIAL_VALUE_MAX_LENGTH = 16 * 1024;
const PROJECT_MCP_APPLICATION_REASON_MAX_LENGTH = 1_000;

export const ProjectMcpOAuthAuthorizationUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROJECT_MCP_OAUTH_AUTHORIZATION_URL_MAX_LENGTH),
  Schema.makeFilter((value) => parseProjectMcpOAuthAuthorizationUrl(value) !== undefined, {
    message: "Expected an HTTP or HTTPS OAuth authorization URL",
  }),
);
export type ProjectMcpOAuthAuthorizationUrl = typeof ProjectMcpOAuthAuthorizationUrl.Type;

export const ProjectMcpCredentialId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("ProjectMcpCredentialId"),
);
export type ProjectMcpCredentialId = typeof ProjectMcpCredentialId.Type;

export const ProjectMcpCredentialName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROJECT_MCP_CREDENTIAL_NAME_MAX_LENGTH),
);
export type ProjectMcpCredentialName = typeof ProjectMcpCredentialName.Type;

export const ProjectMcpCredentialValue = Schema.String.check(
  Schema.isMaxLength(PROJECT_MCP_CREDENTIAL_VALUE_MAX_LENGTH),
);
export type ProjectMcpCredentialValue = typeof ProjectMcpCredentialValue.Type;

/** `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's. */
export const ENVIRONMENT_REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Where a credential is read from each time the server is used, instead of being stored. It is not
 * itself a secret, so clients show it as written: a secret provider's reference, or text such as
 * `Bearer ${TOKEN}` naming variables of the machine X Code runs on.
 */
export const ProjectMcpCredentialSource = Schema.Union([
  SecretReference,
  Schema.Struct({
    environment: TrimmedNonEmptyString.check(
      Schema.isMaxLength(1024),
      Schema.makeFilter((text) => text.search(ENVIRONMENT_REFERENCE) !== -1, {
        message: "Expected a variable such as ${TOKEN}",
      }),
    ),
  }),
]);
export type ProjectMcpCredentialSource = typeof ProjectMcpCredentialSource.Type;
const CredentialSource = Schema.optional(ProjectMcpCredentialSource);

export const ProjectMcpCredentialRef = Schema.Struct({
  id: ProjectMcpCredentialId,
  name: ProjectMcpCredentialName,
  /** Set when nothing is stored under the id. */
  source: CredentialSource,
});
export type ProjectMcpCredentialRef = typeof ProjectMcpCredentialRef.Type;

export const ProjectMcpCredentialDraft = Schema.Struct({
  id: Schema.optional(ProjectMcpCredentialId),
  name: ProjectMcpCredentialName,
  value: Schema.optional(ProjectMcpCredentialValue),
  source: CredentialSource,
}).check(
  Schema.makeFilter(
    ({ id, value, source }) =>
      value === undefined ? id !== undefined || source !== undefined : source === undefined,
    { message: "Expected a retained credential ID, or either a credential value or its source" },
  ),
);
export type ProjectMcpCredentialDraft = typeof ProjectMcpCredentialDraft.Type;

export const ProjectMcpEnvironmentVariableName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.makeFilter((value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value), {
    message: "Expected an environment variable name",
  }),
).pipe(Schema.brand("ProjectMcpEnvironmentVariableName"));
export type ProjectMcpEnvironmentVariableName = typeof ProjectMcpEnvironmentVariableName.Type;

const ProjectMcpStdioArgument = Schema.String.check(
  Schema.isMaxLength(PROJECT_MCP_STDIO_ARGUMENT_MAX_LENGTH),
);

const ProjectMcpStdioCommand = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROJECT_MCP_STDIO_COMMAND_MAX_LENGTH),
);

const ProjectMcpStdioEnvironmentVariable = Schema.Struct({
  name: ProjectMcpEnvironmentVariableName,
  credential: ProjectMcpCredentialRef,
});
export type ProjectMcpStdioEnvironmentVariable = typeof ProjectMcpStdioEnvironmentVariable.Type;

const ProjectMcpStdioEnvironmentVariableDraft = Schema.Struct({
  name: ProjectMcpEnvironmentVariableName,
  credential: ProjectMcpCredentialDraft,
});

export const ProjectMcpHeaderName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.makeFilter((value) => /^[!#$%&'*+.^_|~0-9A-Za-z-]+$/.test(value), {
    message: "Expected an HTTP header name",
  }),
).pipe(Schema.brand("ProjectMcpHeaderName"));
export type ProjectMcpHeaderName = typeof ProjectMcpHeaderName.Type;

const ProjectMcpHeader = Schema.Struct({
  name: ProjectMcpHeaderName,
  credential: ProjectMcpCredentialRef,
});
export type ProjectMcpHeader = typeof ProjectMcpHeader.Type;

const ProjectMcpHeaderDraft = Schema.Struct({
  name: ProjectMcpHeaderName,
  credential: ProjectMcpCredentialDraft,
});

/**
 * Where a registered client signs in, when that isn't the MCP server's own origin. A client secret
 * goes nowhere else, so what the server says about its sign-in can't send it to another address.
 */
const ProjectMcpOAuthPins = {
  issuer: Schema.optional(ProjectMcpOAuthAddress),
  tokenEndpoint: Schema.optional(ProjectMcpOAuthAddress),
};

const ProjectMcpOAuthRegistration = Schema.Union([
  Schema.Struct({ type: Schema.Literal("automatic") }),
  Schema.Struct({
    type: Schema.Literal("pre-registered"),
    clientId: TrimmedNonEmptyString,
    clientSecret: Schema.optional(ProjectMcpCredentialRef),
    ...ProjectMcpOAuthPins,
  }),
]);

const ProjectMcpOAuthRegistrationDraft = Schema.Union([
  Schema.Struct({ type: Schema.Literal("automatic") }),
  Schema.Struct({
    type: Schema.Literal("pre-registered"),
    clientId: TrimmedNonEmptyString,
    clientSecret: Schema.optional(ProjectMcpCredentialDraft),
    ...ProjectMcpOAuthPins,
  }),
]);

const NoHttpAuthorization = Schema.Struct({
  type: Schema.Literal("none"),
  /** The server couldn't be asked yet whether it takes a sign-in. X Code asks once it answers. */
  undecided: Schema.optional(Schema.Boolean),
});

export const ProjectMcpHttpAuthorization = Schema.Union([
  NoHttpAuthorization,
  Schema.Struct({ type: Schema.Literal("oauth"), registration: ProjectMcpOAuthRegistration }),
]);
export type ProjectMcpHttpAuthorization = typeof ProjectMcpHttpAuthorization.Type;

const ProjectMcpHttpAuthorizationDraft = Schema.Union([
  NoHttpAuthorization,
  Schema.Struct({ type: Schema.Literal("oauth"), registration: ProjectMcpOAuthRegistrationDraft }),
]);

const ProjectMcpHttpAuthorizationDefault = Effect.succeed({ type: "none" } as const);
const ProjectMcpHttpAuthorizationWithDefault = ProjectMcpHttpAuthorization.pipe(
  Schema.withDecodingDefault(ProjectMcpHttpAuthorizationDefault),
);
const ProjectMcpHttpAuthorizationDraftWithDefault = ProjectMcpHttpAuthorizationDraft.pipe(
  Schema.withDecodingDefault(ProjectMcpHttpAuthorizationDefault),
);

const hasDistinctHeaderNames = (values: ReadonlyArray<{ readonly name: string }>): boolean =>
  new Set(values.map(({ name }) => name.toLowerCase())).size === values.length;

const hasDistinctEnvironmentVariableNames = (
  values: ReadonlyArray<{ readonly name: string }>,
): boolean => new Set(values.map(({ name }) => name)).size === values.length;

const hasNoOAuthAuthorizationHeader = (input: {
  readonly authorization: { readonly type: "none" | "detect" | "oauth" };
  readonly headers: ReadonlyArray<{ readonly name: string }>;
}): boolean =>
  input.authorization.type !== "oauth" ||
  !input.headers.some(({ name }) => name.toLowerCase() === "authorization");

const sendsNoSecretInClear = (input: {
  readonly url: string;
  readonly authorization: { readonly type: "none" | "detect" | "oauth" };
  readonly headers: ReadonlyArray<unknown>;
}): boolean =>
  (input.headers.length === 0 && input.authorization.type !== "oauth") ||
  mcpAddressTakesSecrets(input.url);

const isSafeHttpTransport = (transport: {
  readonly url: string;
  readonly authorization: { readonly type: "none" | "detect" | "oauth" };
  readonly headers: ReadonlyArray<{ readonly name: string }>;
}): boolean =>
  hasDistinctHeaderNames(transport.headers) &&
  hasNoOAuthAuthorizationHeader(transport) &&
  sendsNoSecretInClear(transport);
const SAFE_HTTP_TRANSPORT =
  "Expected distinct headers, no Authorization header with OAuth, and HTTPS for headers or a sign-in";

const ProjectMcpHttpTransport = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("streamable-http"),
    url: ProjectMcpUrl,
    headers: Schema.Array(ProjectMcpHeader).check(Schema.isMaxLength(PROJECT_MCP_HEADER_LIMIT)),
    authorization: ProjectMcpHttpAuthorizationWithDefault,
  }).check(Schema.makeFilter(isSafeHttpTransport, { message: SAFE_HTTP_TRANSPORT })),
  Schema.Struct({
    type: Schema.Literal("legacy-sse"),
    url: ProjectMcpUrl,
    headers: Schema.Array(ProjectMcpHeader).check(Schema.isMaxLength(PROJECT_MCP_HEADER_LIMIT)),
    authorization: ProjectMcpHttpAuthorizationWithDefault,
  }).check(Schema.makeFilter(isSafeHttpTransport, { message: SAFE_HTTP_TRANSPORT })),
]);

const ProjectMcpHttpTransportDraft = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("streamable-http"),
    url: ProjectMcpUrl,
    headers: Schema.Array(ProjectMcpHeaderDraft).check(
      Schema.isMaxLength(PROJECT_MCP_HEADER_LIMIT),
    ),
    authorization: ProjectMcpHttpAuthorizationDraftWithDefault,
  }).check(Schema.makeFilter(isSafeHttpTransport, { message: SAFE_HTTP_TRANSPORT })),
  Schema.Struct({
    type: Schema.Literal("legacy-sse"),
    url: ProjectMcpUrl,
    headers: Schema.Array(ProjectMcpHeaderDraft).check(
      Schema.isMaxLength(PROJECT_MCP_HEADER_LIMIT),
    ),
    authorization: ProjectMcpHttpAuthorizationDraftWithDefault,
  }).check(Schema.makeFilter(isSafeHttpTransport, { message: SAFE_HTTP_TRANSPORT })),
]);

/**
 * Whether the command starts with every session. Unset, it starts on its first call and stops
 * when idle. How it starts is not part of the server's identity, so changing it keeps its secrets.
 */
const ProjectMcpStartWithSession = Schema.optional(Schema.Boolean);

const ProjectMcpStdioTransport = Schema.Struct({
  type: Schema.Literal("stdio"),
  command: ProjectMcpStdioCommand,
  args: Schema.Array(ProjectMcpStdioArgument).check(
    Schema.isMaxLength(PROJECT_MCP_STDIO_ARGUMENT_LIMIT),
  ),
  cwd: Schema.optional(TrimmedNonEmptyString),
  startWithSession: ProjectMcpStartWithSession,
  env: Schema.Array(ProjectMcpStdioEnvironmentVariable).check(
    Schema.isMaxLength(PROJECT_MCP_ENVIRONMENT_VARIABLE_LIMIT),
  ),
  authorization: Schema.optional(Schema.Never),
}).check(
  Schema.makeFilter((transport) => hasDistinctEnvironmentVariableNames(transport.env), {
    message: "Expected distinct environment variable names",
  }),
);

const ProjectMcpStdioTransportDraft = Schema.Struct({
  type: Schema.Literal("stdio"),
  command: ProjectMcpStdioCommand,
  args: Schema.Array(ProjectMcpStdioArgument).check(
    Schema.isMaxLength(PROJECT_MCP_STDIO_ARGUMENT_LIMIT),
  ),
  cwd: Schema.optional(TrimmedNonEmptyString),
  startWithSession: ProjectMcpStartWithSession,
  env: Schema.Array(ProjectMcpStdioEnvironmentVariableDraft).check(
    Schema.isMaxLength(PROJECT_MCP_ENVIRONMENT_VARIABLE_LIMIT),
  ),
  authorization: Schema.optional(Schema.Never),
}).check(
  Schema.makeFilter((transport) => hasDistinctEnvironmentVariableNames(transport.env), {
    message: "Expected distinct environment variable names",
  }),
);

export const ProjectMcpTransport = Schema.Union([
  ProjectMcpHttpTransport,
  ProjectMcpStdioTransport,
]);
export type ProjectMcpTransport = typeof ProjectMcpTransport.Type;

export const ProjectMcpTransportDraft = Schema.Union([
  ProjectMcpHttpTransportDraft,
  ProjectMcpStdioTransportDraft,
]);
export type ProjectMcpTransportDraft = typeof ProjectMcpTransportDraft.Type;

/** Whether X Code still has to ask the server if it takes a sign-in. */
export const isUndecidedMcpTransport = (
  transport: ProjectMcpTransport | ProjectMcpTransportDraft,
): boolean =>
  transport.type !== "stdio" &&
  transport.authorization.type === "none" &&
  transport.authorization.undecided === true;

export const ProjectMcpOAuthStatus = Schema.Literals([
  "not-required",
  "not-connected",
  "authorization-pending",
  "connected",
  "error",
]);
export type ProjectMcpOAuthStatus = typeof ProjectMcpOAuthStatus.Type;

export const ProjectMcpApplicationMode = Schema.Literals([
  "active-session",
  "next-session",
  "unsupported",
  "unavailable",
]);
export type ProjectMcpApplicationMode = typeof ProjectMcpApplicationMode.Type;

export const ProjectMcpApplication = Schema.Struct({
  serverId: McpServerId,
  harnessInstanceId: HarnessInstanceId,
  mode: ProjectMcpApplicationMode,
  reason: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MCP_APPLICATION_REASON_MAX_LENGTH)),
  ),
});
export type ProjectMcpApplication = typeof ProjectMcpApplication.Type;

const ProjectMcpServerFields = Schema.Struct({
  id: McpServerId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MCP_NAME_MAX_LENGTH)),
  /** URL-only records are the persisted compatibility shape from the first catalog release. */
  url: Schema.optional(ProjectMcpUrl),
  /** New records declare the transport explicitly. */
  transport: Schema.optional(ProjectMcpTransport),
  oauthStatus: Schema.optional(ProjectMcpOAuthStatus),
  enabled: Schema.Boolean,
  harnessInstanceIds: Schema.Array(HarnessInstanceId),
});
const hasProjectMcpTransport = (server: {
  readonly url?: ProjectMcpUrl | undefined;
  readonly transport?: ProjectMcpTransport | ProjectMcpTransportDraft | undefined;
}): boolean => {
  if (server.transport === undefined) return server.url !== undefined;
  return server.url === undefined;
};
export const ProjectMcpServer = ProjectMcpServerFields.check(
  Schema.makeFilter(hasProjectMcpTransport, {
    message: "Expected either a legacy URL or an explicit MCP transport",
  }),
);
export type ProjectMcpServer = typeof ProjectMcpServer.Type;

const ProjectMcpServerDraftFields = Schema.Struct({
  name: ProjectMcpServerFields.fields.name,
  url: Schema.optional(ProjectMcpUrl),
  transport: Schema.optional(ProjectMcpTransportDraft),
  enabled: Schema.Boolean,
  harnessInstanceIds: Schema.Array(HarnessInstanceId),
});

const hasCredentialValues = (transport: ProjectMcpTransportDraft | undefined): boolean => {
  if (transport === undefined) return true;

  const credentials =
    transport.type === "stdio"
      ? transport.env.map(({ credential }) => credential)
      : [
          ...transport.headers.map(({ credential }) => credential),
          ...(transport.authorization.type === "oauth" &&
          transport.authorization.registration.type === "pre-registered" &&
          transport.authorization.registration.clientSecret !== undefined
            ? [transport.authorization.registration.clientSecret]
            : []),
        ];

  return credentials.every(
    (credential) => credential.value !== undefined || credential.source !== undefined,
  );
};

export interface ResolvedProjectMcpServer {
  readonly id: McpServerId;
  readonly name: string;
  readonly transport: ProjectMcpTransport;
  /** The catalog definition that supplied this transport, when one exists. */
  readonly transportDefinitionId?: string;
}

const ManagedProjectMcpUrl = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(PROJECT_MCP_URL_MAX_LENGTH),
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.username === "" &&
        url.password === "" &&
        url.search === ""
      );
    } catch {
      return false;
    }
  }),
);

export const ProjectMcpManagedServer = Schema.Struct({
  id: McpServerId,
  name: TrimmedNonEmptyString,
  url: ManagedProjectMcpUrl,
  harnessInstanceIds: Schema.Array(HarnessInstanceId),
});
export type ProjectMcpManagedServer = typeof ProjectMcpManagedServer.Type;

export const ProjectMcpCatalog = Schema.Struct({
  external: Schema.Array(ProjectMcpServer),
  managed: Schema.Array(ProjectMcpManagedServer),
  applications: Schema.Array(ProjectMcpApplication),
});
export type ProjectMcpCatalog = typeof ProjectMcpCatalog.Type;

export class ProjectMcpNameConflictError extends Schema.TaggedError<ProjectMcpNameConflictError>()(
  "ProjectMcpNameConflictError",
  {
    serverName: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MCP_NAME_MAX_LENGTH)),
    message: TrimmedNonEmptyString,
  },
) {}

export class ProjectMcpEnvironmentVariableNameConflictError extends Schema.TaggedError<ProjectMcpEnvironmentVariableNameConflictError>()(
  "ProjectMcpEnvironmentVariableNameConflictError",
  {
    variableName: ProjectMcpEnvironmentVariableName,
    message: TrimmedNonEmptyString,
  },
) {}

export class ProjectMcpHarnessNotFoundError extends Schema.TaggedError<ProjectMcpHarnessNotFoundError>()(
  "ProjectMcpHarnessNotFoundError",
  { harnessInstanceId: HarnessInstanceId },
) {
  override get message(): string {
    return `Provider instance '${this.harnessInstanceId}' is not configured in this environment.`;
  }
}

export class ProjectMcpServerLimitExceededError extends Schema.TaggedError<ProjectMcpServerLimitExceededError>()(
  "ProjectMcpServerLimitExceededError",
  { limit: Schema.Int },
) {
  override get message(): string {
    return `This project cannot contain more than ${this.limit} MCP servers.`;
  }
}

export class ProjectMcpServerNotFoundError extends Schema.TaggedError<ProjectMcpServerNotFoundError>()(
  "ProjectMcpServerNotFoundError",
  { id: McpServerId },
) {
  override get message(): string {
    return `This project does not contain MCP server '${this.id}'.`;
  }
}

export class ProjectMcpOAuthActionError extends Schema.TaggedError<ProjectMcpOAuthActionError>()(
  "ProjectMcpOAuthActionError",
  {
    id: McpServerId,
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  },
) {
  override get message(): string {
    return `OAuth could not be completed for project MCP server '${this.id}': ${this.reason}`;
  }
}

export class ProjectMcpCatalogCommittedCleanupPendingError extends Schema.TaggedError<ProjectMcpCatalogCommittedCleanupPendingError>()(
  "ProjectMcpCatalogCommittedCleanupPendingError",
  {
    id: McpServerId,
    operation: Schema.Literals(["create", "update", "remove"]),
    sequence: Schema.Int.check(Schema.isGreaterThan(0)),
  },
) {}

export const ProjectMcpCreateError = Schema.Union([
  ProjectMcpNameConflictError,
  ProjectMcpEnvironmentVariableNameConflictError,
  ProjectMcpHarnessNotFoundError,
  ProjectMcpServerLimitExceededError,
  ProjectMcpCatalogCommittedCleanupPendingError,
]);
export type ProjectMcpCreateError = typeof ProjectMcpCreateError.Type;

export const ProjectMcpUpdateError = Schema.Union([
  ProjectMcpNameConflictError,
  ProjectMcpEnvironmentVariableNameConflictError,
  ProjectMcpHarnessNotFoundError,
  ProjectMcpServerNotFoundError,
  ProjectMcpOAuthActionError,
  ProjectMcpCatalogCommittedCleanupPendingError,
]);
export type ProjectMcpUpdateError = typeof ProjectMcpUpdateError.Type;

export const ProjectMcpRemoveError = Schema.Union([
  ProjectMcpServerNotFoundError,
  ProjectMcpCatalogCommittedCleanupPendingError,
]);
export type ProjectMcpRemoveError = typeof ProjectMcpRemoveError.Type;

export const ProjectMcpMutationError = Schema.Union([
  ProjectMcpNameConflictError,
  ProjectMcpEnvironmentVariableNameConflictError,
  ProjectMcpHarnessNotFoundError,
  ProjectMcpServerLimitExceededError,
  ProjectMcpServerNotFoundError,
  ProjectMcpOAuthActionError,
  ProjectMcpCatalogCommittedCleanupPendingError,
]);
export type ProjectMcpMutationError = typeof ProjectMcpMutationError.Type;

export const ProjectMcpCreateInput = Schema.Struct({
  projectId: ProjectId,
  ...ProjectMcpServerDraftFields.fields,
}).check(
  Schema.makeFilter(
    (input) => hasProjectMcpTransport(input) && hasCredentialValues(input.transport),
    {
      message: "Expected an MCP transport and values for new credentials",
    },
  ),
);
export type ProjectMcpCreateInput = typeof ProjectMcpCreateInput.Type;

const ProjectMcpFullUpdateInput = Schema.Struct({
  patch: Schema.optional(Schema.Never),
  projectId: ProjectId,
  id: McpServerId,
  ...ProjectMcpServerDraftFields.fields,
}).check(
  Schema.makeFilter((input) => hasProjectMcpTransport(input), {
    message: "Expected either a legacy URL or an explicit MCP transport",
  }),
);
export const ProjectMcpUpdateInput = Schema.Union([
  ProjectMcpFullUpdateInput,
  Schema.Struct({
    projectId: ProjectId,
    id: McpServerId,
    enabled: Schema.Boolean,
    patch: Schema.Literal("enabled"),
    name: Schema.optional(Schema.Never),
    url: Schema.optional(Schema.Never),
    transport: Schema.optional(Schema.Never),
    harnessInstanceIds: Schema.optional(Schema.Never),
  }),
]);
export type ProjectMcpUpdateInput = typeof ProjectMcpUpdateInput.Type;

export const ProjectMcpListInput = Schema.Struct({ projectId: ProjectId });
export type ProjectMcpListInput = typeof ProjectMcpListInput.Type;

export const ProjectMcpRemoveInput = Schema.Struct({
  projectId: ProjectId,
  id: McpServerId,
});
export type ProjectMcpRemoveInput = typeof ProjectMcpRemoveInput.Type;

const ProjectMcpOAuthActionInputFields = {
  projectId: ProjectId,
  id: McpServerId,
} as const;

export const ProjectMcpOAuthBeginInput = Schema.Struct({
  ...ProjectMcpOAuthActionInputFields,
  // This intentionally rejects a client-controlled redirect destination.
  redirectUrl: Schema.optional(Schema.Never),
});
export type ProjectMcpOAuthBeginInput = typeof ProjectMcpOAuthBeginInput.Type;

export const ProjectMcpOAuthBeginResult = Schema.Struct({
  authorizationUrl: ProjectMcpOAuthAuthorizationUrl,
  expiresAt: IsoDateTime,
});
export type ProjectMcpOAuthBeginResult = typeof ProjectMcpOAuthBeginResult.Type;

export const ProjectMcpOAuthDisconnectInput = Schema.Struct(ProjectMcpOAuthActionInputFields);
export type ProjectMcpOAuthDisconnectInput = typeof ProjectMcpOAuthDisconnectInput.Type;

/** Saved secret bytes enter through SecretRequests, never through catalog writes. */
export const McpCatalogCredentialInput = Schema.Struct({
  id: Schema.optional(ProjectMcpCredentialId),
  name: ProjectMcpCredentialName,
  secretRef: Schema.optional(SecretRef),
  source: CredentialSource,
  value: Schema.optional(Schema.Never),
}).check(
  Schema.makeFilter(
    ({ id, secretRef, source }) =>
      [id, secretRef, source].filter((given) => given !== undefined).length === 1,
    { message: "Expected a retained credential id, a one-use secret reference or a source" },
  ),
);
export type McpCatalogCredentialInput = typeof McpCatalogCredentialInput.Type;
const catalogHttpTransportInput = <C extends Schema.Top>(
  type: "streamable-http" | "legacy-sse",
  credential: C,
) =>
  Schema.Struct({
    type: Schema.Literal(type),
    url: ProjectMcpUrl,
    headers: Schema.Array(Schema.Struct({ name: ProjectMcpHeaderName, credential })).check(
      Schema.isMaxLength(PROJECT_MCP_HEADER_LIMIT),
    ),
    authorization: Schema.Union([
      Schema.Struct({ type: Schema.Literal("none") }),
      /** The environment asks the address whether it takes a sign-in, and saves the answer. */
      Schema.Struct({ type: Schema.Literal("detect") }),
      Schema.Struct({
        type: Schema.Literal("oauth"),
        registration: Schema.Union([
          Schema.Struct({ type: Schema.Literal("automatic") }),
          Schema.Struct({
            type: Schema.Literal("pre-registered"),
            clientId: TrimmedNonEmptyString,
            clientSecret: Schema.optional(credential),
            ...ProjectMcpOAuthPins,
          }),
        ]),
      }),
    ]),
  });
const catalogTransportInput = <C extends Schema.Top>(credential: C) =>
  Schema.Union([
    catalogHttpTransportInput("streamable-http", credential),
    catalogHttpTransportInput("legacy-sse", credential),
    Schema.Struct({
      type: Schema.Literal("stdio"),
      command: ProjectMcpStdioCommand,
      args: Schema.Array(ProjectMcpStdioArgument).check(
        Schema.isMaxLength(PROJECT_MCP_STDIO_ARGUMENT_LIMIT),
      ),
      cwd: Schema.optional(TrimmedNonEmptyString),
      startWithSession: ProjectMcpStartWithSession,
      env: Schema.Array(
        Schema.Struct({ name: ProjectMcpEnvironmentVariableName, credential }),
      ).check(Schema.isMaxLength(PROJECT_MCP_ENVIRONMENT_VARIABLE_LIMIT)),
      authorization: Schema.optional(Schema.Never),
    }),
  ]);
const catalogTransportNames = Schema.makeFilter(
  (
    transport:
      | { readonly type: "stdio"; readonly env: ReadonlyArray<{ readonly name: string }> }
      | {
          readonly type: "streamable-http" | "legacy-sse";
          readonly url: string;
          readonly authorization: { readonly type: "none" | "detect" | "oauth" };
          readonly headers: ReadonlyArray<{ readonly name: string }>;
        },
  ) =>
    transport.type === "stdio"
      ? hasDistinctEnvironmentVariableNames(transport.env)
      : isSafeHttpTransport(transport),
  { message: `Expected distinct environment variables. ${SAFE_HTTP_TRANSPORT}` },
);
export const McpCatalogTransportInput =
  catalogTransportInput(McpCatalogCredentialInput).check(catalogTransportNames);
export type McpCatalogTransportInput = typeof McpCatalogTransportInput.Type;

/** A typed value is used for one test connection and never stored. */
export const McpCatalogTestCredentialInput = Schema.Struct({
  id: Schema.optional(ProjectMcpCredentialId),
  name: ProjectMcpCredentialName,
  secret: Schema.optional(Schema.RedactedFromValue(ProjectMcpCredentialValue)),
  source: CredentialSource,
}).check(
  Schema.makeFilter(
    ({ id, secret, source }) => id !== undefined || secret !== undefined || source !== undefined,
    { message: "Expected a retained credential id, a secret value or a source" },
  ),
);
export type McpCatalogTestCredentialInput = typeof McpCatalogTestCredentialInput.Type;
export const McpCatalogTestTransportInput = catalogTransportInput(
  McpCatalogTestCredentialInput,
).check(catalogTransportNames);
export type McpCatalogTestTransportInput = typeof McpCatalogTestTransportInput.Type;
