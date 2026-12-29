import {
  McpCatalogName,
  ProjectMcpCredentialName,
  ProjectMcpCredentialSource,
  ProjectMcpEnvironmentVariableName,
  ProjectMcpHeaderName,
  ProjectMcpOAuthAddress,
  isManagedMcpServer,
  isMcpServerListManaged,
  type ManagedPolicySummary,
  mcpAddressTakesSecrets,
  ProjectMcpUrl,
  SecretRef,
  type SecretProviderId,
  TrimmedNonEmptyString,
  type AgentMcpServer,
  type EnvironmentId,
  type McpCatalogDefinition,
  type McpCatalogOverride,
  type McpCatalogReadResult,
  type McpCatalogSnapshot,
  type McpCatalogTestCredentialInput,
  type McpCatalogTestTransportInput,
  type McpCatalogTransportInput,
  type ProjectMcpCredentialId,
  type ProjectMcpCredentialRef,
  type McpCatalogWriteInput,
  type McpServerVariable,
  type ProjectId,
  type ProjectMcpTransport,
  type HarnessInstanceId,
  type ThreadId,
} from "@xcode/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";

/**
 * A credential is kept as stored, read from a source, typed as a new value, or (only after the
 * server prepared that value) a one-use reference. A typed value lives in this
 * form until save and is never sent with the catalog write itself.
 */
export type McpCredentialField =
  | {
      readonly kind: "stored";
      readonly name: string;
      readonly id: ProjectMcpCredentialId;
      /** Where the server reads it, when that is saved instead of a value. */
      readonly source?: ProjectMcpCredentialSource;
    }
  | {
      readonly kind: "source";
      readonly name: string;
      readonly source: ProjectMcpCredentialSource;
    }
  | { readonly kind: "new-secret"; readonly name: string; readonly value: string }
  | { readonly kind: "secret-ref"; readonly name: string; readonly secretRef: string };

/** The secret as `source` supplies it: null types it in, "environment" reads a variable. */
export function withMcpCredentialSource(
  { name }: McpCredentialField,
  source: SecretProviderId | "environment" | null,
): McpCredentialField {
  return source === null
    ? { kind: "new-secret", name, value: "" }
    : {
        kind: "source",
        name,
        source:
          source === "environment" ? { environment: "" } : { provider: source, reference: "" },
      };
}

/** Where a credential is read from, and the text that names it there or was typed. */
export function mcpCredentialText(field: McpCredentialField): {
  readonly source: SecretProviderId | "environment" | null;
  readonly text: string;
} {
  const source = field.kind === "stored" || field.kind === "source" ? field.source : undefined;
  if (source === undefined)
    return { source: null, text: field.kind === "new-secret" ? field.value : "" };
  return "provider" in source
    ? { source: source.provider, text: source.reference }
    : { source: "environment", text: source.environment };
}

/** The credential with new text in the field it has. */
export function withMcpCredentialText(field: McpCredentialField, text: string): McpCredentialField {
  const { source } = mcpCredentialText(field);
  const { name } = field;
  if (source === null) return { kind: "new-secret", name, value: text };
  return {
    kind: "source",
    name,
    source:
      source === "environment" ? { environment: text } : { provider: source, reference: text },
  };
}

export interface McpNamedCredential {
  /** Stable row identity while editing; never sent to the server. */
  readonly rowId: string;
  readonly name: string;
  readonly credential: McpCredentialField;
}

export type McpAuthorizationForm =
  | { readonly type: "none" }
  /** The environment finds out when it saves; a saved server has one of the others. */
  | { readonly type: "detect" }
  | { readonly type: "oauth-automatic" }
  | {
      readonly type: "oauth-pre-registered";
      readonly clientId: string;
      readonly clientSecret: McpCredentialField | null;
      /** Blank unless the client signs in away from the server's own address. */
      readonly issuer: string;
      readonly tokenEndpoint: string;
    };

export const newRegisteredClient: McpAuthorizationForm = {
  type: "oauth-pre-registered",
  clientId: "",
  clientSecret: null,
  issuer: "",
  tokenEndpoint: "",
};

export interface McpServerForm {
  readonly name: string;
  readonly enabled: boolean;
  readonly harnessInstanceIds: ReadonlyArray<HarnessInstanceId>;
  /** Every provider, including ones added later. */
  readonly allHarnesses: boolean;
  readonly transport: "streamable-http" | "legacy-sse" | "stdio";
  readonly url: string;
  readonly headers: ReadonlyArray<McpNamedCredential>;
  readonly authorization: McpAuthorizationForm;
  readonly command: string;
  /** One argument per line, so arguments may contain spaces. */
  readonly args: string;
  /** The arguments as saved, kept exactly while the lines above say the same. */
  readonly savedArgs?: ReadonlyArray<string>;
  readonly cwd: string;
  /** Command servers only: start with every session instead of on the first call. */
  readonly startWithSession: boolean;
  readonly env: ReadonlyArray<McpNamedCredential>;
}

