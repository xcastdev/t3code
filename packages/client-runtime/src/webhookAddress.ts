import type { ScheduledTaskWebhookEndpoint } from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

export interface WebhookAddress {
  readonly address: string;
  readonly copyable: boolean;
  readonly note: string | null;
  /** The task's former T3 Connect URL; senders still using it must switch to `address`. */
  readonly retiredUrl: string | null;
}

export function webhookAddress(
  endpoint: ScheduledTaskWebhookEndpoint,
  httpBaseUrl: string | null,
): WebhookAddress {
  const retiredUrl = endpoint.retiredUrl ?? null;
  if (endpoint.url !== null) {
    return { address: endpoint.url, copyable: true, note: null, retiredUrl };
  }
  if (endpoint.relayUrl) {
    return { address: endpoint.relayUrl, copyable: true, note: null, retiredUrl };
  }
  // With Connect retired the UI explains the replacement instead of pointing at it.
  const publicHint = retiredUrl === null ? " Link T3 Connect for a public URL." : "";
  if (httpBaseUrl === null) {
    return {
      address: endpoint.path,
      copyable: false,
      note: retiredUrl === null ? "Link this environment to T3 Connect for a public URL." : null,
      retiredUrl,
    };
  }
  const url = new URL(endpoint.path, httpBaseUrl);
  return {
    address: url.href,
    copyable: true,
    note: isLocalLoopbackHost(url.hostname)
      ? `Only this computer can call this address.${publicHint}`
      : `Works wherever this environment's address is reachable, for example over Tailscale or your own proxy.${publicHint}`,
    retiredUrl,
  };
}
