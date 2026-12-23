import {
  resolveOfficialAcpRegistryIconUrl,
  type EnvironmentId,
  type HarnessDriverKind,
} from "@xcode/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
  shouldShowInstanceBadge,
} from "./harnessInstanceDisplay.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";

/** The provider instance a thread row shows: its driver, custom name, accent and icon. */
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
      { ...entry, enabled: snapshot.enabled, acpRegistryAgentId: snapshot.acpRegistryAgentId },
      harnesses.map((harness) => ({
        driverKind: harness.driver,
        enabled: harness.enabled,
        acpRegistryAgentId: harness.acpRegistryAgentId,
      })),
    ),
  };
}

/** Cache per provider-list generation so fresh resolver objects cannot invalidate every memoized row. */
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

/** Local ACP agents share one fallback glyph, so a badge alone cannot tell instances apart. */
export function harnessInstanceNameLabel(props: {
  readonly harness: string | null | undefined;
  readonly iconUrl?: string | null | undefined;
  readonly displayName: string;
  readonly showBadge: boolean;
}): string | null {
  return props.showBadge &&
    props.harness === "acpRegistry" &&
    resolveOfficialAcpRegistryIconUrl(props.iconUrl) === null
    ? props.displayName
    : null;
}