export const EMPTY_MCP_SERVER_FORM: McpServerForm = {
  name: "",
  enabled: true,
  harnessInstanceIds: [],
  allHarnesses: false,
  transport: "streamable-http",
  url: "",
  headers: [],
  authorization: { type: "none" },
  command: "",
  args: "",
  cwd: "",
  startWithSession: false,
  env: [],
};

const stored = (ref: ProjectMcpCredentialRef): McpCredentialField => ({
  kind: "stored",
  name: ref.name,
  id: ref.id,
  ...(ref.source === undefined ? {} : { source: ref.source }),
});

export function mcpFormFromDefinition(
  definition: Pick<
    McpCatalogDefinition,
    "name" | "enabled" | "harnessInstanceIds" | "allHarnesses"
  > & {
    readonly transport: ProjectMcpTransport;
  },
): McpServerForm {
  const { transport } = definition;
  const base = {
    ...EMPTY_MCP_SERVER_FORM,
    name: definition.name,
    enabled: definition.enabled,
    harnessInstanceIds: definition.harnessInstanceIds,
    allHarnesses: definition.allHarnesses === true,
  };
  if (transport.type === "stdio") {
    return {
      ...base,
      transport: "stdio",
      command: transport.command,
      args: transport.args.join("\n"),
      savedArgs: transport.args,
      cwd: transport.cwd ?? "",
      startWithSession: transport.startWithSession === true,
      env: transport.env.map((entry, index) => ({
        rowId: `env:${index}`,
        name: entry.name,
        credential: stored(entry.credential),
      })),
    };
  }
  const authorization: McpAuthorizationForm =
    transport.authorization.type === "none"
      ? { type: "none" }
      : transport.authorization.registration.type === "automatic"
        ? { type: "oauth-automatic" }
        : {
            type: "oauth-pre-registered",
            clientId: transport.authorization.registration.clientId,
            clientSecret: transport.authorization.registration.clientSecret
              ? stored(transport.authorization.registration.clientSecret)
              : null,
            issuer: transport.authorization.registration.issuer ?? "",
            tokenEndpoint: transport.authorization.registration.tokenEndpoint ?? "",
          };
  return {
    ...base,
    transport: transport.type,
    url: transport.url,
    headers: transport.headers.map((entry, index) => ({
      rowId: `header:${index}`,
      name: entry.name,
      credential: stored(entry.credential),
    })),
    authorization,
  };
}

/** The part of a server found in an agent's config that says where it is. */
const agentServerAddress = (server: AgentMcpServer) =>
  server.legacySse?.url ?? (server.transport?.type === "http" ? server.transport.url : undefined);

/** Whether one of `transports` already is the server an agent names. */
export const isAgentServerInResources = (
  server: AgentMcpServer,
  transports: ReadonlyArray<ProjectMcpTransport>,
): boolean =>
  transports.some((transport) =>
    transport.type === "stdio"
      ? server.transport?.type === "stdio" &&
        server.transport.command === transport.command &&
        server.transport.args.length === transport.args.length &&
        server.transport.args.every((arg, index) => arg === transport.args[index])
      : agentServerAddress(server) === transport.url,
  );

/** Whether Resources can hold it: not headers for an http:// address on another machine, or a kind X can't run. */
export const canImportAgentServer = (server: AgentMcpServer): boolean => {
  if (server.transport?.type === "stdio") return true;
  const url = agentServerAddress(server);
  const headers =
    server.legacySse?.headers ??
    (server.transport?.type === "http" ? server.transport.headers : []);
  return (
    url !== undefined &&
    decodeUrl(url)._tag === "Some" &&
    (headers.length === 0 || mcpAddressTakesSecrets(url))
  );
};

/** What importing leaves behind; Resources keeps the working folder. */
export const agentServerLeftOut = ({ dropped, cwd }: AgentMcpServer): ReadonlyArray<string> =>
  cwd === undefined ? dropped : dropped.filter((setting) => setting !== "cwd");

/**
 * A server from an agent's own config as a new one for every harness. Values written there never
 * reach clients, so each is a secret to enter again; one that only names a variable comes along.
 */
