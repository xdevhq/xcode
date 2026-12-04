import { createHarnessWorkspaceSnapshotRefreshAtomFamily } from "@xcode/client-runtime/harnessSkills";

import { serverEnvironment } from "./server";

/** Shared by the composer and the model picker so one cwd scans once. */
export const harnessWorkspaceSnapshotRefresh = createHarnessWorkspaceSnapshotRefreshAtomFamily({
  harnesses: serverEnvironment.harnessesValueAtom,
  refreshHarnesses: serverEnvironment.refreshHarnesses,
});
