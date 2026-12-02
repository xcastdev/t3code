import * as Schema from "effect/Schema";

import { ExternalNotificationTestResult } from "./externalNotifications.ts";
import {
  parseSelfHostedRelayPairingLink,
  SelfHostedRelayDeviceId,
  SelfHostedRelayDeviceRegistration,
  SelfHostedRelayEnrolledEnvironment,
  SelfHostedRelayEnvironmentScope,
  SelfHostedRelayGrantId,
  SelfHostedRelayGrantLabel,
  SelfHostedRelayId,
  type SelfHostedRelayPairingLink,
  SelfHostedRelayPermission,
  SelfHostedRelayRuntimeStatus,
  SelfHostedRelayScope,
  SelfHostedRelaySubject,
} from "./selfHostedRelay.ts";
import { SelfHostedRelayArchivePassphrase } from "./selfHostedRelayBackup.ts";
import { SelfHostedRelayHookPolicy, SelfHostedRelayHookTarget } from "./selfHostedRelayHooks.ts";
import {
  SelfHostedRelayDiagnosticEntry,
  SelfHostedRelayExternalDestination,
} from "./selfHostedRelayNotifications.ts";
import { SelfHostedRelayPushStatus } from "./selfHostedRelayPush.ts";

const version = Schema.Literal(1);
const environmentId = SelfHostedRelayEnrolledEnvironment.fields.environmentId;

// Relay management API additions read through an environment's relay link.

/** A grant as administrators see it: never its pairing or session hashes. */
export const SelfHostedRelayGrantSummary = Schema.Struct({
  grantId: SelfHostedRelayGrantId,
  subject: SelfHostedRelaySubject,
  scope: SelfHostedRelayScope,
  label: Schema.optionalKey(SelfHostedRelayGrantLabel),
  issuedAt: Schema.optionalKey(Schema.Int),
  /** Lists hold live grants only; `pending` is an unredeemed, unexpired pairing. */
  state: Schema.Literals(["pending", "active"]),
  expiresAt: Schema.optionalKey(Schema.Int),
  /** The caller's own session grant. */
  self: Schema.Boolean,
});
export type SelfHostedRelayGrantSummary = typeof SelfHostedRelayGrantSummary.Type;

export const SelfHostedRelayGrantList = Schema.Struct({
  version,
  grants: Schema.Array(SelfHostedRelayGrantSummary),
});
export type SelfHostedRelayGrantList = typeof SelfHostedRelayGrantList.Type;

/** A device as administrators see it: its registration (token presence only) and entitlement. */
export const SelfHostedRelayDeviceSummary = Schema.Struct({
  deviceId: SelfHostedRelayDeviceId,
  registration: Schema.optionalKey(SelfHostedRelayDeviceRegistration),
  entitlement: Schema.optionalKey(SelfHostedRelayEnvironmentScope),
});
export type SelfHostedRelayDeviceSummary = typeof SelfHostedRelayDeviceSummary.Type;

export const SelfHostedRelayDeviceList = Schema.Struct({
  version,
  devices: Schema.Array(SelfHostedRelayDeviceSummary),
});
export type SelfHostedRelayDeviceList = typeof SelfHostedRelayDeviceList.Type;

export const SelfHostedRelayHookPolicyList = Schema.Struct({
  version,
  policies: Schema.Array(SelfHostedRelayHookPolicy),
});
export type SelfHostedRelayHookPolicyList = typeof SelfHostedRelayHookPolicyList.Type;

/** `PUT /environments/:environmentId/forwarding` (`exposure.write`). */
export const SelfHostedRelaySetForwardingInput = Schema.Struct({
  version,
  environmentId,
  enabled: Schema.Boolean,
});
export type SelfHostedRelaySetForwardingInput = typeof SelfHostedRelaySetForwardingInput.Type;

// Environment RPCs: Settings administers a relay through the environment's stored link.

/**
 * A relay link as pasted: the https pairing link, or an http one for a relay on this machine's
 * loopback interface. Null for anything else.
 */
export const parseSelfHostedRelayAdminLink = (value: string): SelfHostedRelayPairingLink | null => {
  const secure = parseSelfHostedRelayPairingLink(value);
  if (secure !== null) return secure;
  const url = URL.parse(value.trim());
  if (url === null || url.protocol !== "http:" || !isLoopbackHost(url.hostname)) return null;
  const parsed = parseSelfHostedRelayPairingLink(`https://relay.invalid/${url.hash}`);
  return parsed === null || url.pathname !== "/" || url.search !== "" || url.username !== ""
    ? null
    : { ...parsed, managementOrigin: url.origin };
};