export function mcpFormFromAgentServer(server: AgentMcpServer): McpServerForm {
  const { transport, legacySse } = server;
  const credentials = (variables: ReadonlyArray<McpServerVariable>) =>
    variables
      // An empty value is no secret, and says nothing that leaving it out doesn't.
      .filter(({ value, sensitive }) => sensitive || value !== "")
      .map(({ name, value, sensitive }, index): McpNamedCredential => ({
        rowId: `imported:${index}`,
        name,
        credential: sensitive
          ? { kind: "new-secret", name, value: "" }
          : { kind: "source", name, source: { environment: value } },
      }));
  const base = { ...EMPTY_MCP_SERVER_FORM, name: server.name, allHarnesses: true };
  if (transport?.type === "stdio")
    return {
      ...base,
      transport: "stdio",
      command: transport.command,
      args: transport.args.join("\n"),
      savedArgs: transport.args,
      cwd: server.cwd ?? "",
      env: credentials(transport.env),
    };
  return {
    ...base,
    transport: legacySse === undefined ? "streamable-http" : "legacy-sse",
    url: agentServerAddress(server) ?? "",
    headers: credentials(legacySse?.headers ?? transport?.headers ?? []),
    authorization: { type: "detect" },
  };
}

type FormResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: string };

const decodeName = Schema.decodeUnknownOption(McpCatalogName);
const decodeCredentialName = Schema.decodeUnknownOption(ProjectMcpCredentialName);
const decodeHeaderName = Schema.decodeUnknownOption(ProjectMcpHeaderName);
const decodeEnvName = Schema.decodeUnknownOption(ProjectMcpEnvironmentVariableName);
const decodeSecretRef = Schema.decodeUnknownOption(SecretRef);
const decodeNonEmpty = Schema.decodeUnknownOption(TrimmedNonEmptyString);
const decodeUrl = Schema.decodeUnknownOption(ProjectMcpUrl);
const decodeCredentialSource = Schema.decodeUnknownOption(ProjectMcpCredentialSource);
const decodeOAuthAddress = Schema.decodeUnknownOption(ProjectMcpOAuthAddress);

function sourceInput(
  name: ProjectMcpCredentialName,
  draft: ProjectMcpCredentialSource,
  label: string,
  resolve: M,
): FormResult<{ readonly name: typeof name; readonly source: ProjectMcpCredentialSource }> {
  const source = decodeCredentialSource(
    "environment" in draft
      ? { environment: draft.environment.trim() }
      : { provider: draft.provider, reference: draft.reference.trim() },
  );
  return source._tag === "Some"
    ? { ok: true, value: { name, source: source.value } }
    : {
        ok: false,
        error:
          "environment" in draft
            ? resolve(msg`${{ label }} needs a variable, such as ${{ example: "${TOKEN}" }}.`)
            : resolve(msg`Enter the secret reference for ${{ label }}.`),
      };
}

function credentialInput(
  field: McpCredentialField,
  label: string,
  resolve: M,
): FormResult<Extract<McpCatalogTransportInput, { type: "stdio" }>["env"][number]["credential"]> {
  const name = decodeCredentialName(field.name.trim());
  if (name._tag === "None")
    return { ok: false, error: resolve(msg`${{ label }} needs a credential name.`) };
  if (field.kind === "stored") return { ok: true, value: { id: field.id, name: name.value } };
  if (field.kind === "source") return sourceInput(name.value, field.source, label, resolve);
  if (field.kind === "new-secret")
    return { ok: false, error: resolve(msg`${{ label }} has an unsaved secret.`) };
  const secretRef = decodeSecretRef(field.secretRef.trim());
  if (secretRef._tag === "None")
    return {
      ok: false,
      error: resolve(msg`${{ label }} needs a secret reference from a saved secret request.`),
    };
  return { ok: true, value: { name: name.value, secretRef: secretRef.value } };
}

/**
 * Builds the catalog write shape. Secret bytes never pass through here:
 * a credential is a stored ID, a source, or a one-use reference the server consumes.
 */
export function mcpTransportInputFromForm(
  form: McpServerForm,
  resolve: M = mSource,
): FormResult<McpCatalogTransportInput> {
  return transportFromForm(form, credentialInput, resolve);
}

/** A connection test sends typed values directly; it never consumes one-use references. */
export function mcpTestTransportInputFromForm(
  form: McpServerForm,
  resolve: M = mSource,
): FormResult<McpCatalogTestTransportInput> {
  const credential = (
    field: McpCredentialField,
    label: string,
  ): FormResult<McpCatalogTestCredentialInput> => {
    const name = decodeCredentialName(field.name.trim());
    if (name._tag === "None")
      return { ok: false, error: resolve(msg`${{ label }} needs a credential name.`) };
    if (field.kind === "stored") return { ok: true, value: { id: field.id, name: name.value } };
    if (field.kind === "source") return sourceInput(name.value, field.source, label, resolve);
    if (field.kind === "new-secret" && field.value.length > 0)
      return { ok: true, value: { name: name.value, secret: Redacted.make(field.value) } };
    return { ok: false, error: resolve(msg`Enter the secret for ${{ label }}.`) };
  };
  return transportFromForm(form, credential, resolve);
}

