import { squashAtomCommandFailure } from "@xcode/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@xcode/contracts";
import { useGT } from "gt-react";

import { requiresAdmittedAsset } from "~/assets/admittedAssetSource";
import { isLearnedAssetGrant, resolveAssetUrl } from "~/assets/assetUrls";
import { assetEnvironment } from "~/state/assets";
import {
  readPreparedConnection,
  useEnvironmentScope,
  usePreparedConnection,
} from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

/**
 * Mints a URL another process can fetch a host file's bytes from; null when this connection
 * cannot read files or only this client may use its route.
 */
export function useFileUrl(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const connection = usePreparedConnection(environmentId);
  if (!canReadFiles || environmentId === null) return null;
  if (connection._tag === "Some" && requiresAdmittedAsset(connection.value.httpBaseUrl))
    return null;
  return async (cwd: string, path: string) => {
    const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
    if (!httpBaseUrl) throw new Error(gt`Reconnect to the environment and try again.`);
    const result = await createUrl({
      environmentId,
      input: { resource: { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" } },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    if (isLearnedAssetGrant(result.value)) {
      throw new Error(gt`The file could not be fetched. Check the connection and try again.`);
    }
    const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
    if (!url) throw new Error(gt`The file could not be loaded. Try again.`);
    return url;
  };
}