export const isLoopbackHost = (hostname: string) =>
  hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";

export const SelfHostedRelayAdminErrorReason = Schema.Literals([
  "not_linked",
  "invalid_link",
  "unreachable",
  "invalid_credential",
  "access_denied",
  "invalid_request",
  "unavailable",
  "moving",
  "conflict",
  /** Some destination changes were saved before the relay refused the rest. */
  "partial",
  "storage",
]);
export type SelfHostedRelayAdminErrorReason = typeof SelfHostedRelayAdminErrorReason.Type;

export class SelfHostedRelayAdminError extends Schema.TaggedError<SelfHostedRelayAdminError>()(
  "SelfHostedRelayAdminError",
  { reason: SelfHostedRelayAdminErrorReason },
) {
  override get message() {
    return `Relay administration failed (${this.reason}).`;
  }
}

/** What the stored grant may do on the relay, so clients can show read-only states. */
export const SelfHostedRelayAdminGrant = Schema.Struct({
  grantId: SelfHostedRelayGrantId,
  subject: SelfHostedRelaySubject,
  scope: SelfHostedRelayScope,
});
export type SelfHostedRelayAdminGrant = typeof SelfHostedRelayAdminGrant.Type;

export const SelfHostedRelayAdminLink = Schema.Struct({
  managementOrigin: Schema.String,
  relayId: SelfHostedRelayId,
  /** The relay runs inside this environment's server. */
  embedded: Schema.Boolean,
  /** Null when the relay could not be asked; `health` says why. */
  grant: Schema.NullOr(SelfHostedRelayAdminGrant),
  health: Schema.Literals(["ok", "unreachable", "invalid_credential", "unavailable"]),
  status: Schema.NullOr(SelfHostedRelayRuntimeStatus),
  push: Schema.NullOr(SelfHostedRelayPushStatus),
  /**
   * The owner this environment bootstrapped for its own relay. Unlinking it is refused while
   * that relay runs here: the owner cannot be issued again without stopping the relay.
   */
  bootstrappedOwner: Schema.Boolean,
});
export type SelfHostedRelayAdminLink = typeof SelfHostedRelayAdminLink.Type;

export const SelfHostedRelayAdminOverview = Schema.Struct({
  /** This environment hosts an in-process relay. */
  embeddedRelay: Schema.Boolean,
  link: Schema.NullOr(SelfHostedRelayAdminLink),
});
export type SelfHostedRelayAdminOverview = typeof SelfHostedRelayAdminOverview.Type;

export const SelfHostedRelayAdminIssuePairingInput = Schema.Struct({
  subject: SelfHostedRelaySubject,
  permissions: Schema.Array(SelfHostedRelayPermission),
  environments: SelfHostedRelayEnvironmentScope,
  label: Schema.optionalKey(SelfHostedRelayGrantLabel),
  /** Minutes until an unredeemed pairing expires. */
  expiresInMinutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 60 })),
});
export type SelfHostedRelayAdminIssuePairingInput =
  typeof SelfHostedRelayAdminIssuePairingInput.Type;

export const SelfHostedRelayAdminIssuedPairing = Schema.Struct({
  pairingId: SelfHostedRelayGrantId,
  credential: Schema.String,
  expiresAt: Schema.String,
  /** A pasteable link when the relay has an address the recipient can open. */
  link: Schema.optionalKey(Schema.String),
});
export type SelfHostedRelayAdminIssuedPairing = typeof SelfHostedRelayAdminIssuedPairing.Type;

export const SelfHostedRelayAdminDiagnosticsInput = Schema.Struct({
  before: Schema.optionalKey(Schema.Int),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type SelfHostedRelayAdminDiagnosticsInput = typeof SelfHostedRelayAdminDiagnosticsInput.Type;

/** Relay writes that answer with nothing but success. */
export const SelfHostedRelayAdminUpdate = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("revokeGrant"),
    grantId: SelfHostedRelayGrantId,
    grant: Schema.Literals(["pairing", "session"]),
  }),
  Schema.Struct({ kind: Schema.Literal("setForwarding"), environmentId, enabled: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("setGuestAccess"), environmentId, enabled: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("revokeEnvironment"), environmentId }),
  Schema.Struct({
    kind: Schema.Literal("setDeviceEntitlement"),
    deviceId: SelfHostedRelayDeviceId,
    environments: SelfHostedRelayEnvironmentScope,
  }),
  Schema.Struct({ kind: Schema.Literal("revokeDevice"), deviceId: SelfHostedRelayDeviceId }),
  Schema.Struct({
    kind: Schema.Literal("setHookPolicy"),
    ...SelfHostedRelayHookTarget.fields,
    enabled: Schema.Boolean,
    holdEnabled: Schema.Boolean,
  }),
  /** Puts every listed destination, then deletes `deleted`; others' additions are untouched. */
  Schema.Struct({
    kind: Schema.Literal("saveDestinations"),
    destinations: Schema.Array(SelfHostedRelayExternalDestination),
    deleted: Schema.Array(SelfHostedRelayExternalDestination.fields.id),
  }),
]);
export type SelfHostedRelayAdminUpdate = typeof SelfHostedRelayAdminUpdate.Type;