type FormTransport<C> =
  | {
      readonly type: "stdio";
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd?: string;
      readonly startWithSession?: boolean;
      readonly env: ReadonlyArray<{
        readonly name: ProjectMcpEnvironmentVariableName;
        readonly credential: C;
      }>;
    }
  | {
      readonly type: "streamable-http" | "legacy-sse";
      readonly url: string;
      readonly headers: ReadonlyArray<{
        readonly name: ProjectMcpHeaderName;
        readonly credential: C;
      }>;
      readonly authorization:
        | { readonly type: "none" | "detect" }
        | {
            readonly type: "oauth";
            readonly registration:
              | { readonly type: "automatic" }
              | {
                  readonly type: "pre-registered";
                  readonly clientId: string;
                  readonly clientSecret?: C;
                  readonly issuer?: string;
                  readonly tokenEndpoint?: string;
                };
          };
    };

function transportFromForm<C>(
  form: McpServerForm,
  credentialInput: (field: McpCredentialField, label: string, resolve: M) => FormResult<C>,
  resolve: M,
): FormResult<FormTransport<C>> {
  if (form.transport === "stdio") {
    const command = decodeNonEmpty(form.command.trim());
    if (command._tag === "None")
      return { ok: false, error: resolve(msg("Enter the command that starts the server.")) };
    const env = [];
    for (const entry of form.env) {
      const name = decodeEnvName(entry.name.trim());
      if (name._tag === "None")
        return {
          ok: false,
          error: resolve(msg`"${{ name: entry.name }}" isn't a valid environment variable name.`),
        };
      const credential = credentialInput(entry.credential, name.value, resolve);
      if (!credential.ok) return credential;
      env.push({ name: name.value, credential: credential.value });
    }
    const cwd = decodeNonEmpty(form.cwd.trim());
    return {
      ok: true,
      value: {
        type: "stdio",
        command: command.value,
        // One can hold a line break or nothing at all, which lines can't show.
        args:
          form.savedArgs?.join("\n") === form.args
            ? form.savedArgs
            : form.args.split("\n").filter((arg) => arg.length > 0),
        ...(cwd._tag === "Some" ? { cwd: cwd.value } : {}),
        ...(form.startWithSession ? { startWithSession: true } : {}),
        env,
      },
    };
  }
  const url = decodeUrl(form.url.trim());
  if (url._tag === "None")
    return {
      ok: false,
      error: resolve(msg("Enter an https:// or http:// URL without a user name or password.")),
    };
  const headers = [];
  for (const entry of form.headers) {
    const name = decodeHeaderName(entry.name.trim());
    if (name._tag === "None")
      return {
        ok: false,
        error: resolve(msg`"${{ name: entry.name }}" isn't a valid header name.`),
      };
    if (form.authorization.type.startsWith("oauth") && name.value.toLowerCase() === "authorization")
      return {
        ok: false,
        error: resolve(msg("OAuth sets the Authorization header. Remove the header or OAuth.")),
      };
    const credential = credentialInput(entry.credential, name.value, resolve);
    if (!credential.ok) return credential;
    headers.push({ name: name.value, credential: credential.value });
  }
  const authorization = (() => {
    switch (form.authorization.type) {
      case "none":
      case "detect":
        return { ok: true as const, value: { type: form.authorization.type } };
      case "oauth-automatic":
        return {
          ok: true as const,
          value: { type: "oauth" as const, registration: { type: "automatic" as const } },
        };
      case "oauth-pre-registered": {
        const clientId = decodeNonEmpty(form.authorization.clientId.trim());
        if (clientId._tag === "None")
          return { ok: false as const, error: resolve(msg("Enter the OAuth client ID.")) };
        const pins: { issuer?: string; tokenEndpoint?: string } = {};
        for (const [pin, problem] of [
          ["issuer", msg("Enter an https:// address for the issuer.")],
          ["tokenEndpoint", msg("Enter an https:// address for the token endpoint.")],
        ] as const) {
          const text = form.authorization[pin].trim();
          if (text === "") continue;
          const address = decodeOAuthAddress(text);
          if (address._tag === "None") return { ok: false as const, error: resolve(problem) };
          pins[pin] = address.value;
        }
        const secret = form.authorization.clientSecret;
        const clientSecret =
          secret === null
            ? undefined
            : credentialInput(secret, resolve(msg("Client secret")), resolve);
        if (clientSecret?.ok === false) return clientSecret;
        return {
          ok: true as const,
          value: {
            type: "oauth" as const,
            registration: {
              type: "pre-registered" as const,
              clientId: clientId.value,
              ...(clientSecret === undefined ? {} : { clientSecret: clientSecret.value }),
              ...pins,
            },
          },
        };
      }
    }
  })();
  if (!authorization.ok) return authorization;
  if (
    (headers.length > 0 || authorization.value.type === "oauth") &&
    !mcpAddressTakesSecrets(url.value)
  )
    return {
      ok: false,
      error: resolve(
        msg(
          "Use an https:// URL. X Code sends headers and sign-ins over http:// only to its own machine.",
        ),
      ),
    };
  return {
    ok: true,
    value: {
      type: form.transport,
      url: url.value,
      headers,
      authorization: authorization.value,
    },
  };
}

