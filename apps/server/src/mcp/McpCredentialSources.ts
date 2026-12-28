import {
  isSecretReference,
  type ProjectMcpCredentialRef,
  type ProjectMcpTransport,
} from "@xcode/contracts";
import * as SecretResolver from "@xcode/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  expandReferences,
  makeReadVariables,
  referencedNames,
} from "./mcpEnvironmentReferences.ts";
import { parseCredentialDestination, parseServerAddress } from "./mcpUpstreamDestination.ts";

/** Safe to show: names the variable or secret provider, never a value. */
export class McpCredentialSourceError extends Schema.TaggedError<McpCredentialSourceError>()(
  "McpCredentialSourceError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface McpSourcedCredentials {
  /** By credential id. */
  readonly values: ReadonlyMap<string, string>;
  /** Every secret read, including variables that are only part of a value, for scrubbing text. */
  readonly secrets: ReadonlyArray<string>;
}

/**
 * Reads credentials that name where they come from, each time they are used. Nothing here saves a
 * value; a secret provider's are held in memory as they are for every other setting.
 */
export class McpCredentialSources extends Context.Service<
  McpCredentialSources,
  {
    /** Reads those of `credentials` that have a source. `fresh` asks the secret provider again. */
    readonly read: (
      credentials: ReadonlyArray<ProjectMcpCredentialRef>,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<McpSourcedCredentials, McpCredentialSourceError>;
    /** The connection with the variables that its address or command names filled in. */
    readonly connection: (transport: ProjectMcpTransport) => Effect.Effect<
      {
        readonly transport: ProjectMcpTransport;
        /** What the variables held, for scrubbing text. */
        readonly secrets: ReadonlyArray<string>;
      },
      McpCredentialSourceError
    >;
  }
>()("xcode/mcp/McpCredentialSources") {}

const make = Effect.gen(function* () {
  const resolver = yield* SecretResolver.SecretResolver;
  const readVariables = yield* makeReadVariables;
  const connection = Effect.fn("McpCredentialSources.connection")(function* (
    transport: ProjectMcpTransport,
  ) {
    const local = transport.type === "stdio";
    const registration =
      !local && transport.authorization.type === "oauth"
        ? transport.authorization.registration
        : undefined;
    const names = [
      ...new Set(
        (local
          ? [transport.command, ...transport.args, transport.cwd ?? ""]
          : [transport.url, registration?.type === "pre-registered" ? registration.clientId : ""]
        ).flatMap(referencedNames),
      ),
    ];
    if (names.length === 0) return { transport, secrets: [] };
    const lookup = yield* readVariables(names);
    const unset = new Set<string>();
    const expand = (text: string) => {
      const { value, missing } = expandReferences(text, lookup);
      for (const name of missing) unset.add(name);
      return value;
    };
    const filled: ProjectMcpTransport = local
      ? {
          ...transport,
          command: expand(transport.command),
          args: transport.args.map(expand),
          ...(transport.cwd === undefined ? {} : { cwd: expand(transport.cwd) }),
        }
      : {
          ...transport,
          url: expand(transport.url),
          ...(registration?.type === "pre-registered"
            ? {
                authorization: {
                  type: "oauth",
                  registration: { ...registration, clientId: expand(registration.clientId) },
                },
              }
            : {}),
        };
    const what = local ? "The command" : "The address";
    if (unset.size > 0)
      return yield* new McpCredentialSourceError({
        detail: `${what} needs ${[...unset].join(", ")}, which isn't set on the machine X Code runs on.`,
      });
    const problem =
      filled.type === "stdio"
        ? filled.command.trim() === ""
          ? "The variable in the command is empty."
          : undefined
        : parseServerAddress(filled.url) === undefined
          ? "The variables in the address don't make an https:// or http:// address."
          : (filled.headers.length > 0 || filled.authorization.type === "oauth") &&
              parseCredentialDestination(filled.url) === undefined
            ? "The variables in the address make an http:// address on another machine, where X Code sends no headers or sign-in. Use https://."
            : undefined;
    if (problem !== undefined) return yield* new McpCredentialSourceError({ detail: problem });
    return {
      transport: filled,
      secrets: names.flatMap((name) => lookup(name) || []),
    };
  });
  return McpCredentialSources.of({
    connection,
    read: Effect.fn("McpCredentialSources.read")(function* (credentials, options) {
      const sourced = credentials.flatMap(({ id, name, source }) =>
        source === undefined ? [] : [{ id, name, source }],
      );
      const values = new Map<string, string>();
      const secrets = new Set<string>();
      if (sourced.length === 0) return { values, secrets: [] };

      // Variables first: one that isn't set must not cost the user an unlock.
      const templates = sourced.flatMap(({ id, name, source }) =>
        isSecretReference(source) ? [] : [{ id, name, text: source.environment }],
      );
      const names = [...new Set(templates.flatMap(({ text }) => referencedNames(text)))];
      const lookup = names.length === 0 ? () => undefined : yield* readVariables(names);
      for (const { id, name, text } of templates) {
        const { value, missing } = expandReferences(text, lookup);
        if (missing.length > 0)
          return yield* new McpCredentialSourceError({
            detail: `${name} needs ${missing.join(", ")}, which isn't set on the machine X Code runs on.`,
          });
        values.set(id, value);
        secrets.add(value);
      }
      for (const name of names) {
        const part = lookup(name);
        if (part !== undefined) secrets.add(part);
      }

      const named = sourced.flatMap(({ id, name, source }) =>
        isSecretReference(source) ? [{ id, name, reference: source }] : [],
      );
      if (named.length > 0) {
        const read = yield* resolver.read(
          named.map(({ reference }) => reference),
          options,
        );
        for (const [index, { id, name, reference }] of named.entries()) {
          const secret = read[index];
          // Empty reads fail too: the server would answer as if no secret had been set up.
          if (secret === undefined || secret.trim() === "")
            return yield* new McpCredentialSourceError({
              detail: `Couldn't read ${name} from "${yield* resolver.label(reference.provider)}". Unlock or fix it, then test this server.`,
            });
          values.set(id, secret);
          secrets.add(secret);
        }
      }
      return { values, secrets: [...secrets] };
    }),
  });
});

export const layer = Layer.effect(McpCredentialSources, make);