/** Where a minted, single-use backup download streams from the environment's HTTP server. */
export const SELF_HOSTED_RELAY_ADMIN_BACKUP_ROUTE_PREFIX = "/api/relay-admin/backup";

/** Writes that hand out or remove relay authority need access authority here as well. */
export const SELF_HOSTED_RELAY_ADMIN_ACCESS_WRITES: ReadonlySet<string> = new Set([
  "link",
  "unlink",
  "issuePairing",
  "revokeGrant",
  "exportBackup",
]);

// One read and one write RPC: the WebSocket group is near the size its types can infer.

export const SelfHostedRelayAdminRead = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("overview") }),
  Schema.Struct({ kind: Schema.Literal("grants") }),
  Schema.Struct({ kind: Schema.Literal("devices") }),
  Schema.Struct({ kind: Schema.Literal("hookPolicies"), environmentId }),
  Schema.Struct({ kind: Schema.Literal("destinations") }),
  Schema.Struct({
    kind: Schema.Literal("diagnostics"),
    ...SelfHostedRelayAdminDiagnosticsInput.fields,
  }),
]);
export type SelfHostedRelayAdminRead = typeof SelfHostedRelayAdminRead.Type;

export const SelfHostedRelayAdminReadResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("overview"), overview: SelfHostedRelayAdminOverview }),
  Schema.Struct({
    kind: Schema.Literal("grants"),
    grants: SelfHostedRelayGrantList.fields.grants,
  }),
  Schema.Struct({
    kind: Schema.Literal("devices"),
    devices: SelfHostedRelayDeviceList.fields.devices,
  }),
  Schema.Struct({
    kind: Schema.Literal("hookPolicies"),
    policies: SelfHostedRelayHookPolicyList.fields.policies,
  }),
  Schema.Struct({
    kind: Schema.Literal("destinations"),
    destinations: Schema.Array(SelfHostedRelayExternalDestination),
  }),
  Schema.Struct({
    kind: Schema.Literal("diagnostics"),
    entries: Schema.Array(SelfHostedRelayDiagnosticEntry),
  }),
]);
export type SelfHostedRelayAdminReadResult = typeof SelfHostedRelayAdminReadResult.Type;

export const SelfHostedRelayAdminWrite = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("link"),
    pairingLink: Schema.String.check(Schema.isMaxLength(2048)),
  }),
  Schema.Struct({ kind: Schema.Literal("unlink") }),
  Schema.Struct({
    kind: Schema.Literal("issuePairing"),
    ...SelfHostedRelayAdminIssuePairingInput.fields,
  }),
  ...SelfHostedRelayAdminUpdate.members,
  /** Sends a sample event from `environmentId`, ignoring the destination's filters. */
  Schema.Struct({
    kind: Schema.Literal("testDestination"),
    destinationId: SelfHostedRelayExternalDestination.fields.id,
    environmentId,
  }),
  Schema.Struct({
    kind: Schema.Literal("exportBackup"),
    passphrase: SelfHostedRelayArchivePassphrase,
  }),
]);
export type SelfHostedRelayAdminWrite = typeof SelfHostedRelayAdminWrite.Type;

export const SelfHostedRelayAdminWriteResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("done") }),
  Schema.Struct({ kind: Schema.Literal("pairing"), pairing: SelfHostedRelayAdminIssuedPairing }),
  Schema.Struct({ kind: Schema.Literal("test"), result: ExternalNotificationTestResult }),
  /** A short-lived, single-use URL that streams the encrypted archive. */
  Schema.Struct({
    kind: Schema.Literal("export"),
    relativeUrl: Schema.String,
    expiresAt: Schema.Int,
  }),
]);
export type SelfHostedRelayAdminWriteResult = typeof SelfHostedRelayAdminWriteResult.Type;