const NAME_PROBLEM = msg("Name the server (up to 120 characters).");

export function mcpDefinitionInputFromForm(form: McpServerForm, resolve: M = mSource) {
  const name = decodeName(form.name.trim());
  if (name._tag === "None") return { ok: false as const, error: resolve(NAME_PROBLEM) };
  const transport = mcpTransportInputFromForm(form, resolve);
  if (!transport.ok) return transport;
  return {
    ok: true as const,
    value: {
      name: name.value,
      enabled: form.enabled,
      harnessInstanceIds: [...form.harnessInstanceIds],
      allHarnesses: form.allHarnesses,
      transport: transport.value,
    },
  };
}

export interface McpCatalogRow {
  readonly definition: McpCatalogDefinition;
  /** The destination's override of an inherited definition, if any. */
  readonly override: McpCatalogOverride | null;
  readonly inherited: boolean;
  readonly enabled: boolean;
  readonly name: string;
  readonly harnessInstanceIds: ReadonlyArray<HarnessInstanceId>;
  readonly allHarnesses: boolean;
  /** The connection this destination uses: its override's, else the definition's. */
  readonly transport: ProjectMcpTransport;
  /** Identifies `transport`; OAuth grants belong to it. */
  readonly transportDefinitionId: McpCatalogDefinition["definitionId"];
}

/**
 * Rows for one destination: inherited definitions with this scope's override
 * applied, then the scope's own definitions. Nothing here resolves delivery.
 */
export function mcpCatalogRows(input: {
  readonly inherited: ReadonlyArray<McpCatalogDefinition>;
  readonly own: ReadonlyArray<McpCatalogDefinition>;
  readonly overrides: ReadonlyArray<McpCatalogOverride>;
}): ReadonlyArray<McpCatalogRow> {
  const row = (definition: McpCatalogDefinition, inherited: boolean): McpCatalogRow => {
    const override =
      input.overrides.find((candidate) => candidate.targetId === definition.logicalServerId) ??
      null;
    return {
      definition,
      override,
      inherited,
      enabled: override?.enabled ?? definition.enabled,
      name: override?.name ?? definition.name,
      harnessInstanceIds: override?.harnessInstanceIds ?? definition.harnessInstanceIds,
      allHarnesses:
        override?.harnessInstanceIds !== undefined || override?.allHarnesses !== undefined
          ? override.allHarnesses === true
          : definition.allHarnesses === true,
      transport: override?.transport ?? definition.transport,
      transportDefinitionId: override?.transportDefinitionId ?? definition.definitionId,
    };
  };
  // A session holds its own copy of each inherited server under the same id, and its overrides
  // target that copy, so the copy stands in for the inherited row.
  const own = new Map(input.own.map((definition) => [definition.logicalServerId, definition]));
  const inheritedIds = new Set(input.inherited.map((definition) => definition.logicalServerId));
  return [
    ...input.inherited.map((definition) =>
      row(own.get(definition.logicalServerId) ?? definition, true),
    ),
    ...input.own
      .filter((definition) => !inheritedIds.has(definition.logicalServerId))
      .map((definition) => row(definition, false)),
  ];
}

/** Why nothing can be added or changed here, or null: a policy sets the whole list. */
export const mcpCatalogLock = (policy: ManagedPolicySummary | undefined): string | Msg | null =>
  policy !== undefined && isMcpServerListManaged(policy)
    ? msg`${{ organization: policy.organization }} manages the MCP servers here.`
    : null;

/**
 * What a policy does to one row, or null: it sets this server, or it leaves the user's own out,
 * which comes back once the policy is gone.
 */
