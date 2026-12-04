import { useMemo } from "react";

import type { EnvironmentThreadShell } from "@xcode/client-runtime/state/shell";
import {
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@xcode/client-runtime/state/harness-instance-display";
import type { EnvironmentId, HarnessDriverKind } from "@xcode/contracts";

import type { ThreadListProvider } from "../../state/thread-list-environments";
export interface ThreadRowHarnessInstance {
  readonly driverKind: HarnessDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly showBadge: boolean;
}

/** Scope by environment; default instance ids name different accounts on different servers. */
export function resolveThreadHarnessInstance(
  harnesses: ReadonlyArray<ThreadListProvider> | undefined,
  thread: EnvironmentThreadShell,
): ThreadRowHarnessInstance | null {
  if (harnesses === undefined) return null;
  const instanceId = thread.runtime?.harnessInstanceId ?? thread.modelSelection.instanceId;
  const snapshot = harnesses.find((harness) => harness.instanceId === instanceId);
  if (!snapshot) return null;
  const entry = {
    driverKind: snapshot.driver,
    displayName: resolveHarnessInstanceDisplayName(snapshot),
    accentColor: normalizeHarnessAccentColor(snapshot.accentColor),
  };
  return {
    ...entry,
    showBadge: shouldShowInstanceBadge(
      { ...entry, enabled: snapshot.enabled },
      harnesses.map((harness) => ({ driverKind: harness.driver, enabled: harness.enabled })),
    ),
  };
}

/** Cache per harness-list generation so fresh resolver objects cannot invalidate every memoized row. */
export function createThreadRowHarnessInstanceResolver(
  harnessesByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowHarnessInstance | null {
  const cache = new Map<string, ThreadRowHarnessInstance | null>();
  return (thread) => {
    const instanceId = thread.runtime?.harnessInstanceId ?? thread.modelSelection.instanceId;
    const cacheKey = `${thread.environmentId}|${instanceId ?? ""}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    const resolved = resolveThreadHarnessInstance(
      harnessesByEnvironmentId.get(thread.environmentId),
      thread,
    );
    cache.set(cacheKey, resolved);
    return resolved;
  };
}

export function useThreadRowHarnessInstanceResolver(
  harnessesByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowHarnessInstance | null {
  return useMemo(
    () => createThreadRowHarnessInstanceResolver(harnessesByEnvironmentId),
    [harnessesByEnvironmentId],
  );
}
