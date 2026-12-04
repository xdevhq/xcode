import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type HarnessInstanceId } from "@xcode/contracts";
import {
  createHarnessWorkspaceSnapshotRefreshAtomFamily,
  isHarnessWorkspaceSnapshotScanning,
  type HarnessWorkspaceSnapshotRefreshState,
} from "@xcode/client-runtime/harnessSkills";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";

const harnessWorkspaceSnapshotRefresh = createHarnessWorkspaceSnapshotRefreshAtomFamily({
  harnesses: serverEnvironment.harnessesValueAtom,
  refreshHarnesses: serverEnvironment.refreshHarnesses,
});

const idleRefreshAtom: Atom.Atom<HarnessWorkspaceSnapshotRefreshState | undefined> = Atom.make<
  HarnessWorkspaceSnapshotRefreshState | undefined
>(undefined).pipe(Atom.withLabel("harness-workspace-snapshot-refresh:idle"));

/**
 * Keeps a provider's workspace snapshot fresh for the composer's cwd while
 * mounted. Returns a check to run when the user types, and whether the cwd's
 * skills are still being scanned.
 */
export function useHarnessWorkspaceSnapshotRefresh(input: {
  readonly environmentId: EnvironmentId | null;
  readonly gitCwd: string | null;
  readonly instanceId: HarnessInstanceId | undefined;
}): { readonly refresh: () => void; readonly scanning: boolean } {
  const { environmentId, gitCwd, instanceId } = input;
  const atom =
    environmentId && gitCwd && instanceId
      ? harnessWorkspaceSnapshotRefresh({ environmentId, instanceId, cwd: gitCwd })
      : idleRefreshAtom;
  return {
    refresh: useAtomRefresh(atom),
    scanning: isHarnessWorkspaceSnapshotScanning(useAtomValue(atom)),
  };
}
