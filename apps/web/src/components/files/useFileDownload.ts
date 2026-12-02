import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { RELAY_MEDIA_DOWNLOAD_MS } from "@t3tools/shared/relayMediaDownload";
import { msg, useGT } from "gt-react";

import { isLearnedAssetGrant, resolveAssetUrl } from "~/assets/assetUrls";
import { readVerifiedPreviewAsset } from "~/browser/readVerifiedPreviewAsset";
import { environmentRelayAdmissionRequired } from "~/connection/environmentTransport";
import { m } from "~/i18n/messages";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { downloadMedia } from "../media/mediaContent";
import { pickMediaDownload, saveAdmittedMedia } from "../media/saveAdmittedMedia";
import { toastManager } from "../ui/toast";

// Learned routes have no ranged download reader, so the file is buffered in memory.
// Desktop reads it over IPC, which stops at its own 256 MiB cap first.
const LEARNED_ROUTE_MAX_BYTES = 1024 ** 3;

const fileName = (path: string) => path.split(/[\\/]/).at(-1) || path;

export function useFileDownload(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;
  return (cwd: string, filePath: string | Promise<string>) => {
    const baseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
    // The save picker needs the click's user activation, so it opens before any await.
    const pick =
      baseUrl && typeof filePath === "string" && environmentRelayAdmissionRequired(baseUrl)
        ? pickMediaDownload(baseUrl, fileName(filePath))
        : undefined;
    void (async () => {
      const destination = pick ? await pick : undefined;
      if (destination === null) return;
      const path = await filePath;
      const name = fileName(path);
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      if (!httpBaseUrl) throw new Error(gt("Reconnect to the environment and try again."));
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
      if (!url) throw new Error(gt("The file could not be loaded. Try again."));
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
    })().catch((cause: unknown) =>
      toastManager.add({
        type: "error",
        title: gt("Could not download file"),
        description: thrownErrorMessage(cause, m) ?? gt("Please try again."),
      }),
    );
  };
}
