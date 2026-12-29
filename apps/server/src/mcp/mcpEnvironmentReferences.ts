import { ENVIRONMENT_REFERENCE } from "@xcode/contracts";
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
