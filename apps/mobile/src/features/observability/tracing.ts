import Constants from "expo-constants";
import { type ReleaseChannel, releaseResourceAttributes } from "@t3tools/shared/releaseResource";
import * as RelayTracing from "@t3tools/shared/relayTracing";

import { connectionTracesEnabled } from "./diagnosticsSetting";

export interface TracingConfig {
  readonly tracesUrl: string;
  readonly tracesDataset: string;
  readonly tracesToken: string;
}

export interface TracingResource {
  readonly serviceVersion?: string;
  readonly serviceInstanceId: string;
  readonly appVariant: string;
}

const RELEASE_CHANNEL_BY_VARIANT: Readonly<Record<string, ReleaseChannel | undefined>> = {
  development: "dev",
  preview: "preview",
  production: "stable",
};

function trimNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function secureUrl(value: unknown): string | null {
  const raw = trimNonEmpty(value);
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function resolveTracingConfig(): TracingConfig | null {
  const observability: Partial<Record<keyof TracingConfig, unknown>> | undefined =
    Constants.expoConfig?.extra?.observability;
  const tracesUrl = secureUrl(observability?.tracesUrl);
  const tracesDataset = trimNonEmpty(observability?.tracesDataset);
  const tracesToken = trimNonEmpty(observability?.tracesToken);
  return tracesUrl && tracesDataset && tracesToken
    ? { tracesUrl, tracesDataset, tracesToken }
    : null;
}

export function layerFromConfig(config: TracingConfig | null, resource: TracingResource) {
  const channel =
    typeof __DEV__ !== "undefined" && __DEV__
      ? "dev"
      : RELEASE_CHANNEL_BY_VARIANT[resource.appVariant];
  return RelayTracing.layer(
    config,
    {
      serviceName: "t3code-mobile",
      serviceVersion: resource.serviceVersion,
      runtime: "react-native",
      serviceInstanceId: resource.serviceInstanceId,
      client: `mobile-${resource.appVariant}`,
      attributes: channel && releaseResourceAttributes(channel),
    },
    { isEnabled: connectionTracesEnabled },
  );
}

export const layer = layerFromConfig(resolveTracingConfig(), {
  serviceVersion: Constants.expoConfig?.version,
  serviceInstanceId: Constants.sessionId,
  appVariant:
    typeof Constants.expoConfig?.extra?.appVariant === "string"
      ? Constants.expoConfig.extra.appVariant
      : "unknown",
});
