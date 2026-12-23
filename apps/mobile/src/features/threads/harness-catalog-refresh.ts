import type { EnvironmentId } from "@xcode/contracts";
import { errorDisplayMessage } from "@xcode/client-runtime/errors";
import type { AtomCommandResult } from "@xcode/client-runtime/state/runtime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import { type M, msg } from "gt-react-native";

type RefreshHarnessesTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly refreshModels: true };
};

export function createHarnessCatalogRefreshRunner<Result>(
  refreshHarnesses: (target: RefreshHarnessesTarget) => Promise<Result>,
) {
  let pending: Promise<Result> | null = null;

  return (environmentId: EnvironmentId): Promise<Result> => {
    if (pending) return pending;
    pending = refreshHarnesses({ environmentId, input: { refreshModels: true } }).finally(() => {
      pending = null;
    });
    return pending;
  };
}

export function harnessCatalogRefreshError(
  result: AtomCommandResult<unknown, unknown>,
  m: M,
): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return errorDisplayMessage(error, m) ?? m(msg("Harness discovery failed."));
}
