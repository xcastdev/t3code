import * as Schema from "effect/Schema";

import { SelfHostedRelayDeviceId } from "./selfHostedRelay.ts";

/** Request body cap for `POST /devices/:deviceId/crash-reports`. */
export const SELF_HOSTED_RELAY_CRASH_REPORT_MAX_BODY_BYTES = 256 * 1024;
export const SELF_HOSTED_RELAY_CRASH_REPORTS_PER_REQUEST = 10;
/** New reports one device may store per rolling hour. */
export const SELF_HOSTED_RELAY_CRASH_REPORTS_PER_HOUR = 30;
export const SELF_HOSTED_RELAY_CRASH_REPORTS_MAX_ROWS = 200;
/** Stored reports kept per device, so one device cannot evict the others. */
export const SELF_HOSTED_RELAY_CRASH_REPORTS_MAX_ROWS_PER_DEVICE = 50;
export const SELF_HOSTED_RELAY_CRASH_REPORTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export const SELF_HOSTED_RELAY_CRASH_REPORT_LIMITS = {
  name: 256,
  message: 4_096,
  stack: 16_384,
  componentStack: 8_192,
} as const;

const version = Schema.Literal(1);
const bounded = (maxLength: number) => Schema.String.check(Schema.isMaxLength(maxLength));
const label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

export const SelfHostedRelayCrashReportKind = Schema.Literals([
  "fatal",
  "error",
  "unhandled_rejection",
  "render",
]);
export type SelfHostedRelayCrashReportKind = typeof SelfHostedRelayCrashReportKind.Type;

/** One JavaScript error from the mobile app. Stacks are unsymbolicated bundle frames. */
export const SelfHostedRelayCrashReport = Schema.Struct({
  /** Chosen by the device so a retried upload stores the report once. */
  id: Schema.String.check(Schema.isUUID()),
  occurredAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  kind: SelfHostedRelayCrashReportKind,
  name: bounded(SELF_HOSTED_RELAY_CRASH_REPORT_LIMITS.name),
  message: bounded(SELF_HOSTED_RELAY_CRASH_REPORT_LIMITS.message),
  stack: Schema.optionalKey(bounded(SELF_HOSTED_RELAY_CRASH_REPORT_LIMITS.stack)),
  componentStack: Schema.optionalKey(bounded(SELF_HOSTED_RELAY_CRASH_REPORT_LIMITS.componentStack)),
  app: Schema.Struct({
    platform: Schema.Literals(["ios", "android"]),
    osVersion: label,
    appVersion: label,
    buildNumber: Schema.optionalKey(label),
    updateId: Schema.optionalKey(label),
  }),
});
export type SelfHostedRelayCrashReport = typeof SelfHostedRelayCrashReport.Type;

/** `POST /devices/:deviceId/crash-reports`, authorized by that device's own credential. */
export const SelfHostedRelayCrashReportBatch = Schema.Struct({
  version,
  deviceId: SelfHostedRelayDeviceId,
  reports: Schema.Array(SelfHostedRelayCrashReport).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SELF_HOSTED_RELAY_CRASH_REPORTS_PER_REQUEST),
  ),
});
export type SelfHostedRelayCrashReportBatch = typeof SelfHostedRelayCrashReportBatch.Type;

/** `accepted` counts reports stored by this request; retried ids are already stored. */
export const SelfHostedRelayCrashReportResult = Schema.Struct({
  version,
  accepted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SelfHostedRelayCrashReportResult = typeof SelfHostedRelayCrashReportResult.Type;
