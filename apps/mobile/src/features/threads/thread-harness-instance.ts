import { useMemo } from "react";

import type { EnvironmentThreadShell } from "@xcode/client-runtime/state/shell";
import {
  createThreadRowHarnessInstanceResolver,
  type ThreadRowHarnessInstance,
} from "@xcode/client-runtime/state/thread-harness-instance";
import type { EnvironmentId } from "@xcode/contracts";

import type { ThreadListProvider } from "../../state/thread-list-environments";

export {
  createThreadRowHarnessInstanceResolver,
  resolveThreadHarnessInstance,
  type ThreadRowHarnessInstance,
} from "@xcode/client-runtime/state/thread-harness-instance";

export function useThreadRowHarnessInstanceResolver(
  harnessesByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowHarnessInstance | null {
  return useMemo(
    () => createThreadRowHarnessInstanceResolver(harnessesByEnvironmentId),
    [harnessesByEnvironmentId],
  );
}
