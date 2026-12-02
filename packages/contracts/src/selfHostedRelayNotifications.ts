import * as Schema from "effect/Schema";

import {
  ExternalNotificationDestinationId,
  ExternalNotificationFailureReason,
} from "./externalNotifications.ts";
import { ExternalNotificationDestination } from "./settings.ts";
import { SelfHostedRelayDeviceId, SelfHostedRelayEnrolledEnvironment } from "./selfHostedRelay.ts";
import { SelfHostedRelayPushEvent } from "./selfHostedRelayPush.ts";

export const SELF_HOSTED_RELAY_MAX_EXTERNAL_DESTINATIONS = 16;
export const SELF_HOSTED_RELAY_DIAGNOSTICS_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const SELF_HOSTED_RELAY_DIAGNOSTICS_MAX_ROWS = 10_000;

const version = Schema.Literal(1);
const environmentId = SelfHostedRelayEnrolledEnvironment.fields.environmentId;

/** Which enrolled environments' live occurrences a relay destination receives. */
export const SelfHostedRelayDestinationEnvironments = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("all") }),
  Schema.Struct({
    kind: Schema.Literal("selected"),
    environmentIds: Schema.Array(environmentId).check(Schema.isMinLength(1)),
  }),
]);
export type SelfHostedRelayDestinationEnvironments =
  typeof SelfHostedRelayDestinationEnvironments.Type;

/**
 * A relay-owned external destination. `webhookUrl` and `signingKey` are write-only: reads return
 * `SECRET_REDACTED` for a stored value; writing the marker keeps it, and an empty or absent value
 * clears it.
 */
export const SelfHostedRelayExternalDestination = Schema.Struct({
  ...ExternalNotificationDestination.fields,
  environments: SelfHostedRelayDestinationEnvironments,
});
export type SelfHostedRelayExternalDestination = typeof SelfHostedRelayExternalDestination.Type;

export const SelfHostedRelayExternalDestinationList = Schema.Struct({
  version,
  destinations: Schema.Array(SelfHostedRelayExternalDestination).check(
    Schema.isMaxLength(SELF_HOSTED_RELAY_MAX_EXTERNAL_DESTINATIONS),
  ),
});
export type SelfHostedRelayExternalDestinationList =
  typeof SelfHostedRelayExternalDestinationList.Type;

export const SelfHostedRelayPutExternalDestinationInput = Schema.Struct({
  version,
  destination: SelfHostedRelayExternalDestination,
});
export type SelfHostedRelayPutExternalDestinationInput =
  typeof SelfHostedRelayPutExternalDestinationInput.Type;

export const SelfHostedRelayExternalDestinationTarget = Schema.Struct({
  version,
  destinationId: ExternalNotificationDestinationId,
});

/** Sends a sample event from a selected enrolled environment, ignoring enabled and event filters. */
export const SelfHostedRelayTestExternalDestinationInput = Schema.Struct({
  version,
  environmentId,
});
export type SelfHostedRelayTestExternalDestinationInput =
  typeof SelfHostedRelayTestExternalDestinationInput.Type;

/** Every diagnostics kind lives here; push delivery adds its kinds to this list. */
export const SelfHostedRelayDiagnosticKind = Schema.Literals([
  "publisher.accepted",
  "publisher.superseded",
  "publisher.lease_expired",
  "publisher.revoked",
  "publisher.out_of_order",
  "occurrence.dropped",
  "change.dropped",
  "external.delivered",
  "external.failed",
  "external.uncertain",
  "external.test.delivered",
  "external.test.failed",
  "push.accepted",
  "push.uncertain",
  "push.failed",
  "push.dropped_stale_access",
  "push.token_invalidated",
  // The relay's push config does not cover the device's app; written once per registration.
  "push.unsupported",
  // A paired device uploaded crash reports; the reports themselves stay in their own table.
  "crash_report.received",
]);
export type SelfHostedRelayDiagnosticKind = typeof SelfHostedRelayDiagnosticKind.Type;

export const SelfHostedRelayDiagnosticReason = Schema.Literals([
  ...ExternalNotificationFailureReason.literals,
  "stale",
  "generation",
  "overflow",
  // Push reasons; `timeout` is already listed.
  "unregistered",
  "bad_token",
  "payload_too_large",
  "auth",
  "rate_limited",
  "provider_error",
]);
export type SelfHostedRelayDiagnosticReason = typeof SelfHostedRelayDiagnosticReason.Type;

/** Redacted history: identifiers and reason codes only, never titles, bodies, URLs or secrets. */
export const SelfHostedRelayDiagnosticEntry = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  at: Schema.String,
  kind: SelfHostedRelayDiagnosticKind,
  environmentId: Schema.optionalKey(environmentId),
  destinationId: Schema.optionalKey(ExternalNotificationDestinationId),
  reason: Schema.optionalKey(SelfHostedRelayDiagnosticReason),
  deviceId: Schema.optionalKey(SelfHostedRelayDeviceId),
  pushEvent: Schema.optionalKey(SelfHostedRelayPushEvent),
});
export type SelfHostedRelayDiagnosticEntry = typeof SelfHostedRelayDiagnosticEntry.Type;

export const SelfHostedRelayDiagnosticsQuery = Schema.Struct({
  /** Return entries older than this id, for paging back through history. */
  before: Schema.optionalKey(Schema.NumberFromString.check(Schema.isInt())),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 500 })),
  ),
});
export type SelfHostedRelayDiagnosticsQuery = typeof SelfHostedRelayDiagnosticsQuery.Type;

export const SelfHostedRelayDiagnostics = Schema.Struct({
  version,
  entries: Schema.Array(SelfHostedRelayDiagnosticEntry),
});
export type SelfHostedRelayDiagnostics = typeof SelfHostedRelayDiagnostics.Type;
