import { useAtomValue } from "@effect/atom-react";
import { createAcpAgentSearchAtom } from "@xcode/client-runtime/acp-agents";
import { matrixEnvironmentIds } from "@xcode/client-runtime/environment-matrix";
import {
  buildHarnessRows,
  createHarnessesEnvironmentsAtom,
  harnessesEnvironmentsInScope,
} from "@xcode/client-runtime/harnesses-matrix";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

const harnessesEnvironmentsAtom = createHarnessesEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  harnessesValueAtom: serverEnvironment.harnessesValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

export const acpAgentSearchAtom = createAcpAgentSearchAtom(serverEnvironment.searchAcpRegistry);

/** The environments and project the Settings filter counts, and their harness accounts. */
export function useHarnessAccounts() {
  const { selectedIds, selectedProjectKey, projectGroups } = useSettingsEnvironmentFilter();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const all = useAtomValue(
    harnessesEnvironmentsAtom(JSON.stringify(matrixEnvironmentIds(presentations, selectedIds))),
  );
  const environments = harnessesEnvironmentsInScope(all, projectGroups, selectedProjectKey);
  return {
    environments,
    online: environments.filter((environment) => environment.online),
    rows: buildHarnessRows(environments, projectGroups, selectedProjectKey),
    projectSelected: selectedProjectKey !== null,
  };
}
