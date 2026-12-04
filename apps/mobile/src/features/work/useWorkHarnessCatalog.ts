import type { EnvironmentId } from "@xcode/contracts";

import { useEnvironmentServerConfig } from "../../state/entities";
import type { WorkHarnessCatalogEntry } from "@xcode/client-runtime/project-work-logic";

/** Every provider the environment reports, enabled or not, so labels still resolve for both. */
export function useWorkHarnessCatalog(
  environmentId: EnvironmentId,
): ReadonlyArray<WorkHarnessCatalogEntry> {
  return useEnvironmentServerConfig(environmentId)?.harnesses ?? [];
}
