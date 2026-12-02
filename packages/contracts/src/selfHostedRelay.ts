import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SelfHostedRelayLifecycle } from "./selfHostedRelayBackup.ts";

const pathIdentifier = Schema.makeFilter(
  (value: string) => {
    if (value === "." || value === "..") return false;
    try {
      encodeURIComponent(value);
      return true;
    } catch {
      return false;
    }
  },
  { expected: "an encodable URL path identifier other than a dot segment" },
);
const relayEnvironmentId = EnvironmentId.check(Schema.isMaxLength(100), pathIdentifier);
const relayIdentifier = TrimmedNonEmptyString.check(Schema.isMaxLength(100), pathIdentifier);

export const SelfHostedRelayId = relayIdentifier.pipe(Schema.brand("SelfHostedRelayId"));
export type SelfHostedRelayId = typeof SelfHostedRelayId.Type;

export const SelfHostedRelayGrantId = relayIdentifier.pipe(Schema.brand("SelfHostedRelayGrantId"));
export type SelfHostedRelayGrantId = typeof SelfHostedRelayGrantId.Type;

export const SelfHostedRelayDeviceId = relayIdentifier.pipe(
  Schema.brand("SelfHostedRelayDeviceId"),
);
export type SelfHostedRelayDeviceId = typeof SelfHostedRelayDeviceId.Type;

const version = Schema.Literal(1);
const relayAudience = Schema.Struct({ kind: Schema.Literal("relay"), relayId: SelfHostedRelayId });
export const SelfHostedRelayAudience = Schema.Union([
  relayAudience,
  Schema.Struct({ kind: Schema.Literal("environment"), environmentId: relayEnvironmentId }),
]);
export type SelfHostedRelayAudience = typeof SelfHostedRelayAudience.Type;

export const SelfHostedRelayPermission = Schema.Literals([
  "access.manage",
  "access.delegate",
  "status.read",
  "discovery.read",
  "forward",
  "environment.publish",
  "environment.tunnel",
  "activity.read",
  "device.manageSelf",
  "device.manageEntitlement",
  "environment.enroll",
  "environment.revoke",
  "settings.write",
  "exposure.write",
  "backup.export",
  "backup.restore",
]);
export type SelfHostedRelayPermission = typeof SelfHostedRelayPermission.Type;

export const SelfHostedRelayEnvironmentScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("all") }),
  Schema.Struct({
    kind: Schema.Literal("selected"),
    environmentIds: Schema.Array(relayEnvironmentId),
  }),
]);
export type SelfHostedRelayEnvironmentScope = typeof SelfHostedRelayEnvironmentScope.Type;

export const SelfHostedRelayScope = Schema.Struct({
  permissions: Schema.Array(SelfHostedRelayPermission),
  environments: SelfHostedRelayEnvironmentScope,
});
export type SelfHostedRelayScope = typeof SelfHostedRelayScope.Type;

export const SelfHostedRelaySubject = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("operator") }),
  Schema.Struct({ kind: Schema.Literal("client") }),
  Schema.Struct({ kind: Schema.Literal("device"), deviceId: SelfHostedRelayDeviceId }),
  Schema.Struct({ kind: Schema.Literal("publisher"), environmentId: relayEnvironmentId }),
]);
export type SelfHostedRelaySubject = typeof SelfHostedRelaySubject.Type;

/** A name the issuer gives a pairing so administrators can tell grants apart. */
export const SelfHostedRelayGrantLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

export const SelfHostedRelayGrant = Schema.Struct({
  version,
  audience: relayAudience,
  grantId: SelfHostedRelayGrantId,
  subject: SelfHostedRelaySubject,
  scope: SelfHostedRelayScope,
  label: Schema.optionalKey(SelfHostedRelayGrantLabel),
  /** Epoch milliseconds; grants issued before labels existed omit it. */
  issuedAt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type SelfHostedRelayGrant = typeof SelfHostedRelayGrant.Type;

export const SelfHostedRelayPrincipal = Schema.Struct({
  kind: Schema.Literal("relay"),
  grant: SelfHostedRelayGrant,
});
export type SelfHostedRelayPrincipal = typeof SelfHostedRelayPrincipal.Type;

const expirationTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u),
  Schema.makeFilter(
    (value) => {
      const date = value.slice(0, 10);
      const midnight = Date.parse(`${date}T00:00:00Z`);
      return (
        Number.isFinite(Date.parse(value)) &&
        Number.isFinite(midnight) &&
        DateTime.formatIso(DateTime.makeUnsafe(midnight)).slice(0, 10) === date
      );
    },
    { expected: "an ISO 8601 timestamp with a valid calendar date and time zone" },
  ),
);

const credentialFields = {
  version,
  relayId: SelfHostedRelayId,
  credential: Schema.String.check(Schema.isMinLength(1)),
};

export const SelfHostedRelaySessionCredential = Schema.Struct({
  ...credentialFields,
  sessionId: SelfHostedRelayGrantId,
  /** The subject of a device pairing, so the device can register itself. */
  deviceId: Schema.optionalKey(SelfHostedRelayDeviceId),
});
export type SelfHostedRelaySessionCredential = typeof SelfHostedRelaySessionCredential.Type;

