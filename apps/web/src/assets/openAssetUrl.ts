import type { AssetResource, EnvironmentId } from "@xcode/contracts";
import { useState } from "react";

import type { AssetSourceKind } from "./admittedAssetSource";
import { type AssetUrlState, useAssetUrlState, useShownImageAssetUrlState } from "./assetUrls";

/**
 * {@link useAssetUrlState} for a file that is open: a dropped connection does not close it.
 * `reconnects` counts the times its URL came back since, as what had not finished loading by then
 * has to load again.
 */
export function useOpenAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
  kind?: AssetSourceKind,
  sourceAttempt?: number,
): { readonly assetUrl: AssetUrlState; readonly reconnects: number } {
  const live = useAssetUrlState(environmentId, resource, revision, kind, sourceAttempt);
  const assetUrl = useShownImageAssetUrlState(environmentId, resource, live);
  const [outage, setOutage] = useState({ isLost: false, reconnects: 0 });
  if (!outage.isLost && live._tag !== "Success" && assetUrl._tag === "Success") {
    setOutage({ isLost: true, reconnects: outage.reconnects });
  } else if (outage.isLost && live._tag === "Success" && !live.waiting) {
    setOutage({ isLost: false, reconnects: outage.reconnects + 1 });
  }
  return { assetUrl, reconnects: outage.reconnects };
}
