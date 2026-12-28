import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import { RELAY_MEDIA_DOWNLOAD_MS } from "@xcode/shared/relayMediaDownload";
import { isLearnedAssetGrant, resolveAssetUrl } from "~/assets/assetUrls";
import { readVerifiedPreviewAsset } from "~/browser/readVerifiedPreviewAsset";
import { environmentRelayAdmissionRequired } from "~/connection/environmentTransport";
import { squashAtomCommandFailure } from "@xcode/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@xcode/contracts";
import { msg, useGT, useMessages, part, plural } from "gt-react";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { downloadMedia } from "../media/mediaContent";
import { pickMediaDownload, saveAdmittedMedia } from "../media/saveAdmittedMedia";
import { toastManager } from "../ui/toast";
import { readHostEnvironmentId } from "~/state/primaryEnvironment";

// Learned routes have no ranged download reader, so the file is buffered in memory.
// Desktop reads it over IPC, which stops at its own 256 MiB cap first.
const LEARNED_ROUTE_MAX_BYTES = 1024 ** 3;

const fileName = (path: string) => path.split(/[\\/]/).at(-1) || path;

export function useFileDownload(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;
  return (cwd: string, filePath: string | Promise<string> | readonly string[]) => {
    const files = [filePath].flat();
    const count = files.length;
    const failed: string[] = [];
    const baseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
    const [onlyFile] = files;
    // The save picker needs the click's user activation, so it opens before any await.
    const pick =
      count === 1 &&
      baseUrl &&
      typeof onlyFile === "string" &&
      environmentRelayAdmissionRequired(baseUrl)
        ? pickMediaDownload(baseUrl, fileName(onlyFile))
        : undefined;
    let progressToast: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const showProgress = () => {
      progressToast = toastManager.add({
        type: "loading",
        title:
          count > 1
            ? gt`${plural({ count }, { one: part`Downloading ${{ count }} file…`, other: part`Downloading ${{ count }} files…` })}`
            : m(msg("Downloading file…")),
      });
    };
    const download = async (path: string, destination: Exclude<Awaited<typeof pick>, null>) => {
      const name = fileName(path);
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      if (!httpBaseUrl) throw new Error(gt`Reconnect to the environment and try again.`);
      const result = await createUrl({
        environmentId,
        input: { resource: { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" } },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      if (isLearnedAssetGrant(result.value)) {
        const blob = await readVerifiedPreviewAsset(
          environmentId,
          result.value.relativeUrl,
          AbortSignal.timeout(RELAY_MEDIA_DOWNLOAD_MS),
          {
            maxBytes: LEARNED_ROUTE_MAX_BYTES,
            tooLarge: m(msg("This file exceeds the download size limit.")),
          },
        );
        return downloadMedia(blob, name);
      }
      const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (!url) throw new Error(gt`The file could not be loaded. Try again.`);
      if (!environmentRelayAdmissionRequired(url)) return downloadMedia(url, name);
      const prepared = await saveAdmittedMedia(
        environmentId,
        url,
        name,
        destination,
        new AbortController().signal,
      );
      // Like a plain URL download, a prepared file starts at once rather than behind a ready toast.
      prepared?.download();
    };
    return (async () => {
      const destination = pick ? await pick : undefined;
      if (destination === null) return;
      // A file on this computer is usually done before a toast could be read.
      if (environmentId === readHostEnvironmentId()) timer = setTimeout(showProgress, 300);
      else showProgress();
      let error: unknown;
      for (const [index, file] of files.entries()) {
        // Browsers drop downloads that start back to back.
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 100));
        const path = await file;
        try {
          await download(path, destination);
        } catch (cause) {
          if (failed.length === 0) error = cause;
          failed.push(fileName(path));
        }
      }
      if (failed.length > 0) throw error;
      if (progressToast !== undefined) toastManager.close(progressToast);
    })()
      .finally(() => clearTimeout(timer))
      .catch((cause: unknown) =>
        toastManager.add({
          id: progressToast,
          type: "error",
          title:
            count > 1
              ? gt`Could not download ${{ name: failed.slice(0, 3).join(", ") + (failed.length > 3 ? "…" : "") }}`
              : gt`Could not download file`,
          description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
        }),
      );
  };
}