export function mcpCatalogRowLock(
  row: McpCatalogRow,
  policy: ManagedPolicySummary | undefined,
): { readonly used: boolean; readonly text: string | Msg } | null {
  if (row.definition.managed === true)
    return {
      used: true,
      text:
        policy === undefined
          ? msg("Managed by a policy.")
          : msg`Managed by ${{ organization: policy.organization }}.`,
    };
  return policy !== undefined && isManagedMcpServer(policy, row.name)
    ? {
        used: false,
        text: msg`Agents don't get this one: ${{ organization: policy.organization }} manages it.`,
      }
    : null;
}

/** Whether a destination differs from what it inherits. A session's own copies are no difference. */
export const changesInheritedMcpServers = (rows: ReadonlyArray<McpCatalogRow>): boolean =>
  rows.some((row) => !row.inherited || row.override !== null);

/** The definitions this destination effectively has, with overrides applied, for read-only views. */
export function effectiveMcpDefinitions(
  rows: ReadonlyArray<McpCatalogRow>,
): ReadonlyArray<McpCatalogDefinition> {
  return rows.map((row) => ({
    ...row.definition,
    name: row.name as McpCatalogDefinition["name"],
    enabled: row.enabled,
    harnessInstanceIds: row.harnessInstanceIds,
    allHarnesses: row.allHarnesses,
    transport: row.transport,
  }));
}

/** The persisted connection as write input, keeping stored credentials by ID. */
function mcpTransportInputFromPersisted(
  transport: ProjectMcpTransport,
): FormResult<McpCatalogTransportInput> {
  return mcpTransportInputFromForm(
    mcpFormFromDefinition({
      name: "",
      enabled: true,
      harnessInstanceIds: [],
      allHarnesses: false,
      transport,
    }),
  );
}

/**
 * Stored credentials belong to the definition that stored them. A connection
 * copied into an override starts with empty values that must be entered again,
 * except those only read from a source.
 */
export function withNewCredentialValues(form: McpServerForm): McpServerForm {
  const fresh = (field: McpCredentialField): McpCredentialField =>
    field.kind !== "stored"
      ? field
      : field.source === undefined
        ? { kind: "new-secret", name: field.name, value: "" }
        : { kind: "source", name: field.name, source: field.source };
  return {
    ...form,
    headers: form.headers.map((entry) => ({ ...entry, credential: fresh(entry.credential) })),
    env: form.env.map((entry) => ({ ...entry, credential: fresh(entry.credential) })),
    authorization:
      form.authorization.type === "oauth-pre-registered" && form.authorization.clientSecret !== null
        ? { ...form.authorization, clientSecret: fresh(form.authorization.clientSecret) }
        : form.authorization,
  };
}

/**
 * Exchanges each newly typed value for a one-use reference through the
 * protected Settings secret request, in order, before anything is written.
 * The form returned holds references only.
 */
export async function prepareMcpFormSecrets(
  form: McpServerForm,
  prepare: (value: string) => Promise<string | null>,
  resolve: M = mSource,
): Promise<FormResult<McpServerForm>> {
  const swap = async (
    field: McpCredentialField,
    label: string,
  ): Promise<FormResult<McpCredentialField>> => {
    if (field.kind !== "new-secret") return { ok: true, value: field };
    if (field.value.length === 0)
      return { ok: false, error: resolve(msg`Enter the secret for ${{ label }}.`) };
    const secretRef = await prepare(field.value);
    if (secretRef === null) return { ok: false, error: "" };
    return { ok: true, value: { kind: "secret-ref", name: field.name, secretRef } };
  };
  const headers: McpNamedCredential[] = [];
  for (const entry of form.transport === "stdio" ? [] : form.headers) {
    const credential = await swap(
      entry.credential,
      entry.name || resolve(msg("the unnamed header")),
    );
    if (!credential.ok) return credential;
    headers.push({ ...entry, credential: credential.value });
  }
  const env: McpNamedCredential[] = [];
  for (const entry of form.transport === "stdio" ? form.env : []) {
    const credential = await swap(
      entry.credential,
      entry.name || resolve(msg("the unnamed variable")),
    );
    if (!credential.ok) return credential;
    env.push({ ...entry, credential: credential.value });
  }
  let authorization = form.authorization;
  if (
    form.transport !== "stdio" &&
    authorization.type === "oauth-pre-registered" &&
    authorization.clientSecret !== null
  ) {
    const clientSecret = await swap(authorization.clientSecret, resolve(msg("Client secret")));
    if (!clientSecret.ok) return clientSecret;
    authorization = { ...authorization, clientSecret: clientSecret.value };
  }
  return { ok: true, value: { ...form, headers, env, authorization } };
}

