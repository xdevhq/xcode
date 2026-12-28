import {
  ENVIRONMENT_REFERENCE,
  type McpServerVariable,
  type ResolvedMcpServer,
} from "@xcode/contracts";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";

export type VariableLookup = (name: string) => string | undefined;

/**
 * Looks variables up in X Code's own environment, then in the user's login shell, where a desktop
 * launch never saw their exports. Read each time, so a token rotated in the shell profile is found.
 */
export const makeReadVariables = Effect.gen(function* () {
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  return Effect.fn("readReferencedVariables")(function* (
    names: ReadonlyArray<string>,
  ): Effect.fn.Return<VariableLookup> {
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> =
      unset.length === 0 || Option.isNone(spawner)
        ? {}
        : yield* readLoginShellVariables(unset).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
          );
    return (name) => environment[name] ?? shell[name];
  });
});

/** The variables `text` names, each once. */
export const referencedNames = (text: string): ReadonlyArray<string> => [
  ...new Set(Array.from(text.matchAll(ENVIRONMENT_REFERENCE), (match) => match[1]!)),
];

/** `text` with each reference replaced, and the variables that aren't set and have no default. */
export function expandReferences(text: string, lookup: VariableLookup) {
  const missing = new Set<string>();
  const value = text.replace(
    ENVIRONMENT_REFERENCE,
    (_match, name: string, fallback: string | undefined) => {
      const variable = lookup(name);
      // As in a shell, a default also stands in for an empty variable.
      if (fallback !== undefined)
        return variable === undefined || variable === "" ? fallback : variable;
      if (variable === undefined) missing.add(name);
      return variable ?? "";
    },
  );
  return { value, missing: [...missing] };
}

const serverValues = (server: ResolvedMcpServer): ReadonlyArray<string> =>
  server.transport.type === "stdio"
    ? [
        server.transport.command,
        ...server.transport.args,
        ...server.transport.env.map((v) => v.value),
      ]
    : [
        server.transport.url,
        ...server.transport.headers.map((v) => v.value),
        ...(server.transport.oauth === undefined
          ? []
          : [server.transport.oauth.clientId, server.transport.oauth.clientSecret?.value ?? ""]),
      ];

/** The environment variables the servers name, each once. */
export const environmentReferenceNames = (servers: ReadonlyArray<ResolvedMcpServer>) => [
  ...new Set(servers.flatMap(serverValues).flatMap(referencedNames)),
];

/**
 * The servers with each reference replaced by its variable's value. A server naming a variable
 * that isn't set, with no default, is left out: it would start without its credential.
 */
export function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: VariableLookup,
): { readonly servers: ReadonlyArray<ResolvedMcpServer>; readonly missing: ReadonlyArray<string> } {
  const missing: string[] = [];
  const expanded = servers.flatMap((server): ReadonlyArray<ResolvedMcpServer> => {
    const unset = new Set<string>();
    const expand = (text: string) => {
      const { value, missing } = expandReferences(text, lookup);
      for (const name of missing) unset.add(name);
      return value;
    };
    const variables = (list: ReadonlyArray<McpServerVariable>) =>
      list.map((variable) => ({ ...variable, value: expand(variable.value) }));
    const transport =
      server.transport.type === "stdio"
        ? {
            ...server.transport,
            command: expand(server.transport.command),
            args: server.transport.args.map(expand),
            env: variables(server.transport.env),
          }
        : {
            ...server.transport,
            url: expand(server.transport.url),
            headers: variables(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    ...server.transport.oauth,
                    clientId: expand(server.transport.oauth.clientId),
                    ...(server.transport.oauth.clientSecret === undefined
                      ? {}
                      : {
                          clientSecret: {
                            ...server.transport.oauth.clientSecret,
                            value: expand(server.transport.oauth.clientSecret.value),
                          },
                        }),
                  },
                }),
          };
    if (unset.size > 0) {
      missing.push(...[...unset].map((name) => `${server.name} ${name}`));
      return [];
    }
    return [{ ...server, transport }];
  });
  return { servers: expanded, missing };
}
