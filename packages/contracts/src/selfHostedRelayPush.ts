import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  SelfHostedRelayDeviceId,
  type SelfHostedRelayDeviceRegistration,
  SelfHostedRelayEnvironmentScope,
} from "./selfHostedRelay.ts";

// The device push identity lives beside the registration it belongs to.
export {
  SelfHostedRelayAlertPreferences,
  SelfHostedRelayApsEnvironment,
  SelfHostedRelayDevicePush,
  SelfHostedRelayDevicePushView,
} from "./selfHostedRelay.ts";

/** Alerts derive only from live transitions whose `updatedAt` is this fresh. */
export const SELF_HOSTED_RELAY_PUSH_ALERT_FRESHNESS_MS = 120_000;
/** Every device's activity is recomputed at least this often. */
export const SELF_HOSTED_RELAY_PUSH_RECONCILE_MS = 15_000;
/** How long a retiring Live Activity generation waits for its update token. */
export const SELF_HOSTED_RELAY_PUSH_RETIRE_WINDOW_MS = 10 * 60 * 1_000;

const version = Schema.Literal(1);

/** Normalized per-device push preferences, derived from the device registration. */
export const SelfHostedRelayPushPreferences = Schema.Struct({
  alerts: Schema.Struct({
    enabled: Schema.Boolean,
    approval: Schema.Boolean,
    input: Schema.Boolean,
    completion: Schema.Boolean,
    failure: Schema.Boolean,
  }),
  ongoingActivity: Schema.Boolean,
  environments: SelfHostedRelayEnvironmentScope,
});
export type SelfHostedRelayPushPreferences = typeof SelfHostedRelayPushPreferences.Type;

export const selfHostedRelayPushPreferences = (
  preferences: SelfHostedRelayDeviceRegistration["preferences"],
): SelfHostedRelayPushPreferences => ({
  alerts: { enabled: preferences.notificationsEnabled, ...preferences.alerts },
  ongoingActivity: preferences.liveActivitiesEnabled,
  environments: preferences.environments,
});

/**
 * `POST /devices/:deviceId/live-activities`: an ActivityKit update token for the activity a
 * push-to-start created. `generation` is the activity's `generation` attribute.
 */
export const SelfHostedRelayRegisterLiveActivityInput = Schema.Struct({
  version,
  deviceId: SelfHostedRelayDeviceId,
  activityId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  generation: Schema.String.check(Schema.isUUID()),
  updateToken: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
});
export type SelfHostedRelayRegisterLiveActivityInput =
  typeof SelfHostedRelayRegisterLiveActivityInput.Type;

/** `end`: the generation is retired or unknown, so the app should end that activity locally. */
export const SelfHostedRelayRegisterLiveActivityResult = Schema.Struct({
  version,
  action: Schema.Literals(["keep", "end"]),
});
export type SelfHostedRelayRegisterLiveActivityResult =
  typeof SelfHostedRelayRegisterLiveActivityResult.Type;

export const SelfHostedRelayPushFailureReason = Schema.Literals([
  "unregistered",
  "bad_token",
  "payload_too_large",
  "auth",
  "rate_limited",
  "provider_error",
  "timeout",
]);
export type SelfHostedRelayPushFailureReason = typeof SelfHostedRelayPushFailureReason.Type;

export const SelfHostedRelayPushEvent = Schema.Literals([
  "alert",
  "la_start",
  "la_update",
  "la_end",
  "fcm",
]);
export type SelfHostedRelayPushEvent = typeof SelfHostedRelayPushEvent.Type;

export const SelfHostedRelayPushStatus = Schema.Struct({
  version,
  apns: Schema.Struct({ configured: Schema.Boolean }),
  fcm: Schema.Struct({ configured: Schema.Boolean }),
  activeGenerations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SelfHostedRelayPushStatus = typeof SelfHostedRelayPushStatus.Type;
