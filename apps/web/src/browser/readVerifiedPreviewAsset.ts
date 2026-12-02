import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  environmentRelayAdmissionRequired,
  fetchEnvironmentResource,
  requiresDesktopRelayTransport,
  signedTransferCredentials,
} from "~/connection/environmentTransport";

import {
  supportsOperatorBoundBrowserViewer,
  verifiedRoutePolicy,
} from "~/connection/verifiedRoute";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";

const MAX_PREVIEW_BYTES = 256 * 1024 * 1024;

export async function verifyPreviewIssuer(environmentId: EnvironmentId, issuedUrl: string) {
  const url = URL.parse(issuedUrl);
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    !/^\/api\/assets\/[^/]+\/[^/]/.test(url.pathname)
  ) {
    throw new Error(m(msg("The environment returned an invalid preview URL.")));
  }
  const binding = await Effect.runPromise(verifiedRoutePolicy.readEnrollment(url.origin));
  if (
    binding === null ||
    binding.environmentId !== environmentId ||
    binding.httpsOrigin !== url.origin ||
    !(await Effect.runPromise(verifiedRoutePolicy.enforce(binding))) ||
    (typeof window !== "undefined" &&
      window.desktopBridge !== undefined &&
      binding.transportRole === "relay" &&
      !requiresDesktopRelayTransport(issuedUrl))
  ) {
    throw new Error(m(msg("The preview issuer does not match the installed route policy.")));
  }
  return url;
}

export async function prepareVerifiedPreviewSource(
  environmentId: EnvironmentId,
  issuedUrl: string,
  options?: { readonly html?: boolean; readonly signal?: AbortSignal },
): Promise<string | Blob> {
  const url = await verifyPreviewIssuer(environmentId, issuedUrl);
  const signal = options?.signal;
  signal?.throwIfAborted();
  // Both the Electron renderer session and the operator's HTTPS ingress enforce the route.
  if (
    !environmentRelayAdmissionRequired(issuedUrl) &&
    ((typeof window !== "undefined" && window.desktopBridge !== undefined) ||
      (supportsOperatorBoundBrowserViewer(url) &&
        (!options?.html || "csp" in document.createElement("iframe"))))
  ) {
    return issuedUrl;
  }
  return readVerifiedPreviewBytes(issuedUrl, signal);
}

export interface VerifiedReadLimit {
  readonly maxBytes: number;
  readonly tooLarge: string;
}

export async function readVerifiedPreviewAsset(
  environmentId: EnvironmentId,
  issuedUrl: string,
  signal?: AbortSignal,
  limit?: VerifiedReadLimit,
): Promise<Blob> {
  await verifyPreviewIssuer(environmentId, issuedUrl);
  return readVerifiedPreviewBytes(issuedUrl, signal, limit);
}

async function readVerifiedPreviewBytes(
  issuedUrl: string,
  signal?: AbortSignal,
  limit?: VerifiedReadLimit,
): Promise<Blob> {
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  const maxBytes = limit?.maxBytes ?? MAX_PREVIEW_BYTES;
  const tooLarge = () => new Error(limit?.tooLarge ?? m(msg("The file is too large to preview.")));
  signal?.throwIfAborted();
  if (desktop !== undefined && !requiresDesktopRelayTransport(issuedUrl)) {
    const read = desktop.readMedia(issuedUrl).catch(() => null);
    // The IPC read takes no signal, so a stalled read is abandoned rather than awaited.
    const result = await (signal
      ? Promise.race([
          read,
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
        ])
      : read);
    signal?.throwIfAborted();
    if (result?.status === 200) {
      if (result.data.byteLength > maxBytes) throw tooLarge();
      return new Blob([new Uint8Array(result.data)], { type: result.mimeType });
    }
    if (result?.status === 413) throw tooLarge();
    throw new Error(m(msg("Unable to read the file from the verified environment.")));
  }
  const response = await fetchEnvironmentResource(issuedUrl, {
    signal: signal ?? null,
    credentials: signedTransferCredentials(new URL(issuedUrl)),
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  }).catch(() => {
    throw new Error(m(msg("Unable to read the file from the verified environment.")));
  });
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    throw new Error(
      limit
        ? m(msg("Unable to read the file from the verified environment."))
        : m(msg("The file is unavailable or too large to preview.")),
    );
  }
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body.cancel();
    throw tooLarge();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
}
