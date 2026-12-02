import type { ScheduledTask, ScheduledTaskWebhookEndpoint } from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface WebhookAddress {
  readonly address: string;
  readonly copyable: boolean;
  readonly note: string | null;
  /** The task's former T3 Connect URL; senders still using it must switch to `address`. */
  readonly retiredUrl: string | null;
}

/** The environment's own address for the task; a relay URL is shown separately. */
export function webhookAddress(
  endpoint: ScheduledTaskWebhookEndpoint,
  httpBaseUrl: string | null,
  resolve: MFunctionType = mFallback,
): WebhookAddress {
  const retiredUrl = endpoint.retiredUrl ?? null;
  if (endpoint.url !== null) {
    return { address: endpoint.url, copyable: true, note: null, retiredUrl };
  }
  if (httpBaseUrl === null) {
    return { address: endpoint.path, copyable: false, note: null, retiredUrl };
  }
  const url = new URL(endpoint.path, httpBaseUrl);
  return {
    address: url.href,
    copyable: true,
    note: isLocalLoopbackHost(url.hostname)
      ? resolve(msg("Only this computer can call this address."))
      : resolve(
          msg(
            "Works wherever this environment's address is reachable, for example over Tailscale or your own proxy.",
          ),
        ),
    retiredUrl,
  };
}

export type WebhookRelayAddress =
  | { readonly kind: "off" }
  /** Turned on in the form but not saved yet. */
  | { readonly kind: "afterSave" }
  /** Saved on, but the environment has no self-hosted relay hook URL. */
  | { readonly kind: "unavailable" }
  | { readonly kind: "ready"; readonly url: string };

export function webhookRelayAddress(
  relayEnabled: boolean,
  task: Pick<ScheduledTask, "schedule" | "webhook"> | null,
): WebhookRelayAddress {
  if (!relayEnabled) return { kind: "off" };
  if (task?.schedule.type !== "webhook" || task.schedule.relayEnabled !== true) {
    return { kind: "afterSave" };
  }
  const url = task.webhook?.relayUrl;
  return url ? { kind: "ready", url } : { kind: "unavailable" };
}
