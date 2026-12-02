import { isHostedStaticApp } from "../hostedPairing";

let desktopRelayTelemetry: boolean | null = null;
let serverRelayTelemetry: boolean | null = null;

export function setServerRelayTelemetry(allowed: boolean | null): void {
  serverRelayTelemetry = allowed;
}

function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Whether relay spans may be exported now; the desktop host may not know yet at startup. */
export function relayTelemetryEnabled(): boolean | null {
  if (typeof window === "undefined") return true;
  if (window.desktopBridge) {
    desktopRelayTelemetry ??= window.desktopBridge.getRelayTelemetryEnabled();
    return desktopRelayTelemetry;
  }
  return serverRelayTelemetry ?? (isHostedStaticApp() ? true : null);
}

export function resolveRelayTracingConfig() {
  // The relay exporter is created during module initialization, so this must be synchronous.
  if (relayTelemetryEnabled() === false) {
    return null;
  }
  const tracesUrl = normalizeSecureUrl(
    (import.meta.env.VITE_RELAY_OTLP_TRACES_URL as string | undefined) ?? "",
  );
  const tracesDataset = trimNonEmpty(
    import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET as string | undefined,
  );
  const tracesToken = trimNonEmpty(
    import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN as string | undefined,
  );
  return tracesUrl && tracesDataset && tracesToken
    ? { tracesUrl, tracesDataset, tracesToken }
    : null;
}