export interface McpOverridePatch {
  /** A pinned value, or null to follow the definition's again. */
  readonly enabled?: boolean | null;
  /** A pinned provider selection, or null to follow the definition's again. */
  readonly harnessInstanceIds?: ReadonlyArray<HarnessInstanceId> | null;
  /** Pinned with `harnessInstanceIds`; null follows the definition's again. */
  readonly allHarnesses?: boolean | null;
  /** A new name, or null to follow the definition's name again. */
  readonly name?: string | null;
  /** A replacement connection, or null to use the definition's again. */
  readonly transport?: McpCatalogTransportInput | null;
}

/**
 * The complete override to put. A put replaces the stored override, so every
 * field the patch leaves alone is carried over, including a replaced
 * connection with its stored credential IDs and definition ID.
 */
export function mcpOverrideInput(input: {
  readonly scope: "project" | "session";
  readonly scopeId: string;
  readonly row: McpCatalogRow;
  readonly patch: McpOverridePatch;
  readonly newId: McpCatalogOverride["id"];
  readonly resolve?: M;
}) {
  const previous = input.row.override;
  const { patch } = input;
  const nameText = patch.name === undefined ? previous?.name : (patch.name ?? undefined);
  const name = nameText === undefined ? undefined : decodeName(nameText.trim());
  if (name?._tag === "None")
    return { ok: false as const, error: (input.resolve ?? mSource)(NAME_PROBLEM) };
  const enabled = patch.enabled === undefined ? previous?.enabled : (patch.enabled ?? undefined);
  const harnessInstanceIds =
    patch.harnessInstanceIds === undefined
      ? previous?.harnessInstanceIds
      : (patch.harnessInstanceIds ?? undefined);
  const allHarnesses =
    patch.allHarnesses === undefined ? previous?.allHarnesses : (patch.allHarnesses ?? undefined);
  let transport: McpCatalogTransportInput | undefined;
  if (patch.transport !== undefined) transport = patch.transport ?? undefined;
  else if (previous?.transport !== undefined) {
    const kept = mcpTransportInputFromPersisted(previous.transport);
    if (!kept.ok) return { ok: false as const, error: kept.error };
    transport = kept.value;
  }
  return {
    ok: true as const,
    value: {
      id: previous?.id ?? input.newId,
      scope: input.scope,
      scopeId: input.scopeId,
      targetId: input.row.definition.logicalServerId,
      ...(enabled === undefined ? {} : { enabled }),
      ...(name === undefined ? {} : { name: name.value }),
      ...(harnessInstanceIds === undefined ? {} : { harnessInstanceIds: [...harnessInstanceIds] }),
      ...(allHarnesses === undefined ? {} : { allHarnesses }),
      ...(transport === undefined
        ? {}
        : {
            transport,
            ...(previous?.transportDefinitionId === undefined
              ? {}
              : { transportDefinitionId: previous.transportDefinitionId }),
          }),
    },
  };
}

/**
 * What an override editor shows and edits. Null means the field follows the
 * definition; showing an inherited value never pins it.
 */
export interface McpOverrideFields {
  readonly name: string;
  readonly enabled: boolean | null;
  readonly harnessInstanceIds: ReadonlyArray<HarnessInstanceId> | null;
  readonly allHarnesses: boolean | null;
}

export function mcpOverrideFieldsFromRow(row: McpCatalogRow): McpOverrideFields {
  return {
    name: row.override?.name ?? "",
    enabled: row.override?.enabled ?? null,
    harnessInstanceIds: row.override?.harnessInstanceIds ?? null,
    allHarnesses:
      row.override?.allHarnesses ?? (row.override?.harnessInstanceIds === undefined ? null : false),
  };
}

/**
 * The editor's fields as a patch: only explicitly overridden values are pinned.
 * A blank name follows the definition. A typed name stays pinned even when it
 * equals the inherited one, so a later rename of the definition doesn't flow in.
 */
export function mcpOverridePatchFromFields(
  fields: McpOverrideFields,
): Omit<McpOverridePatch, "transport"> {
  const name = fields.name.trim();
  return {
    name: name.length === 0 ? null : name,
    enabled: fields.enabled,
    harnessInstanceIds: fields.harnessInstanceIds,
    allHarnesses: fields.allHarnesses,
  };
}

