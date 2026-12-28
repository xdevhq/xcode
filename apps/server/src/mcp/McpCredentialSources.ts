import { isSecretReference, type ProjectMcpCredentialRef } from "@xcode/contracts";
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
  }
>()("xcode/mcp/McpCredentialSources") {}

const make = Effect.gen(function* () {
  const resolver = yield* SecretResolver.SecretResolver;
  const readVariables = yield* makeReadVariables;
  return McpCredentialSources.of({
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
