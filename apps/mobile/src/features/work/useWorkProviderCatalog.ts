import type { EnvironmentId } from "@xcode/contracts";

import { useEnvironmentServerConfig } from "../../state/entities";
import type { WorkProviderCatalogEntry } from "@xcode/client-runtime/project-work-logic";

/** Every provider the environment reports, enabled or not, so labels still resolve for both. */
export function useWorkProviderCatalog(
  environmentId: EnvironmentId,
): ReadonlyArray<WorkProviderCatalogEntry> {
  return useEnvironmentServerConfig(environmentId)?.providers ?? [];
}
