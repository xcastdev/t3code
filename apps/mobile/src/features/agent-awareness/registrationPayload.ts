import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";
import type { SelfHostedRelayRegisterDeviceInput } from "@t3tools/contracts/selfHostedRelay";
import type { SelfHostedRelayPushPreferences } from "@t3tools/contracts/selfHostedRelayPush";

import type { Preferences } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush } from "./capabilities";

/** The APNs environment of the signed entitlement, which app config records in `extra`. */
export function resolveApsEnvironment(
  extra: { readonly appVariant?: unknown; readonly apsEnvironment?: unknown } | undefined,
): "sandbox" | "production" {
  if (extra?.apsEnvironment === "sandbox" || extra?.apsEnvironment === "production") {
    return extra.apsEnvironment;
  }
  return extra?.appVariant === "development" ? "sandbox" : "production";
}

export function makeRelayDeviceRegistrationRequest(
  input: {
    readonly deviceId: string;
    readonly label: string;
    readonly appVersion?: string;
    readonly bundleId?: string;
    readonly apsEnvironment?: "sandbox" | "production";
    readonly pushToken?: string;
    readonly pushToStartToken?: string;
    readonly notificationsEnabled: boolean;
    readonly preferences: Preferences;
  } & (
    | { readonly platform?: "ios"; readonly iosMajorVersion: number }
    | {
        readonly platform: "android";
        readonly androidApiLevel: number;
        readonly notificationPermissionGranted: boolean;
      }
  ),
): RelayDeviceRegistrationRequest {
  const pushAvailable = supportsAgentAwarenessPush();
  const liveActivitiesEnabled =
    pushAvailable &&
    input.preferences.liveActivitiesEnabled !== false &&
    (input.platform !== "android" ||
      (input.notificationPermissionGranted && Boolean(input.pushToken)));
  return {
    deviceId: input.deviceId,
    label: input.label,
    platform: input.platform ?? "ios",
    ...(input.platform === "android"
      ? { androidApiLevel: input.androidApiLevel }
      : { iosMajorVersion: input.iosMajorVersion }),
    appVersion: input.appVersion,
    ...(input.bundleId ? { bundleId: input.bundleId } : {}),
    ...(input.apsEnvironment ? { apsEnvironment: input.apsEnvironment } : {}),
    ...(input.pushToken ? { pushToken: input.pushToken } : {}),
    ...(input.pushToStartToken ? { pushToStartToken: input.pushToStartToken } : {}),
    preferences: {
      liveActivitiesEnabled,
      notificationsEnabled: pushAvailable && input.notificationsEnabled,
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
    },
  };
}

export const DEFAULT_SELF_HOSTED_RELAY_PUSH_PREFERENCES: SelfHostedRelayPushPreferences = {
  alerts: { enabled: true, approval: true, input: true, completion: true, failure: true },
  ongoingActivity: true,
  environments: { kind: "all" },
};

/** ActivityKit push-to-start, which self-hosted Live Activities rely on, needs iOS 18. */
export const SELF_HOSTED_LIVE_ACTIVITY_MIN_IOS = 18;

export type SelfHostedRelayNativePush =
  | {
      readonly platform: "ios";
      readonly bundleId: string | undefined;
      readonly apsEnvironment: "sandbox" | "production";
      readonly iosMajorVersion: number;
      readonly notificationPermissionGranted: boolean;
      readonly alertToken: string | null;
      readonly pushToStartToken: string | null;
    }
  | {
      readonly platform: "android";
      readonly appId: string | undefined;
      readonly apiLevel: number;
      readonly notificationPermissionGranted: boolean;
      readonly fcmToken: string | null;
    };

/**
 * The self-hosted `POST /devices` body. `push` is null on builds without native push (Personal
 * Team), which still register the device but never carry push fields.
 */
export function makeSelfHostedRelayDeviceRegistration(input: {
  readonly preferences: SelfHostedRelayPushPreferences | undefined;
  readonly push: SelfHostedRelayNativePush | null;
}): Pick<SelfHostedRelayRegisterDeviceInput, "preferences" | "push"> {
  const preferences = input.preferences ?? DEFAULT_SELF_HOSTED_RELAY_PUSH_PREFERENCES;
  const { enabled, ...alerts } = preferences.alerts;
  const push = input.push;
  const liveActivitiesSupported =
    push !== null &&
    (push.platform === "android"
      ? push.notificationPermissionGranted
      : push.iosMajorVersion >= SELF_HOSTED_LIVE_ACTIVITY_MIN_IOS);
  const registration = {
    preferences: {
      notificationsEnabled: push !== null && push.notificationPermissionGranted && enabled,
      liveActivitiesEnabled: liveActivitiesSupported && preferences.ongoingActivity,
      alerts,
      environments: preferences.environments,
    },
  };
  if (push === null) return registration;
  if (push.platform === "android") {
    if (!push.appId) return registration;
    return {
      ...registration,
      push: {
        platform: "android",
        appId: push.appId,
        apiLevel: push.apiLevel,
        notificationPermission: push.notificationPermissionGranted ? "granted" : "denied",
        ...(push.fcmToken ? { fcmToken: push.fcmToken } : {}),
      },
    };
  }
  if (!push.bundleId) return registration;
  return {
    ...registration,
    push: {
      platform: "ios",
      bundleId: push.bundleId,
      apsEnvironment: push.apsEnvironment,
      iosMajorVersion: push.iosMajorVersion,
      liveActivityProtocol: 1,
      ...(push.alertToken && push.notificationPermissionGranted
        ? { alertToken: push.alertToken }
        : {}),
      ...(push.pushToStartToken && push.iosMajorVersion >= SELF_HOSTED_LIVE_ACTIVITY_MIN_IOS
        ? { pushToStartToken: push.pushToStartToken }
        : {}),
    },
  };
}