export const SelfHostedRelayPairingCredential = Schema.Struct({
  ...credentialFields,
  pairingId: SelfHostedRelayGrantId,
  expiresAt: expirationTimestamp,
  /** `formatSelfHostedRelayPairingLink` output when the relay has an https management origin. */
  link: Schema.optionalKey(Schema.String),
});
export type SelfHostedRelayPairingCredential = typeof SelfHostedRelayPairingCredential.Type;

export const SelfHostedRelayIssuePairingInput = Schema.Struct({
  version,
  subject: SelfHostedRelaySubject,
  scope: SelfHostedRelayScope,
  expiresAt: expirationTimestamp,
  delegation: Schema.optionalKey(Schema.Literal(true)),
  label: Schema.optionalKey(SelfHostedRelayGrantLabel),
});
export type SelfHostedRelayIssuePairingInput = typeof SelfHostedRelayIssuePairingInput.Type;

export const SelfHostedRelayRevokePairingInput = Schema.Struct({
  version,
  pairingId: SelfHostedRelayGrantId,
});
export type SelfHostedRelayRevokePairingInput = typeof SelfHostedRelayRevokePairingInput.Type;

export const SelfHostedRelayRevokeSessionInput = Schema.Struct({
  version,
  sessionId: SelfHostedRelayGrantId,
});
export type SelfHostedRelayRevokeSessionInput = typeof SelfHostedRelayRevokeSessionInput.Type;

export const SelfHostedRelayPairing = Schema.Struct({
  version,
  grant: SelfHostedRelayGrant,
  expiresAt: expirationTimestamp,
});
export type SelfHostedRelayPairing = typeof SelfHostedRelayPairing.Type;

export const SelfHostedRelayRevokeEnvironmentInput = Schema.Struct({
  version,
  environmentId: relayEnvironmentId,
});
export type SelfHostedRelayRevokeEnvironmentInput =
  typeof SelfHostedRelayRevokeEnvironmentInput.Type;

export const SelfHostedRelayEnrollEnvironmentInput = Schema.Struct({
  ...SelfHostedRelayRevokeEnvironmentInput.fields,
  name: TrimmedNonEmptyString,
});
export type SelfHostedRelayEnrollEnvironmentInput =
  typeof SelfHostedRelayEnrollEnvironmentInput.Type;

export const SelfHostedRelayEnrolledEnvironment = Schema.Struct({
  ...SelfHostedRelayEnrollEnvironmentInput.fields,
  relayId: SelfHostedRelayId,
  /** The owner turned off relay forwarding to this environment; enrollment keeps it. */
  forwardingDisabled: Schema.optionalKey(Schema.Literal(true)),
  /** The owner turned on anonymous guest-link forwarding to this environment on the relay. */
  guestAccessEnabled: Schema.optionalKey(Schema.Literal(true)),
});
export type SelfHostedRelayEnrolledEnvironment = typeof SelfHostedRelayEnrolledEnvironment.Type;

export const SelfHostedRelayRevokeDeviceInput = Schema.Struct({
  version,
  deviceId: SelfHostedRelayDeviceId,
});
export type SelfHostedRelayRevokeDeviceInput = typeof SelfHostedRelayRevokeDeviceInput.Type;

export const SelfHostedRelaySetDeviceEntitlementInput = Schema.Struct({
  ...SelfHostedRelayRevokeDeviceInput.fields,
  environments: SelfHostedRelayEnvironmentScope,
});
export type SelfHostedRelaySetDeviceEntitlementInput =
  typeof SelfHostedRelaySetDeviceEntitlementInput.Type;

export const SelfHostedRelayDeviceEntitlement = Schema.Struct({
  ...SelfHostedRelaySetDeviceEntitlementInput.fields,
  relayId: SelfHostedRelayId,
});
export type SelfHostedRelayDeviceEntitlement = typeof SelfHostedRelayDeviceEntitlement.Type;

const pushToken = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
const appIdentifier = TrimmedNonEmptyString.check(Schema.isMaxLength(255));

export const SelfHostedRelayApsEnvironment = Schema.Literals(["sandbox", "production"]);
export type SelfHostedRelayApsEnvironment = typeof SelfHostedRelayApsEnvironment.Type;

const iosPushFields = {
  platform: Schema.Literal("ios"),
  /** APNs topic; development-signed builds use sandbox tokens. */
  bundleId: appIdentifier,
  apsEnvironment: SelfHostedRelayApsEnvironment,
  iosMajorVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(16)),
  /** Live Activity attributes this build understands; 1 carries the `generation` attribute. */
  liveActivityProtocol: Schema.Literal(1),
};
const androidPushFields = {
  platform: Schema.Literal("android"),
  appId: appIdentifier,
  apiLevel: Schema.Int.check(Schema.isGreaterThanOrEqualTo(24)),
  notificationPermission: Schema.Literals(["granted", "denied"]),
};