/** Desired versus delivered, never inferred: only the gateway's receipt says applied. */
export function mcpApplicationSummary(
  snapshot: McpCatalogSnapshot,
  resolve: M = mSource,
): {
  readonly label: string;
  /** Which servers the session runs without, and why. */
  readonly detail?: string;
  readonly tone: "success" | "warning" | "error" | "info";
} {
  if (snapshot.disposedAt !== undefined)
    return { label: resolve(msg("Session ended")), tone: "info" };
  const application = snapshot.application;
  if (
    application?.status === "restart-required" &&
    application.revision === snapshot.desiredRevision
  )
    return {
      label: resolve(msg`Restart required: ${{ reason: application.reason }}`),
      tone: "warning",
    };
  if (application?.status === "failed" && application.revision === snapshot.desiredRevision)
    return {
      label: resolve(msg`Delivery failed: ${{ reason: application.reason }}`),
      tone: "error",
    };
  if (application?.status === "applied" && snapshot.appliedRevision === snapshot.desiredRevision) {
    const failures = application.failures ?? [];
    if (failures.length === 0) return { label: resolve(msg("Applied")), tone: "success" };
    const reasons = failures.map(({ logicalServerId, reason }) => {
      const server = snapshot.applied.find((entry) => entry.logicalServerId === logicalServerId);
      return `${server?.name ?? "MCP server"}: ${reason.replace(/[.\s]+$/, "")}.`;
    });
    return {
      label: resolve(
        msg`${plural({ count: failures.length }, { one: part`${{ count: failures.length }} server not connected`, other: part`${{ count: failures.length }} servers not connected` })}`,
      ),
      detail: resolve(
        msg`${{ reasons: reasons.join(" ") }} Restart the agent session to try again.`,
      ),
      tone: "warning",
    };
  }
  return { label: resolve(msg("Waiting for delivery")), tone: "info" };
}

type McpCatalogReadData = Pick<McpCatalogReadResult, "definitions" | "overrides">;

export type McpCatalogViewScope =
  | { readonly scope: "global"; readonly scopeId: EnvironmentId }
  | { readonly scope: "project"; readonly scopeId: ProjectId }
  | { readonly scope: "session"; readonly scopeId: McpCatalogSnapshot["catalogSessionId"] };

/**
 * The rows a destination shows and the scope its writes go to. A thread with no MCP session yet
 * shows its project's rows with no writable scope. Null until the reads it needs have loaded.
 */
export function mcpCatalogDestinationView(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly global: McpCatalogReadData | null;
  readonly project: McpCatalogReadData | null;
  readonly snapshot: McpCatalogSnapshot | null;
  readonly session: McpCatalogReadData | null;
}): {
  readonly scope: McpCatalogViewScope | null;
  readonly rows: ReadonlyArray<McpCatalogRow>;
} | null {
  if (input.global === null) return null;
  if (input.projectId === null)
    return {
      scope: { scope: "global", scopeId: input.environmentId },
      rows: mcpCatalogRows({ inherited: [], own: input.global.definitions, overrides: [] }),
    };
  if (input.project === null) return null;
  const projectRows = mcpCatalogRows({
    inherited: input.global.definitions,
    own: input.project.definitions,
    overrides: input.project.overrides,
  });
  if (input.threadId === null)
    return { scope: { scope: "project", scopeId: input.projectId }, rows: projectRows };
  if (input.snapshot === null || input.session === null) return { scope: null, rows: projectRows };
  return {
    scope: { scope: "session", scopeId: input.snapshot.catalogSessionId },
    rows: mcpCatalogRows({
      inherited: input.snapshot.baseline,
      own: input.session.definitions,
      overrides: input.session.overrides,
    }),
  };
}

/**
 * Switches one server on or off where it is shown: an inherited server gets an override there, one
 * that belongs there is rewritten.
 */
export function mcpToggleOperation(input: {
  readonly scope: "global" | "project" | "session";
  readonly scopeId: string;
  readonly row: McpCatalogRow;
  readonly newOverrideId: McpCatalogOverride["id"];
}): FormResult<McpCatalogWriteInput["operation"]> {
  const { row } = input;
  if (row.inherited && input.scope !== "global") {
    const override = mcpOverrideInput({
      scope: input.scope,
      scopeId: input.scopeId,
      row,
      patch: { enabled: !row.enabled },
      newId: input.newOverrideId,
    });
    if (!override.ok) return override;
    return { ok: true, value: { type: "put-override", override: override.value } };
  }
  const definition = mcpDefinitionInputFromForm({
    ...mcpFormFromDefinition(row.definition),
    enabled: !row.definition.enabled,
  });
  if (!definition.ok) return definition;
  return {
    ok: true,
    value: {
      type: "update",
      logicalServerId: row.definition.logicalServerId,
      definition: definition.value,
    },
  };
}

export const STARTUP_LABEL = msg("Start with every session");
export const STARTUP_HINT = msg(
  "Agents otherwise start it when they first use one of its tools. Turn this on for a server that watches files or opens a port.",
);
