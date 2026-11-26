import * as Schema from "effect/Schema";

import { ExternalNotificationEvent } from "./externalNotifications.ts";
import { RelayAgentActivityAggregateState, RelayAgentActivityState } from "./relay.ts";
import { SelfHostedRelayEnrolledEnvironment } from "./selfHostedRelay.ts";

export const SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS = 256;
export const SELF_HOSTED_RELAY_ACTIVITY_LEASE_MS = 60_000;
export const SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS = 20_000;
export const SELF_HOSTED_RELAY_ACTIVITY_OCCURRENCE_FRESHNESS_MS = 120_000;

const strictStruct = <Fields extends Schema.Struct.Fields>(fields: Fields) => {
  const keys = new Set(Object.keys(fields));
  return Schema.Record(Schema.String, Schema.Unknown)
    .check(
      Schema.makeFilter((value) => Object.keys(value).every((key) => keys.has(key)), {
        expected: "an object containing only the declared fields",
      }),
    )
    .pipe(Schema.decodeTo(Schema.Struct(fields)));
};

const environmentId = SelfHostedRelayEnrolledEnvironment.fields.environmentId;
const epoch = Schema.String.check(Schema.isUUID());
const sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const activities = Schema.Array(RelayAgentActivityState).check(
  Schema.isMaxLength(SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS),
);
const threadIds = Schema.Array(RelayAgentActivityState.fields.threadId).check(
  Schema.isMaxLength(SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS),
);

/**
 * Environment -> relay frames on `POST /activity/publisher` (NDJSON). The first frame is a
 * snapshot with sequence 0; every later frame carries the same epoch and sequence + 1.
 */
export const SelfHostedRelayActivitySnapshotFrame = strictStruct({
  version: Schema.Literal(1),
  kind: Schema.Literal("snapshot"),
  environmentId,
  environmentName: Schema.String,
  epoch,
  sequence: Schema.Literal(0),
  activities,
});
export type SelfHostedRelayActivitySnapshotFrame = typeof SelfHostedRelayActivitySnapshotFrame.Type;

export const SelfHostedRelayActivityPublisherFrame = Schema.Union([
  strictStruct({
    version: Schema.Literal(1),
    kind: Schema.Literal("change"),
    epoch,
    sequence,
    upserts: activities,
    removes: threadIds,
  }),
  strictStruct({ version: Schema.Literal(1), kind: Schema.Literal("renew"), epoch, sequence }),
  strictStruct({
    version: Schema.Literal(1),
    kind: Schema.Literal("occurrence"),
    epoch,
    sequence,
    event: ExternalNotificationEvent,
  }),
]);
export type SelfHostedRelayActivityPublisherFrame =
  typeof SelfHostedRelayActivityPublisherFrame.Type;

/** Relay -> environment frames on the same stream. */
export const SelfHostedRelayActivityPublisherReply = Schema.Union([
  strictStruct({
    version: Schema.Literal(1),
    status: Schema.Literal("accepted"),
    generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  // Sent every SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS so the publisher can detect a half-open stream.
  strictStruct({ version: Schema.Literal(1), status: Schema.Literal("heartbeat") }),
  strictStruct({
    version: Schema.Literal(1),
    error: Schema.Literals([
      "invalid_request",
      "access_denied",
      "out_of_order",
      "superseded",
      "lease_expired",
      "frame_too_large",
      "internal_error",
    ]),
  }),
]);
export type SelfHostedRelayActivityPublisherReply =
  typeof SelfHostedRelayActivityPublisherReply.Type;

/** `GET /activity` for a device session with `activity.read`, filtered by its entitlement. */
export const SelfHostedRelayActivityView = strictStruct({
  version: Schema.Literal(1),
  generatedAt: Schema.String,
  environments: Schema.Array(
    strictStruct({
      environmentId,
      environmentName: Schema.String,
      connected: Schema.Boolean,
    }),
  ),
  aggregate: Schema.NullOr(RelayAgentActivityAggregateState),
});
export type SelfHostedRelayActivityView = typeof SelfHostedRelayActivityView.Type;