/** Native push identity a device registers with `POST /devices`; tokens are write-only. */
export const SelfHostedRelayDevicePush = Schema.Union([
  Schema.Struct({
    ...iosPushFields,
    alertToken: Schema.optionalKey(pushToken),
    pushToStartToken: Schema.optionalKey(pushToken),
  }),
  Schema.Struct({ ...androidPushFields, fcmToken: Schema.optionalKey(pushToken) }),
]);
export type SelfHostedRelayDevicePush = typeof SelfHostedRelayDevicePush.Type;

/** What reads return for a registered push identity: token presence only. */
export const SelfHostedRelayDevicePushView = Schema.Union([
  Schema.Struct({
    ...iosPushFields,
    hasAlertToken: Schema.Boolean,
    hasPushToStartToken: Schema.Boolean,
  }),
  Schema.Struct({ ...androidPushFields, hasFcmToken: Schema.Boolean }),
]);
export type SelfHostedRelayDevicePushView = typeof SelfHostedRelayDevicePushView.Type;

export const SelfHostedRelayAlertPreferences = Schema.Struct({
  approval: Schema.Boolean,
  input: Schema.Boolean,
  completion: Schema.Boolean,
  failure: Schema.Boolean,
});
export type SelfHostedRelayAlertPreferences = typeof SelfHostedRelayAlertPreferences.Type;

// Registrations stored before push support decode with every alert on and no narrowing.
const SelfHostedRelayDevicePreferences = Schema.Struct({
  notificationsEnabled: Schema.Boolean,
  liveActivitiesEnabled: Schema.Boolean,
  alerts: SelfHostedRelayAlertPreferences.pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed({ approval: true, input: true, completion: true, failure: true }),
    ),
  ),
  /** Narrows, never widens, the administrator's entitlement for this device's pushes. */
  environments: SelfHostedRelayEnvironmentScope.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({ kind: "all" as const })),
  ),
});

export const SelfHostedRelayRegisterDeviceInput = Schema.Struct({
  ...SelfHostedRelayRevokeDeviceInput.fields,
  label: TrimmedNonEmptyString,
  preferences: SelfHostedRelayDevicePreferences,
  /** Absent keeps the stored push identity; present replaces it, so omitted tokens are cleared. */
  push: Schema.optionalKey(SelfHostedRelayDevicePush),
});
export type SelfHostedRelayRegisterDeviceInput = typeof SelfHostedRelayRegisterDeviceInput.Type;

export const SelfHostedRelayDeviceRegistration = Schema.Struct({
  ...SelfHostedRelayRevokeDeviceInput.fields,
  label: TrimmedNonEmptyString,
  preferences: SelfHostedRelayDevicePreferences,
  relayId: SelfHostedRelayId,
  push: Schema.optionalKey(SelfHostedRelayDevicePushView),
  /** Whether this relay's push configuration can deliver to the registered app identity. */
  pushDeliverable: Schema.optionalKey(Schema.Boolean),
});
export type SelfHostedRelayDeviceRegistration = typeof SelfHostedRelayDeviceRegistration.Type;

export const SelfHostedRelayRuntimeStatus = Schema.Struct({
  version,
  relayId: SelfHostedRelayId,
  state: Schema.Literals(["uninitialized", "ready"]),
  environments: Schema.Array(SelfHostedRelayEnrolledEnvironment),
  /** Present while a move or a disaster recovery restore shapes what this relay accepts. */
  lifecycle: Schema.optionalKey(SelfHostedRelayLifecycle),
});
export type SelfHostedRelayRuntimeStatus = typeof SelfHostedRelayRuntimeStatus.Type;

/**
 * A relay pairing as one pasteable link: `https://<management authority>/#relay=<relay id>&pairing=<credential>`.
 * The credential rides in the fragment so it never reaches a server log or referrer.
 */
export interface SelfHostedRelayPairingLink {
  readonly managementOrigin: string;
  readonly relayId: SelfHostedRelayId;
  readonly credential: string;
}

const PAIRING_LINK_KEYS = ["relay", "pairing"] as const;
const pairingLinkCredential = /^[!-+\x2d-\x7e]{1,512}$/u;
const isRelayId = Schema.is(SelfHostedRelayId);

export const formatSelfHostedRelayPairingLink = (link: SelfHostedRelayPairingLink): string =>
  `${new URL(link.managementOrigin).origin}/#${new URLSearchParams([
    ["relay", link.relayId],
    ["pairing", link.credential],
  ])}`;

/** Null unless the value is exactly one https pairing link. */
export const parseSelfHostedRelayPairingLink = (
  value: string,
): SelfHostedRelayPairingLink | null => {
  const url = URL.parse(value.trim());
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== ""
  ) {
    return null;
  }
  const params = new URLSearchParams(url.hash.slice(1));
  const keys = [...params.keys()];
  if (
    keys.length !== PAIRING_LINK_KEYS.length ||
    !PAIRING_LINK_KEYS.every((key) => keys.includes(key))
  ) {
    return null;
  }
  const relayId = params.get("relay");
  const credential = params.get("pairing");
  if (!isRelayId(relayId) || credential === null || !pairingLinkCredential.test(credential)) {
    return null;
  }
  return { managementOrigin: url.origin, relayId, credential };
};
