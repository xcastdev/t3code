// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate opaque relay secrets and hash them at the Node credential boundary.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts";
import {
  SelfHostedRelayDeviceEntitlement,
  type SelfHostedRelayDeviceId,
  SelfHostedRelayDevicePush,
  type SelfHostedRelayDevicePushView,
  SelfHostedRelayDeviceRegistration,
  SelfHostedRelayEnrolledEnvironment,
  SelfHostedRelayEnrollEnvironmentInput,
  type SelfHostedRelayEnvironmentScope,
  SelfHostedRelayGrant,
  SelfHostedRelayGrantId,
  type SelfHostedRelayId,
  SelfHostedRelayIssuePairingInput,
  type SelfHostedRelayPairingCredential,
  SelfHostedRelayPermission,
  type SelfHostedRelayPrincipal,
  SelfHostedRelayRegisterDeviceInput,
  type SelfHostedRelayRuntimeStatus,
  type SelfHostedRelaySessionCredential,
  SelfHostedRelaySetDeviceEntitlementInput,
} from "@t3tools/contracts/selfHostedRelay";
import type {
  SelfHostedRelayDeviceSummary,
  SelfHostedRelayGrantSummary,
} from "@t3tools/contracts/selfHostedRelayAdmin";
import {
  SelfHostedRelayRegisterLiveActivityInput,
  type SelfHostedRelayRegisterLiveActivityResult,
} from "@t3tools/contracts/selfHostedRelayPush";
import {
  SelfHostedRelayHookTarget as RelayHookTarget,
  SelfHostedRelayHookPolicy as RelayHookPolicy,
} from "@t3tools/contracts/selfHostedRelayHooks";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import type { Fragment } from "effect/sql/Statement";

import { allowsRelayAccess, coversEnvironments, type RelayAccessOperation } from "./RelayAccess.ts";
import { holdWindowMs } from "./RelayHookStore.ts";
import * as Store from "./RelayStore.ts";

export { RelayStorageError } from "./RelayStore.ts";

export class RelayAuthenticationError extends Schema.TaggedError<RelayAuthenticationError>()(
  "RelayAuthenticationError",
  {},
) {
  override get message() {
    return "Invalid, expired, or revoked relay credential.";
  }
}

export class RelayAccessDeniedError extends Schema.TaggedError<RelayAccessDeniedError>()(
  "RelayAccessDeniedError",
  {},
) {
  override get message() {
    return "The relay grant does not authorize this operation.";
  }
}

export class RelayRuntimeStateError extends Schema.TaggedError<RelayRuntimeStateError>()(
  "RelayRuntimeStateError",
  { reason: Schema.Literals(["already-initialized", "uninitialized", "unavailable"]) },
) {
  override get message() {
    return `Relay operation unavailable (${this.reason}).`;
  }
}

export class RelayInputError extends Schema.TaggedError<RelayInputError>()("RelayInputError", {}) {
  override get message() {
    return "Invalid relay operation input.";
  }
}

type OperationError =
  | RelayAuthenticationError
  | RelayAccessDeniedError
  | RelayRuntimeStateError
  | RelayInputError
  | Store.RelayStorageError;

type LiveOperation = {
  readonly kind: "forward" | "environment.publish" | "environment.tunnel";
  readonly environmentId: EnvironmentId;
};

type LocalStatus = Pick<
  SelfHostedRelayRuntimeStatus,
  "version" | "relayId" | "state" | "lifecycle"
> & {
  readonly schemaVersion: Store.RelayStore["Service"]["schemaVersion"];
  readonly storage: Store.RelayStore["Service"]["writerSettings"];
};

/** A registered device as push delivery sees it, read in the same transaction as the epoch. */
export interface RelayPushTarget {
  readonly deviceId: SelfHostedRelayDeviceId;
  readonly registration: SelfHostedRelayDeviceRegistration;
  /** Entitlement ∩ the device's live grant scopes ∩ enrolled environments ∩ its preference. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly push: SelfHostedRelayDevicePush | null;
}

export interface RelayPushTargets {
  readonly epoch: number;
  readonly targets: ReadonlyArray<RelayPushTarget>;
}

const isHookPolicy = Schema.is(RelayHookPolicy);
const isHookTarget = Schema.is(RelayHookTarget);

export class RelayRuntime extends Context.Service<
  RelayRuntime,
  {
    readonly localStatus: () => Effect.Effect<LocalStatus, OperationError>;
    readonly bootstrapOwner: () => Effect.Effect<SelfHostedRelaySessionCredential, OperationError>;
    readonly recoverOwner: () => Effect.Effect<SelfHostedRelaySessionCredential, OperationError>;
    readonly authenticate: (
      credential: string,
    ) => Effect.Effect<SelfHostedRelayPrincipal, OperationError>;
    /** The session's principal when its grant allows every listed operation. */
    readonly authorize: (
      credential: string,
      operations: ReadonlyArray<RelayAccessOperation>,
    ) => Effect.Effect<SelfHostedRelayPrincipal, OperationError>;
    readonly status: (
      credential: string,
      environmentId?: EnvironmentId,
    ) => Effect.Effect<SelfHostedRelayRuntimeStatus, OperationError>;
    readonly issuePairing: (
      credential: string,
      input: SelfHostedRelayIssuePairingInput,
    ) => Effect.Effect<SelfHostedRelayPairingCredential, OperationError>;
    readonly redeemPairing: (
      credential: string,
    ) => Effect.Effect<SelfHostedRelaySessionCredential, OperationError>;
    readonly revokePairing: (
      credential: string,
      pairingId: SelfHostedRelayGrantId,
    ) => Effect.Effect<void, OperationError>;
    readonly revokeSession: (
      credential: string,
      sessionId: SelfHostedRelayGrantId,
    ) => Effect.Effect<void, OperationError>;
    readonly discoverEnvironments: (
      credential: string,
      environmentId?: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<SelfHostedRelayEnrolledEnvironment>, OperationError>;
    /** Enrolled environments whose activity this device session may read, per its entitlement. */
    readonly activityEnvironments: (
      credential: string,
    ) => Effect.Effect<ReadonlyArray<SelfHostedRelayEnrolledEnvironment>, OperationError>;
    readonly enrollEnvironment: (
      credential: string,
      input: SelfHostedRelayEnrollEnvironmentInput,
    ) => Effect.Effect<SelfHostedRelayEnrolledEnvironment, OperationError>;
    readonly revokeEnvironment: (
      credential: string,
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, OperationError>;
    /** Also stores the device's push identity; a token another device held moves to this one. */
    readonly registerDevice: (
      credential: string,
      input: typeof SelfHostedRelayRegisterDeviceInput.Encoded,
    ) => Effect.Effect<SelfHostedRelayDeviceRegistration, OperationError>;
    /** Stores an ActivityKit update token on its own generation, or says to end that activity. */
    readonly registerLiveActivity: (
      credential: string,
      input: SelfHostedRelayRegisterLiveActivityInput,
    ) => Effect.Effect<SelfHostedRelayRegisterLiveActivityResult, OperationError>;
    /** Every registered device with its effective push environments and the current access epoch. */
    readonly pushTargets: () => Effect.Effect<RelayPushTargets, OperationError>;
    /**
     * Runs `start` (which must only fork the provider send) under the access gate if no access
     * change committed since `epoch`; `Option.none()` means the caller must recompute.
     */
    readonly pushHandoff: <A, E, R>(
      epoch: number,
      start: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E | RelayRuntimeStateError, R>;
    /** Emits the new epoch after each committed access, registration or token change. */
    readonly accessChanges: Stream.Stream<number>;
    readonly getDeviceRegistration: (
      credential: string,
      deviceId: SelfHostedRelayDeviceId,
    ) => Effect.Effect<SelfHostedRelayDeviceRegistration, OperationError>;
    readonly setDeviceEntitlement: (
      credential: string,
      input: SelfHostedRelaySetDeviceEntitlementInput,
    ) => Effect.Effect<SelfHostedRelayDeviceEntitlement, OperationError>;
    readonly revokeDevice: (
      credential: string,
      deviceId: SelfHostedRelayDeviceId,
    ) => Effect.Effect<void, OperationError>;
    readonly setHookPolicy: (
      credential: string,
      input: RelayHookPolicy,
    ) => Effect.Effect<RelayHookPolicy, OperationError>;
    readonly getHookPolicy: (
      credential: string,
      input: RelayHookTarget,
    ) => Effect.Effect<RelayHookPolicy | null, OperationError>;
    /** The caller's grant and every grant issued beneath it this generation, without secrets. */
    readonly listGrants: (
      credential: string,
    ) => Effect.Effect<ReadonlyArray<SelfHostedRelayGrantSummary>, OperationError>;
    /** Devices whose entitlement the caller's grant covers; push tokens appear as presence only. */
    readonly listDevices: (
      credential: string,
    ) => Effect.Effect<ReadonlyArray<SelfHostedRelayDeviceSummary>, OperationError>;
    readonly listHookPolicies: (
      credential: string,
      environmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<RelayHookPolicy>, OperationError>;
    /** Turning forwarding off refuses new forwarded streams and closes the environment's live ones. */
    readonly setForwarding: (
      credential: string,
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<void, OperationError>;
    /** Turning guest access on lets anonymous guest-link requests forward to this environment; turning it off closes live guest streams. */
    readonly setGuestAccess: (
      credential: string,
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<void, OperationError>;
    readonly authorizeHook: (input: RelayHookTarget) => Effect.Effect<
      {
        readonly holdEnabled: boolean;
        readonly revision: string;
        readonly signal: AbortSignal;
      } | null,
      OperationError,
      Scope.Scope
    >;
    readonly authorizeLive: (
      credential: string,
      operation: LiveOperation,
    ) => Effect.Effect<AbortSignal, OperationError, Scope.Scope>;
    /**
     * Admits an anonymous guest-link exchange to an enrolled environment while its forwarding and
     * guest access are on. The environment checks the guest credential.
     */
    readonly authorizeGuest: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<AbortSignal, OperationError, Scope.Scope>;
    /**
     * Admits a public MCP or OAuth exchange to an enrolled environment while its forwarding is on.
     * The environment checks the OAuth credential or approval code.
     */
    readonly authorizePublicMcp: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<AbortSignal, OperationError, Scope.Scope>;
  }
>()("@t3tools/relay-core/RelayRuntime") {}

const hash = (credential: string) =>
  NodeCrypto.createHash("sha256").update(credential).digest("hex");
const credentialPrefix = (
  kind: "session" | "pairing",
  relayId: SelfHostedRelayId,
  generation: number,
) => `t3-${kind}-1.${relayId}.${generation}.`;
const createCredential = (
  kind: "session" | "pairing",
  relayId: SelfHostedRelayId,
  generation: number,
) => credentialPrefix(kind, relayId, generation) + NodeCrypto.randomBytes(32).toString("base64url");

const encodeGrant = Schema.encodeEffect(Schema.fromJsonString(SelfHostedRelayGrant));
const encodeEnvironment = Schema.encodeEffect(
  Schema.fromJsonString(SelfHostedRelayEnrolledEnvironment),
);
const encodeDeviceRegistration = Schema.encodeEffect(
  Schema.fromJsonString(SelfHostedRelayDeviceRegistration),
);
const encodeDeviceEntitlement = Schema.encodeEffect(
  Schema.fromJsonString(SelfHostedRelayDeviceEntitlement),
);

const decodedGrant = Schema.decodeUnknownEffect(Schema.fromJsonString(SelfHostedRelayGrant));
const decodedEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SelfHostedRelayEnrolledEnvironment),
);
const decodedDeviceRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SelfHostedRelayDeviceRegistration),
);
const decodedDeviceEntitlement = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SelfHostedRelayDeviceEntitlement),
);
const isPairingInput = Schema.is(SelfHostedRelayIssuePairingInput);
const isEnrollmentInput = Schema.is(SelfHostedRelayEnrollEnvironmentInput);
const decodeRegistrationInput = Schema.decodeUnknownEffect(SelfHostedRelayRegisterDeviceInput);
const decodeLiveActivityInput = Schema.decodeUnknownEffect(
  SelfHostedRelayRegisterLiveActivityInput,
);
const decodedDevicePush = Schema.decodeUnknownEffect(SelfHostedRelayDevicePush);
const decodedPushDetails = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodePushDetails = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isEntitlementInput = Schema.is(SelfHostedRelaySetDeviceEntitlementInput);

const emptyEnvironmentScope = { kind: "selected", environmentIds: [] } as const;

interface GrantRow {
  readonly grant_id: string;
  readonly parent_grant_id: string | null;
  readonly generation: number;
  readonly subject_kind: string;
  readonly subject_id: string | null;
  readonly grant_json: string;
  readonly pairing_hash: string | null;
  readonly expires_at: number | null;
  readonly session_hash: string | null;
  readonly revoked: number;
}

interface EnvironmentRow {
  readonly environment_id: EnvironmentId;
  readonly record_json: string;
}

interface LiveStream {
  readonly grantId: SelfHostedRelayGrantId | null;
  readonly environmentId: EnvironmentId;
  readonly kind: LiveOperation["kind"];
  readonly guest?: boolean;
}

interface DeviceRow {
  readonly device_id: SelfHostedRelayDeviceId;
  readonly binding_grant_id: string | null;
  readonly registration_json: string | null;
  readonly entitlement_json: string | null;
}

interface DevicePushRow {
  readonly device_id: SelfHostedRelayDeviceId;
  readonly details_json: string;
  readonly alert_token: string | null;
  readonly push_to_start_token: string | null;
  readonly fcm_token: string | null;
}

interface PushActivityRow {
  readonly generation_id: string;
  readonly device_id: string;
  readonly status: "starting" | "active" | "retiring";
  readonly retire_until: number | null;
}

const splitPush = (push: SelfHostedRelayDevicePush) => {
  if (push.platform === "ios") {
    const { alertToken, pushToStartToken, ...details } = push;
    return {
      details,
      tokens: {
        alert_token: alertToken ?? null,
        push_to_start_token: pushToStartToken ?? null,
        fcm_token: null,
      },
    };
  }
  const { fcmToken, ...details } = push;
  return {
    details,
    tokens: { alert_token: null, push_to_start_token: null, fcm_token: fcmToken ?? null },
  };
};

const pushView = (push: SelfHostedRelayDevicePush): SelfHostedRelayDevicePushView => {
  if (push.platform === "ios") {
    const { alertToken, pushToStartToken, ...details } = push;
    return {
      ...details,
      hasAlertToken: alertToken !== undefined,
      hasPushToStartToken: pushToStartToken !== undefined,
    };
  }
  const { fcmToken, ...details } = push;
  return { ...details, hasFcmToken: fcmToken !== undefined };
};

const subjectId = (subject: SelfHostedRelayGrant["subject"]) => {
  switch (subject.kind) {
    case "device":
      return subject.deviceId;
    case "publisher":
      return subject.environmentId;
    default:
      return null;
  }
};

const invalidState = () => new Store.RelayStorageError({ reason: "invalid-state" });

type RelayRuntimeOptions = {
  readonly homeDirectory: string;
  /** Opens a home restored inactive so the owner session can activate it. */
  readonly recovery?: boolean;
  readonly beforeEnvironmentRevoke?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, Store.RelayStorageError>;
};

const make = Effect.fn("RelayRuntime.make")(function* ({
  beforeEnvironmentRevoke,
  recovery,
}: RelayRuntimeOptions) {
  const store = yield* Store.RelayStore;
  const { sql, relayId, schemaVersion, writerSettings } = store;
  const initialLifecycle = yield* store.lifecycle;
  if (initialLifecycle?.state === "finalized") {
    return yield* new Store.RelayStorageError({ reason: "moved" });
  }
  if (initialLifecycle?.state === "inactive" && !recovery) {
    return yield* new Store.RelayStorageError({ reason: "recovery-pending" });
  }
  const lifecycleView = Effect.map(store.lifecycle, (lifecycle) =>
    lifecycle === null
      ? {}
      : {
          lifecycle: {
            state: lifecycle.state,
            ...(lifecycle.moveNonce === null ? {} : { moveNonce: lifecycle.moveNonce }),
          },
        },
  );
  const failIfFrozen = Effect.flatMap(store.isFrozen, (frozen) =>
    frozen ? Effect.fail(new Store.RelayStorageError({ reason: "moving" })) : Effect.void,
  );
  const gate = yield* Semaphore.make(1);
  // In memory: a restart starts a new epoch space, and push throttle state restarts with it.
  let accessEpoch = 0;
  const accessPubSub = yield* PubSub.sliding<number>(1);
  yield* Effect.addFinalizer(() => PubSub.shutdown(accessPubSub));
  const bumpAccess = () => {
    accessEpoch += 1;
    PubSub.publishUnsafe(accessPubSub, accessEpoch);
  };
  const streams = new Map<AbortController, LiveStream>();
  const hookStreams = new Map<AbortController, RelayHookTarget>();
  const abortHooks = (matches: (target: RelayHookTarget) => boolean) => {
    for (const [controller, target] of hookStreams) {
      if (matches(target)) {
        hookStreams.delete(controller);
        controller.abort();
      }
    }
  };
  let closed = false;

  const abortStreams = (matches: (stream: LiveStream) => boolean) => {
    for (const [controller, stream] of streams) {
      if (matches(stream)) {
        streams.delete(controller);
        controller.abort();
      }
    }
  };

  const close = Effect.sync(() => {
    closed = true;
    abortStreams(() => true);
    abortHooks(() => true);
  });
  yield* Effect.addFinalizer(() => close);

  const generation = Effect.gen(function* () {
    const [row] = yield* sql<{
      generation: number;
    }>`SELECT generation FROM relay_identity WHERE singleton = 1`;
    if (!row || !Number.isSafeInteger(row.generation) || row.generation < 0) {
      return yield* invalidState();
    }
    return row.generation;
  });

  const checkCredential = Effect.fn("RelayRuntime.checkCredential")(function* (
    token: string,
    kind: "session" | "pairing",
  ) {
    const current = yield* generation;
    const prefix = credentialPrefix(kind, relayId, current);
    if (!token.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/u.test(token.slice(prefix.length))) {
      return yield* new RelayAuthenticationError();
    }
    return { current, digest: hash(token) };
  });

  const decodeGrant = Effect.fn("RelayRuntime.decodeGrant")(function* (row: GrantRow) {
    const grant = yield* decodedGrant(row.grant_json).pipe(
      Effect.mapError((cause) => new Store.RelayStorageError({ reason: "invalid-state", cause })),
    );
    if (
      grant.audience.relayId !== relayId ||
      grant.grantId !== row.grant_id ||
      grant.subject.kind !== row.subject_kind ||
      subjectId(grant.subject) !== row.subject_id
    ) {
      return yield* invalidState();
    }
    return grant;
  });

  const principalFor = Effect.fn("RelayRuntime.principalFor")(function* (credential: string) {
    const { current, digest } = yield* checkCredential(credential, "session");
    const [row] = yield* sql<GrantRow>`
      SELECT * FROM relay_grants
      WHERE session_hash = ${digest} AND generation = ${current} AND revoked = 0
    `;
    if (!row) return yield* new RelayAuthenticationError();
    const grant = yield* decodeGrant(row);
    return { kind: "relay", grant } satisfies SelfHostedRelayPrincipal;
  });

  const requireAccess = (principal: SelfHostedRelayPrincipal, operation: RelayAccessOperation) =>
    allowsRelayAccess(relayId, principal, operation)
      ? Effect.void
      : Effect.fail(new RelayAccessDeniedError());

  const transaction = <A, E extends OperationError, R>(
    body: Effect.Effect<A, E | SqlError, R>,
    afterCommit?: (result: A) => void,
  ) =>
    Effect.flatMap(Effect.serviceOption(sql.transactionService), (outer) =>
      Option.isSome(outer)
        ? Effect.fail(new RelayRuntimeStateError({ reason: "unavailable" }))
        : Effect.void,
    ).pipe(
      Effect.andThen(
        gate.withPermits(1)(
          Effect.uninterruptible(
            Effect.suspend((): Effect.Effect<A, E | SqlError | RelayRuntimeStateError, R> =>
              closed
                ? Effect.fail(new RelayRuntimeStateError({ reason: "unavailable" }))
                : sql.withTransaction(
                    Effect.suspend(
                      (): Effect.Effect<A, E | SqlError | RelayRuntimeStateError, R> =>
                        closed
                          ? Effect.fail(new RelayRuntimeStateError({ reason: "unavailable" }))
                          : body,
                    ),
                  ),
            ).pipe(
              Effect.mapError((error) => (isSqlError(error) ? Store.storageError(error) : error)),
              Effect.tap((result) => Effect.sync(() => afterCommit?.(result))),
              Effect.tapCause((cause) =>
                Cause.hasDies(cause) ||
                cause.reasons.some(
                  (reason) =>
                    Cause.isFailReason(reason) &&
                    reason.error._tag === "RelayStorageError" &&
                    reason.error.reason !== "moving",
                )
                  ? close
                  : Effect.void,
              ),
            ),
          ),
        ),
      ),
    );

  const insertGrant = Effect.fn("RelayRuntime.insertGrant")(function* (
    grant: SelfHostedRelayGrant,
    current: number,
    issuerId: SelfHostedRelayGrantId | null,
    pairingHash: string | null,
    expiresAt: number | null,
    sessionHash: string | null,
  ) {
    yield* sql`
      INSERT INTO relay_grants (
        grant_id, parent_grant_id, generation, subject_kind, subject_id, grant_json,
        pairing_hash, expires_at, session_hash
      ) VALUES (
        ${grant.grantId}, ${issuerId}, ${current}, ${grant.subject.kind}, ${subjectId(grant.subject)},
        ${yield* encodeGrant(grant).pipe(Effect.mapError(invalidState))}, ${pairingHash}, ${expiresAt}, ${sessionHash}
      )
    `;
  });

  const newGrant = (
    subject: SelfHostedRelayGrant["subject"],
    scope: SelfHostedRelayGrant["scope"],
  ): SelfHostedRelayGrant => ({
    version: 1,
    audience: { kind: "relay", relayId },
    grantId: SelfHostedRelayGrantId.make(NodeCrypto.randomUUID()),
    subject,
    scope,
  });

  // Restored hooks reopen only when the owner enables them again; until then their unexpired
  // holds, including attempts the destination may have admitted, wait under the same revision.
  const parkRestoredHooks = Effect.fn("RelayRuntime.parkRestoredHooks")(function* (
    previous: number,
    current: number,
  ) {
    yield* sql`UPDATE relay_hook_policies SET generation = ${current}, enabled = 0, parked = 1
      WHERE generation = ${previous}`;
    const [deliveries] = yield* sql`
      SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'relay_hook_deliveries'`;
    if (!deliveries) return;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`UPDATE relay_hook_deliveries SET kind = 'rejected', status = 410, due_at = NULL,
        method = NULL, raw_target = NULL, headers = NULL, body = NULL, charge = NULL,
        revision = NULL, attempt_unconfirmed = coalesce(attempt_unconfirmed, 1)
      WHERE kind = 'held' AND received_at <= ${now - holdWindowMs}`;
  });

  const ownerSession = Effect.fn("RelayRuntime.ownerSession")(function* (
    operation: "owner.bootstrap" | "owner.recover",
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        if (!allowsRelayAccess(relayId, { kind: "localOwner" }, { kind: operation })) {
          return yield* new RelayAccessDeniedError();
        }
        const previous = yield* generation;
        if (operation === "owner.bootstrap" && previous !== 0) {
          return yield* new RelayRuntimeStateError({ reason: "already-initialized" });
        }
        if (operation === "owner.recover" && previous === 0) {
          return yield* new RelayRuntimeStateError({ reason: "uninitialized" });
        }
        const current = previous + 1;
        const grant = newGrant(
          { kind: "operator" },
          { permissions: SelfHostedRelayPermission.literals, environments: { kind: "all" } },
        );
        const credential = createCredential("session", relayId, current);
        yield* sql`UPDATE relay_identity SET generation = ${current} WHERE singleton = 1`;
        // Activating a disaster recovery restore is this same generation bump.
        const restored =
          yield* sql`DELETE FROM relay_lifecycle WHERE state = 'inactive' RETURNING state`;
        if (restored.length > 0) yield* parkRestoredHooks(previous, current);
        yield* sql`UPDATE relay_grants SET revoked = 1, pairing_hash = NULL, expires_at = NULL, session_hash = NULL WHERE revoked = 0`;
        yield* insertGrant(grant, current, null, null, null, hash(credential));
        return {
          version: 1,
          relayId,
          sessionId: grant.grantId,
          credential,
        } satisfies SelfHostedRelaySessionCredential;
      }),
      () => {
        abortStreams(() => true);
        abortHooks(() => true);
        bumpAccess();
      },
    );
  });

  const getDevice = (deviceId: SelfHostedRelayDeviceId) =>
    sql<DeviceRow>`SELECT * FROM relay_devices WHERE device_id = ${deviceId}`;

  const deviceIssuer = Effect.fn("RelayRuntime.deviceIssuer")(function* (grantId: string) {
    const [issuer] = yield* sql<GrantRow>`
      WITH RECURSIVE lineage(grant_id, parent_grant_id, subject_kind) AS (
        SELECT grant_id, parent_grant_id, subject_kind FROM relay_grants WHERE grant_id = ${grantId}
        UNION ALL
        SELECT parent.grant_id, parent.parent_grant_id, parent.subject_kind
        FROM relay_grants parent JOIN lineage child ON parent.grant_id = child.parent_grant_id
        WHERE child.subject_kind = 'device'
      )
      SELECT relay_grants.* FROM lineage JOIN relay_grants USING (grant_id)
      WHERE lineage.subject_kind = 'operator'
    `;
    if (!issuer) return yield* invalidState();
    return issuer;
  });

  const canPairDevice = Effect.fn("RelayRuntime.canPairDevice")(function* (
    deviceId: SelfHostedRelayDeviceId,
    parentGrantId: string,
  ) {
    const [device] = yield* getDevice(deviceId);
    if (!device) return true;
    const issuer = yield* deviceIssuer(parentGrantId);
    if (device.binding_grant_id !== null) {
      const boundIssuer = yield* deviceIssuer(device.binding_grant_id);
      // Only the newly recovered owner can rebind a device from an older generation.
      return (
        issuer.grant_id === boundIssuer.grant_id ||
        (issuer.parent_grant_id === null && issuer.generation > boundIssuer.generation)
      );
    }
    if (device.registration_json !== null && issuer.parent_grant_id !== null) return false;
    const entitlement = yield* readEntitlement(deviceId, device);
    if (!entitlement) return true;
    const issuerGrant = yield* decodeGrant(issuer);
    return coversEnvironments(issuerGrant.scope.environments, entitlement.environments);
  });

  const issuePairing = Effect.fn("RelayRuntime.issuePairing")(function* (
    credential: string,
    input: SelfHostedRelayIssuePairingInput,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        if (!isPairingInput(input)) return yield* new RelayInputError();
        const grant: SelfHostedRelayGrant = {
          ...newGrant(input.subject, input.scope),
          issuedAt: yield* Clock.currentTimeMillis,
          ...(input.label === undefined ? {} : { label: input.label }),
        };
        yield* requireAccess(principal, {
          kind: input.delegation ? "access.delegate" : "access.manage",
          grant,
        });
        if (
          grant.subject.kind === "device" &&
          !(yield* canPairDevice(grant.subject.deviceId, principal.grant.grantId))
        ) {
          return yield* new RelayAccessDeniedError();
        }
        const current = yield* generation;
        const expiresAt = Date.parse(input.expiresAt);
        if (expiresAt <= (yield* Clock.currentTimeMillis)) return yield* new RelayInputError();
        const pairing = createCredential("pairing", relayId, current);
        yield* insertGrant(grant, current, principal.grant.grantId, hash(pairing), expiresAt, null);
        return {
          version: 1,
          relayId,
          pairingId: grant.grantId,
          credential: pairing,
          expiresAt: input.expiresAt,
        } satisfies SelfHostedRelayPairingCredential;
      }),
    );
  });

  const redeemPairing = Effect.fn("RelayRuntime.redeemPairing")(function* (credential: string) {
    return yield* transaction(
      Effect.gen(function* () {
        const { current, digest } = yield* checkCredential(credential, "pairing");
        const [row] = yield* sql<GrantRow>`
        SELECT * FROM relay_grants WHERE pairing_hash = ${digest} AND generation = ${current}
          AND revoked = 0 AND expires_at > ${yield* Clock.currentTimeMillis}
      `;
        if (!row) return yield* new RelayAuthenticationError();
        const grant = yield* decodeGrant(row);
        if (grant.subject.kind === "device") {
          const { deviceId } = grant.subject;
          if (row.parent_grant_id === null) return yield* invalidState();
          if (!(yield* canPairDevice(deviceId, row.parent_grant_id))) {
            return yield* new RelayAuthenticationError();
          }
          yield* sql`
            INSERT INTO relay_devices (device_id, binding_grant_id)
            VALUES (${deviceId}, ${grant.grantId})
            ON CONFLICT(device_id) DO UPDATE SET binding_grant_id = excluded.binding_grant_id
            WHERE relay_devices.binding_grant_id IS NULL OR EXISTS (
              SELECT 1 FROM relay_grants
              WHERE grant_id = relay_devices.binding_grant_id AND generation < ${current}
            )
          `;
        }
        const session = createCredential("session", relayId, current);
        yield* sql`
        UPDATE relay_grants SET pairing_hash = NULL, expires_at = NULL, session_hash = ${hash(session)}
        WHERE grant_id = ${grant.grantId}
      `;
        return {
          version: 1,
          relayId,
          sessionId: grant.grantId,
          credential: session,
          ...(grant.subject.kind === "device" ? { deviceId: grant.subject.deviceId } : {}),
        } satisfies SelfHostedRelaySessionCredential;
      }),
      bumpAccess,
    );
  });

  const revokeTree = (roots: Fragment) => sql<{ grant_id: SelfHostedRelayGrantId }>`
    WITH RECURSIVE affected(grant_id) AS (
      ${roots}
      UNION
      SELECT child.grant_id FROM relay_grants child JOIN affected parent
        ON child.parent_grant_id = parent.grant_id
    )
    UPDATE relay_grants SET revoked = 1, pairing_hash = NULL, expires_at = NULL, session_hash = NULL
    WHERE revoked = 0 AND grant_id IN (SELECT grant_id FROM affected)
    RETURNING grant_id
  `;

  const abortGrants = (rows: ReadonlyArray<{ readonly grant_id: SelfHostedRelayGrantId }>) => {
    const revoked = new Set(rows.map((row) => row.grant_id));
    abortStreams((stream) => stream.grantId !== null && revoked.has(stream.grantId));
    bumpAccess();
  };

  const revokeGrant = Effect.fn("RelayRuntime.revokeGrant")(function* (
    credential: string,
    grantId: SelfHostedRelayGrantId,
    kind: "pairing" | "session",
  ) {
    yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const current = yield* generation;
        const [row] = yield* sql<GrantRow>`
          SELECT * FROM relay_grants WHERE grant_id = ${grantId} AND generation = ${current}
            AND parent_grant_id IS NOT NULL AND revoked = 0
        `;
        if (!row || (kind === "session" && !row.session_hash))
          return yield* new RelayAccessDeniedError();
        const grant = yield* decodeGrant(row);
        if (
          principal.grant.grantId !== grantId &&
          row.parent_grant_id !== principal.grant.grantId
        ) {
          yield* requireAccess(principal, { kind: "access.manage", grant });
        }
        return yield* revokeTree(sql`SELECT ${grantId}`);
      }),
      abortGrants,
    );
  });

  const readEnvironment = (row: EnvironmentRow) =>
    decodedEnvironment(row.record_json).pipe(
      Effect.mapError(invalidState),
      Effect.filterOrFail(
        (record) => record.relayId === relayId && record.environmentId === row.environment_id,
        invalidState,
      ),
    );

  const listEnvironments = Effect.fn("RelayRuntime.listEnvironments")(function* (
    principal: SelfHostedRelayPrincipal,
    kind: "discovery.read" | "status.read",
    environmentId?: EnvironmentId,
  ) {
    if (environmentId !== undefined) {
      yield* requireAccess(principal, { kind, environmentId });
    } else {
      yield* requireAccess(principal, { kind, environments: principal.grant.scope.environments });
    }
    const rows = yield* environmentId === undefined
      ? sql<EnvironmentRow>`
          SELECT * FROM relay_environments ORDER BY environment_id
        `
      : sql<EnvironmentRow>`
          SELECT * FROM relay_environments WHERE environment_id = ${environmentId}
        `;
    return yield* Effect.forEach(
      rows.filter((row) =>
        allowsRelayAccess(relayId, principal, { kind, environmentId: row.environment_id }),
      ),
      readEnvironment,
    );
  });

  const enrollEnvironment = Effect.fn("RelayRuntime.enrollEnvironment")(function* (
    credential: string,
    input: SelfHostedRelayEnrollEnvironmentInput,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        if (!isEnrollmentInput(input)) return yield* new RelayInputError();
        yield* requireAccess(principal, {
          kind: "environment.enroll",
          environmentId: input.environmentId,
        });
        const [existing] = yield* sql<EnvironmentRow>`
          SELECT * FROM relay_environments WHERE environment_id = ${input.environmentId}`;
        const existingRecord =
          existing === undefined ? undefined : yield* readEnvironment(existing);
        const record = {
          version: 1,
          relayId,
          environmentId: input.environmentId,
          name: input.name,
          ...(existingRecord?.forwardingDisabled ? { forwardingDisabled: true as const } : {}),
          ...(existingRecord?.guestAccessEnabled ? { guestAccessEnabled: true as const } : {}),
        } satisfies SelfHostedRelayEnrolledEnvironment;
        yield* sql`
        INSERT INTO relay_environments (environment_id, record_json)
        VALUES (${record.environmentId}, ${yield* encodeEnvironment(record).pipe(Effect.mapError(invalidState))})
        ON CONFLICT(environment_id) DO UPDATE SET record_json = excluded.record_json
      `;
        return record;
      }),
      bumpAccess,
    );
  });

  const revokeEnvironment = Effect.fn("RelayRuntime.revokeEnvironment")(function* (
    credential: string,
    environmentId: EnvironmentId,
  ) {
    yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        yield* requireAccess(principal, { kind: "environment.revoke", environmentId });
        // The origin authority sits outside the relay database's freeze.
        yield* failIfFrozen;
        yield* beforeEnvironmentRevoke?.(environmentId) ?? Effect.void;
        yield* sql`DELETE FROM relay_environments WHERE environment_id = ${environmentId}`;
        return yield* revokeTree(sql`
          SELECT grant_id FROM relay_grants WHERE subject_kind = 'publisher' AND subject_id = ${environmentId}
        `);
      }),
      (revoked) => {
        abortGrants(revoked);
        abortStreams((stream) => stream.environmentId === environmentId);
        abortHooks((target) => target.environmentId === environmentId);
      },
    );
  });

  const readEntitlement = Effect.fn("RelayRuntime.readEntitlement")(function* (
    deviceId: SelfHostedRelayDeviceId,
    row: DeviceRow | undefined,
  ) {
    if (row?.entitlement_json == null) return undefined;
    const entitlement = yield* decodedDeviceEntitlement(row.entitlement_json).pipe(
      Effect.mapError(() => invalidState()),
    );
    if (entitlement.relayId !== relayId || entitlement.deviceId !== deviceId) {
      return yield* invalidState();
    }
    return entitlement;
  });

  const readPush = Effect.fn("RelayRuntime.readPush")(function* (row: DevicePushRow | undefined) {
    if (!row) return null;
    const details = yield* decodedPushDetails(row.details_json);
    const tokens = {
      ...(row.alert_token === null ? {} : { alertToken: row.alert_token }),
      ...(row.push_to_start_token === null ? {} : { pushToStartToken: row.push_to_start_token }),
      ...(row.fcm_token === null ? {} : { fcmToken: row.fcm_token }),
    };
    return yield* decodedDevicePush(
      typeof details === "object" && details !== null ? { ...details, ...tokens } : details,
    );
  }, Effect.mapError(invalidState));

  const getPush = (deviceId: SelfHostedRelayDeviceId) =>
    sql<DevicePushRow>`SELECT * FROM relay_device_push WHERE device_id = ${deviceId}`.pipe(
      Effect.flatMap(([row]) => readPush(row)),
    );

  const withPushView = (
    record: SelfHostedRelayDeviceRegistration,
    push: SelfHostedRelayDevicePush | null,
  ): SelfHostedRelayDeviceRegistration => {
    const { push: _stored, ...rest } = record;
    return push ? { ...rest, push: pushView(push) } : rest;
  };

  const registerDevice = Effect.fn("RelayRuntime.registerDevice")(function* (
    credential: string,
    rawInput: typeof SelfHostedRelayRegisterDeviceInput.Encoded,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const input = yield* decodeRegistrationInput(rawInput).pipe(
          Effect.mapError(() => new RelayInputError()),
        );
        yield* requireAccess(principal, { kind: "device.manageSelf", deviceId: input.deviceId });
        const { deviceId } = input;
        const record = {
          version: 1,
          relayId,
          deviceId,
          label: input.label,
          preferences: {
            liveActivitiesEnabled: input.preferences.liveActivitiesEnabled,
            notificationsEnabled: input.preferences.notificationsEnabled,
            alerts: input.preferences.alerts,
            environments:
              input.preferences.environments.kind === "all"
                ? { kind: "all" }
                : {
                    kind: "selected",
                    environmentIds: [...new Set(input.preferences.environments.environmentIds)],
                  },
          },
        } satisfies SelfHostedRelayDeviceRegistration;
        yield* sql`
        INSERT INTO relay_devices (device_id, registration_json)
        VALUES (${deviceId}, ${yield* encodeDeviceRegistration(record).pipe(Effect.mapError(invalidState))})
        ON CONFLICT(device_id) DO UPDATE SET registration_json = excluded.registration_json
      `;
        if (input.push !== undefined) {
          const { details, tokens } = splitPush(input.push);
          // A reinstall or second registration of one token must not deliver to both devices.
          yield* sql`UPDATE relay_device_push SET alert_token = NULL
            WHERE alert_token = ${tokens.alert_token} AND device_id <> ${deviceId}`;
          yield* sql`UPDATE relay_device_push SET push_to_start_token = NULL
            WHERE push_to_start_token = ${tokens.push_to_start_token} AND device_id <> ${deviceId}`;
          yield* sql`UPDATE relay_device_push SET fcm_token = NULL
            WHERE fcm_token = ${tokens.fcm_token} AND device_id <> ${deviceId}`;
          const ios = input.push.platform === "ios" ? input.push : undefined;
          yield* sql`
          INSERT INTO relay_device_push (
            device_id, platform, bundle_id, aps_environment, app_id, details_json,
            alert_token, push_to_start_token, fcm_token, updated_at
          ) VALUES (
            ${deviceId}, ${input.push.platform}, ${ios?.bundleId ?? null},
            ${ios?.apsEnvironment ?? null},
            ${input.push.platform === "android" ? input.push.appId : null},
            ${yield* encodePushDetails(details).pipe(Effect.mapError(invalidState))}, ${tokens.alert_token}, ${tokens.push_to_start_token},
            ${tokens.fcm_token}, ${yield* Clock.currentTimeMillis}
          ) ON CONFLICT(device_id) DO UPDATE SET platform = excluded.platform,
            bundle_id = excluded.bundle_id, aps_environment = excluded.aps_environment,
            app_id = excluded.app_id, details_json = excluded.details_json,
            alert_token = excluded.alert_token, push_to_start_token = excluded.push_to_start_token,
            fcm_token = excluded.fcm_token, updated_at = excluded.updated_at
        `;
        }
        return withPushView(record, yield* getPush(deviceId));
      }),
      bumpAccess,
    );
  });

  const registerLiveActivity = Effect.fn("RelayRuntime.registerLiveActivity")(function* (
    credential: string,
    rawInput: SelfHostedRelayRegisterLiveActivityInput,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const input = yield* decodeLiveActivityInput(rawInput).pipe(
          Effect.mapError(() => new RelayInputError()),
        );
        yield* requireAccess(principal, { kind: "device.manageSelf", deviceId: input.deviceId });
        const end = { version: 1, action: "end" } as const;
        const [row] = yield* sql<PushActivityRow>`
          SELECT generation_id, device_id, status, retire_until FROM relay_push_activities
          WHERE generation_id = ${input.generation} AND device_id = ${input.deviceId}
        `;
        if (!row) return end;
        const now = yield* Clock.currentTimeMillis;
        if (row.status === "retiring") {
          if ((row.retire_until ?? 0) < now) {
            yield* sql`DELETE FROM relay_push_activities WHERE generation_id = ${row.generation_id}`;
            return end;
          }
          // Push delivery sends this token its contentless end; the token never serves a newer one.
          yield* sql`UPDATE relay_push_activities
            SET update_token = ${input.updateToken}, activity_id = ${input.activityId}
            WHERE generation_id = ${row.generation_id}`;
          return end;
        }
        yield* sql`UPDATE relay_push_activities
          SET update_token = ${input.updateToken}, activity_id = ${input.activityId}, status = 'active'
          WHERE generation_id = ${row.generation_id}`;
        return { version: 1, action: "keep" } as const;
      }),
      bumpAccess,
    );
  });

  const readRegistration = (row: DeviceRow) =>
    decodedDeviceRegistration(row.registration_json).pipe(
      Effect.mapError(invalidState),
      Effect.filterOrFail(
        (record) => record.relayId === relayId && record.deviceId === row.device_id,
        invalidState,
      ),
    );

  const getDeviceRegistration = Effect.fn("RelayRuntime.getDeviceRegistration")(function* (
    credential: string,
    deviceId: SelfHostedRelayDeviceId,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        yield* requireAccess(principal, { kind: "device.manageSelf", deviceId });
        const [row] = yield* getDevice(deviceId);
        if (!row?.registration_json)
          return yield* new RelayRuntimeStateError({ reason: "unavailable" });
        return withPushView(yield* readRegistration(row), yield* getPush(deviceId));
      }),
    );
  });

  const setDeviceEntitlement = Effect.fn("RelayRuntime.setDeviceEntitlement")(function* (
    credential: string,
    input: SelfHostedRelaySetDeviceEntitlementInput,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        if (!isEntitlementInput(input)) return yield* new RelayInputError();
        const { deviceId, environments } = input;
        yield* requireAccess(principal, {
          kind: "device.manageEntitlement",
          deviceId,
          environments,
        });
        const [row] = yield* getDevice(deviceId);
        const previous = yield* readEntitlement(deviceId, row);
        if (previous) {
          yield* requireAccess(principal, {
            kind: "device.manageEntitlement",
            deviceId,
            environments: previous.environments,
          });
        }
        const record = {
          version: 1,
          relayId,
          deviceId,
          environments:
            environments.kind === "all"
              ? { kind: "all" }
              : { kind: "selected", environmentIds: [...new Set(environments.environmentIds)] },
        } satisfies SelfHostedRelayDeviceEntitlement;
        yield* sql`
        INSERT INTO relay_devices (device_id, entitlement_json)
        VALUES (${record.deviceId}, ${yield* encodeDeviceEntitlement(record).pipe(Effect.mapError(invalidState))})
        ON CONFLICT(device_id) DO UPDATE SET entitlement_json = excluded.entitlement_json
      `;
        return record;
      }),
      bumpAccess,
    );
  });

  const revokeDevice = Effect.fn("RelayRuntime.revokeDevice")(function* (
    credential: string,
    deviceId: SelfHostedRelayDeviceId,
  ) {
    yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const [row] = yield* getDevice(deviceId);
        const entitlement = yield* readEntitlement(deviceId, row);
        const environments: SelfHostedRelayEnvironmentScope =
          entitlement?.environments ?? emptyEnvironmentScope;
        yield* requireAccess(principal, {
          kind: "device.manageEntitlement",
          deviceId,
          environments,
        });
        const deviceGrants = yield* sql<GrantRow>`
          SELECT * FROM relay_grants
          WHERE (subject_kind = 'device' AND subject_id = ${deviceId} AND revoked = 0)
            OR grant_id = ${row?.binding_grant_id ?? null}
        `;
        for (const row of deviceGrants) {
          const grant = yield* decodeGrant(row);
          yield* requireAccess(principal, {
            kind: "device.manageEntitlement",
            deviceId,
            environments: grant.scope.environments,
          });
        }
        // Live Activity generations stay so push delivery can still end them contentlessly.
        yield* sql`DELETE FROM relay_device_push WHERE device_id = ${deviceId}`;
        yield* sql`DELETE FROM relay_devices WHERE device_id = ${deviceId}`;
        return yield* revokeTree(sql`
          SELECT grant_id FROM relay_grants WHERE subject_kind = 'device' AND subject_id = ${deviceId}
        `);
      }),
      abortGrants,
    );
  });

  const readHookPolicy = Effect.fn("RelayRuntime.readHookPolicy")(function* (
    input: RelayHookTarget,
  ) {
    const current = yield* generation;
    const [row] = yield* sql<{
      enabled: number;
      hold_enabled: number;
      revision: string;
      parked: number;
    }>`
      SELECT policy.enabled, policy.hold_enabled, policy.revision, policy.parked
      FROM relay_hook_policies policy
      JOIN relay_environments environment ON environment.environment_id = policy.environment_id
      WHERE policy.environment_id = ${input.environmentId} AND policy.hook_id = ${input.hookId}
        AND policy.generation = ${current}
    `;
    return row
      ? {
          ...input,
          enabled: row.enabled === 1,
          holdEnabled: row.hold_enabled === 1,
          revision: row.revision,
          parked: row.parked === 1,
        }
      : null;
  });
  const setHookPolicy = Effect.fn("RelayRuntime.setHookPolicy")(function* (
    credential: string,
    input: RelayHookPolicy,
  ) {
    if (!isHookPolicy(input)) return yield* new RelayInputError();
    input = {
      environmentId: input.environmentId,
      hookId: input.hookId,
      enabled: input.enabled,
      holdEnabled: input.holdEnabled,
    };
    return yield* transaction(
      Effect.gen(function* () {
        yield* requireAccess(yield* principalFor(credential), {
          kind: "exposure.write",
          environmentId: input.environmentId,
        });
        const [environment] =
          yield* sql`SELECT 1 FROM relay_environments WHERE environment_id = ${input.environmentId}`;
        if (!environment) return yield* new RelayAccessDeniedError();
        const previous = yield* readHookPolicy(input);
        if (
          previous &&
          previous.enabled === input.enabled &&
          previous.holdEnabled === input.holdEnabled
        ) {
          return { policy: input, changed: false };
        }
        const current = yield* generation;
        // Unparking keeps the revision so deliveries held before a restore stay deliverable.
        const revision = previous?.parked ? previous.revision : NodeCrypto.randomUUID();
        yield* sql`INSERT INTO relay_hook_policies (environment_id, hook_id, generation, revision, enabled, hold_enabled)
        VALUES (${input.environmentId}, ${input.hookId}, ${current}, ${revision}, ${input.enabled ? 1 : 0}, ${input.holdEnabled ? 1 : 0})
        ON CONFLICT(environment_id, hook_id) DO UPDATE SET generation = excluded.generation,
          revision = excluded.revision, enabled = excluded.enabled, hold_enabled = excluded.hold_enabled,
          parked = 0`;
        return { policy: input, changed: true };
      }),
      (result) => {
        if (result.changed)
          abortHooks(
            (target) =>
              target.environmentId === input.environmentId && target.hookId === input.hookId,
          );
      },
    ).pipe(Effect.map((result) => result.policy));
  });
  const getHookPolicy = Effect.fn("RelayRuntime.getHookPolicy")(function* (
    credential: string,
    input: RelayHookTarget,
  ) {
    if (!isHookTarget(input)) return yield* new RelayInputError();
    input = { environmentId: input.environmentId, hookId: input.hookId };
    return yield* transaction(
      Effect.gen(function* () {
        yield* requireAccess(yield* principalFor(credential), {
          kind: "exposure.write",
          environmentId: input.environmentId,
        });
        const policy = yield* readHookPolicy(input);
        return policy
          ? {
              environmentId: policy.environmentId,
              hookId: policy.hookId,
              enabled: policy.enabled,
              holdEnabled: policy.holdEnabled,
            }
          : null;
      }),
    );
  });
  const authorizeHook = Effect.fn("RelayRuntime.authorizeHook")(function* (input: RelayHookTarget) {
    if (!isHookTarget(input)) return yield* new RelayInputError();
    input = { environmentId: input.environmentId, hookId: input.hookId };
    // @effect-diagnostics-next-line abortControllerInEffect:off -- Policy revocation must end an exchange before its caller scope closes.
    const controller = new AbortController();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        hookStreams.delete(controller);
        controller.abort();
      }),
    );
    return yield* transaction(
      Effect.gen(function* () {
        yield* failIfFrozen;
        const policy = yield* readHookPolicy(input);
        return policy?.enabled && !controller.signal.aborted
          ? {
              holdEnabled: policy.holdEnabled,
              revision: policy.revision,
              signal: controller.signal,
            }
          : null;
      }),
      (result) => {
        if (result && !closed && !controller.signal.aborted) hookStreams.set(controller, input);
        else controller.abort();
      },
    );
  });

  const listGrants = Effect.fn("RelayRuntime.listGrants")(function* (credential: string) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const { permissions } = principal.grant.scope;
        if (!permissions.includes("access.manage") && !permissions.includes("access.delegate")) {
          return yield* new RelayAccessDeniedError();
        }
        const current = yield* generation;
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql<GrantRow>`
          WITH RECURSIVE issued(grant_id) AS (
            SELECT ${principal.grant.grantId}
            UNION
            SELECT child.grant_id FROM relay_grants child JOIN issued parent
              ON child.parent_grant_id = parent.grant_id
          )
          SELECT * FROM relay_grants
          WHERE generation = ${current} AND grant_id IN (SELECT grant_id FROM issued)
            AND revoked = 0 AND (session_hash IS NOT NULL OR expires_at > ${now})
          ORDER BY rowid DESC LIMIT 1000
        `;
        return yield* Effect.forEach(rows, (row) =>
          Effect.map(decodeGrant(row), (grant): SelfHostedRelayGrantSummary => ({
            grantId: grant.grantId,
            subject: grant.subject,
            scope: grant.scope,
            ...(grant.label === undefined ? {} : { label: grant.label }),
            ...(grant.issuedAt === undefined ? {} : { issuedAt: grant.issuedAt }),
            state: row.session_hash !== null ? "active" : "pending",
            ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
            self: row.grant_id === principal.grant.grantId,
          })),
        );
      }),
    );
  });

  const listDevices = Effect.fn("RelayRuntime.listDevices")(function* (credential: string) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const { subject, scope } = principal.grant;
        if (
          subject.kind === "publisher" ||
          (!scope.permissions.includes("device.manageEntitlement") &&
            !scope.permissions.includes("status.read"))
        ) {
          return yield* new RelayAccessDeniedError();
        }
        const pushRows = new Map(
          (yield* sql<DevicePushRow>`SELECT * FROM relay_device_push`).map((row) => [
            row.device_id,
            row,
          ]),
        );
        const devices: Array<SelfHostedRelayDeviceSummary> = [];
        for (const row of yield* sql<DeviceRow>`
          SELECT * FROM relay_devices ORDER BY device_id LIMIT 1000
        `) {
          const entitlement = yield* readEntitlement(row.device_id, row);
          // Every scope covers an empty selection, so only relay-wide grants see unentitled devices.
          if (entitlement === undefined && scope.environments.kind !== "all") continue;
          const environments = entitlement?.environments ?? emptyEnvironmentScope;
          if (
            !allowsRelayAccess(relayId, principal, {
              kind: "device.manageEntitlement",
              deviceId: row.device_id,
              environments,
            }) &&
            !allowsRelayAccess(relayId, principal, { kind: "status.read", environments })
          ) {
            continue;
          }
          const registration =
            row.registration_json === null
              ? undefined
              : withPushView(
                  yield* readRegistration(row),
                  yield* readPush(pushRows.get(row.device_id)),
                );
          devices.push({
            deviceId: row.device_id,
            ...(registration === undefined ? {} : { registration }),
            ...(entitlement === undefined ? {} : { entitlement: entitlement.environments }),
          });
        }
        return devices;
      }),
    );
  });

  const listHookPolicies = Effect.fn("RelayRuntime.listHookPolicies")(function* (
    credential: string,
    environmentId: EnvironmentId,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        if (
          !allowsRelayAccess(relayId, principal, { kind: "status.read", environmentId }) &&
          !allowsRelayAccess(relayId, principal, { kind: "exposure.write", environmentId })
        ) {
          return yield* new RelayAccessDeniedError();
        }
        const current = yield* generation;
        const rows = yield* sql<{ hook_id: string; enabled: number; hold_enabled: number }>`
          SELECT hook_id, enabled, hold_enabled FROM relay_hook_policies
          WHERE environment_id = ${environmentId} AND generation = ${current}
          ORDER BY hook_id LIMIT 1000
        `;
        return rows.map((row): RelayHookPolicy => ({
          environmentId,
          hookId: row.hook_id,
          enabled: row.enabled === 1,
          holdEnabled: row.hold_enabled === 1,
        }));
      }),
    );
  });

  const setForwarding = Effect.fn("RelayRuntime.setForwarding")(function* (
    credential: string,
    environmentId: EnvironmentId,
    enabled: boolean,
  ) {
    yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        yield* requireAccess(principal, { kind: "exposure.write", environmentId });
        const [row] = yield* sql<EnvironmentRow>`
          SELECT * FROM relay_environments WHERE environment_id = ${environmentId}`;
        if (!row) return yield* new RelayAccessDeniedError();
        const { forwardingDisabled: _previous, ...record } = yield* readEnvironment(row);
        const next: SelfHostedRelayEnrolledEnvironment = enabled
          ? record
          : { ...record, forwardingDisabled: true };
        yield* sql`UPDATE relay_environments
          SET record_json = ${yield* encodeEnvironment(next).pipe(Effect.mapError(invalidState))}
          WHERE environment_id = ${environmentId}`;
      }),
      () => {
        if (!enabled) {
          abortStreams(
            (stream) => stream.environmentId === environmentId && stream.kind === "forward",
          );
        }
      },
    );
  });

  const setGuestAccess = Effect.fn("RelayRuntime.setGuestAccess")(function* (
    credential: string,
    environmentId: EnvironmentId,
    enabled: boolean,
  ) {
    yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        yield* requireAccess(principal, { kind: "exposure.write", environmentId });
        const [row] = yield* sql<EnvironmentRow>`
          SELECT * FROM relay_environments WHERE environment_id = ${environmentId}`;
        if (!row) return yield* new RelayAccessDeniedError();
        const { guestAccessEnabled: _previous, ...record } = yield* readEnvironment(row);
        const next: SelfHostedRelayEnrolledEnvironment = enabled
          ? { ...record, guestAccessEnabled: true }
          : record;
        yield* sql`UPDATE relay_environments
          SET record_json = ${yield* encodeEnvironment(next).pipe(Effect.mapError(invalidState))}
          WHERE environment_id = ${environmentId}`;
      }),
      () => {
        if (!enabled) {
          abortStreams((stream) => stream.environmentId === environmentId && stream.guest === true);
        }
      },
    );
  });

  const admitStream = Effect.fnUntraced(function* <E extends OperationError>(
    operation: LiveOperation,
    principal: Effect.Effect<{ readonly grantId: SelfHostedRelayGrantId | null }, E | SqlError>,
    guest = false,
  ) {
    // @effect-diagnostics-next-line abortControllerInEffect:off -- Durable revocation may end the resource before its caller scope closes.
    const controller = new AbortController();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        streams.delete(controller);
        controller.abort();
      }),
    );
    yield* transaction(
      Effect.gen(function* () {
        const { grantId } = yield* principal;
        const [row] = yield* sql<EnvironmentRow>`
          SELECT * FROM relay_environments WHERE environment_id = ${operation.environmentId}`;
        if (!row || controller.signal.aborted) return yield* new RelayAccessDeniedError();
        if (operation.kind === "forward") {
          const environment = yield* readEnvironment(row);
          if (environment.forwardingDisabled) {
            return yield* new RelayAccessDeniedError();
          }
          if (guest && environment.guestAccessEnabled !== true) {
            return yield* new RelayAccessDeniedError();
          }
        }
        return {
          grantId,
          environmentId: operation.environmentId,
          kind: operation.kind,
          ...(guest ? { guest: true } : {}),
        };
      }),
      (stream) => {
        if (!closed && !controller.signal.aborted) streams.set(controller, stream);
        else controller.abort();
      },
    );
    return controller.signal;
  });

  const authorizeLive = Effect.fn("RelayRuntime.authorizeLive")(function* (
    credential: string,
    operation: LiveOperation,
  ) {
    if (
      operation.kind !== "forward" &&
      operation.kind !== "environment.publish" &&
      operation.kind !== "environment.tunnel"
    ) {
      return yield* new RelayInputError();
    }
    return yield* admitStream(
      operation,
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        yield* requireAccess(principal, operation);
        return { grantId: principal.grant.grantId };
      }),
    );
  });

  const authorizeGuest = Effect.fn("RelayRuntime.authorizeGuest")(function* (
    environmentId: EnvironmentId,
  ) {
    return yield* admitStream(
      { kind: "forward", environmentId },
      Effect.succeed({ grantId: null }),
      true,
    );
  });

  const authorizePublicMcp = Effect.fn("RelayRuntime.authorizePublicMcp")(function* (
    environmentId: EnvironmentId,
  ) {
    return yield* admitStream(
      { kind: "forward", environmentId },
      Effect.succeed({ grantId: null }),
      false,
    );
  });

  const pushTargets = Effect.fn("RelayRuntime.pushTargets")(function* () {
    return yield* transaction(
      Effect.gen(function* () {
        const current = yield* generation;
        const environments = yield* sql<{ environment_id: EnvironmentId }>`
          SELECT environment_id FROM relay_environments ORDER BY environment_id
        `;
        const grants = new Map<string, Array<SelfHostedRelayGrant>>();
        for (const row of yield* sql<GrantRow>`
          SELECT * FROM relay_grants WHERE subject_kind = 'device' AND revoked = 0
            AND session_hash IS NOT NULL AND generation = ${current}
        `) {
          const grant = yield* decodeGrant(row);
          const list = grants.get(row.subject_id ?? "") ?? [];
          list.push(grant);
          grants.set(row.subject_id ?? "", list);
        }
        const pushRows = new Map(
          (yield* sql<DevicePushRow>`SELECT * FROM relay_device_push`).map((row) => [
            row.device_id,
            row,
          ]),
        );
        const targets: Array<RelayPushTarget> = [];
        for (const row of yield* sql<DeviceRow>`
          SELECT * FROM relay_devices WHERE registration_json IS NOT NULL ORDER BY device_id
        `) {
          const registration = yield* readRegistration(row);
          const entitlement = yield* readEntitlement(row.device_id, row);
          const preference = registration.preferences.environments;
          const deviceGrants = grants.get(row.device_id) ?? [];
          const environmentIds = entitlement
            ? environments
                .map(({ environment_id }) => environment_id)
                .filter(
                  (environmentId) =>
                    (preference.kind === "all" ||
                      preference.environmentIds.includes(environmentId)) &&
                    deviceGrants.some((grant) =>
                      allowsRelayAccess(
                        relayId,
                        { kind: "relay", grant },
                        { kind: "activity.read", environmentId, entitlement },
                      ),
                    ),
                )
            : [];
          targets.push({
            deviceId: row.device_id,
            registration,
            environmentIds,
            push: yield* readPush(pushRows.get(row.device_id)),
          });
        }
        return { epoch: accessEpoch, targets } satisfies RelayPushTargets;
      }),
    );
  });

  const pushHandoff = <A, E, R>(epoch: number, start: Effect.Effect<A, E, R>) =>
    gate.withPermits(1)(
      Effect.uninterruptible(
        Effect.flatMap(
          store.isFrozen,
          (frozen): Effect.Effect<Option.Option<A>, E | RelayRuntimeStateError, R> =>
            closed || frozen
              ? Effect.fail(new RelayRuntimeStateError({ reason: "unavailable" }))
              : epoch !== accessEpoch
                ? Effect.succeedNone
                : Effect.asSome(start),
        ),
      ),
    );

  const localStatus = Effect.fn("RelayRuntime.localStatus")(function* () {
    return yield* transaction(
      Effect.gen(function* () {
        const current = yield* generation;
        return {
          version: 1,
          relayId,
          state: current ? "ready" : "uninitialized",
          schemaVersion,
          storage: writerSettings,
          ...(yield* lifecycleView),
        } satisfies LocalStatus;
      }),
    );
  });

  const status = Effect.fn("RelayRuntime.status")(function* (
    credential: string,
    environmentId?: EnvironmentId,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const environments = yield* listEnvironments(principal, "status.read", environmentId);
        return {
          version: 1,
          relayId,
          state: "ready",
          environments,
          ...(yield* lifecycleView),
        } satisfies SelfHostedRelayRuntimeStatus;
      }),
    );
  });

  const discoverEnvironments = Effect.fn("RelayRuntime.discoverEnvironments")(function* (
    credential: string,
    environmentId?: EnvironmentId,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        return yield* listEnvironments(principal, "discovery.read", environmentId);
      }),
    );
  });

  const activityEnvironments = Effect.fn("RelayRuntime.activityEnvironments")(function* (
    credential: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const principal = yield* principalFor(credential);
        const { subject, scope } = principal.grant;
        if (subject.kind !== "device" || !scope.permissions.includes("activity.read")) {
          return yield* new RelayAccessDeniedError();
        }
        const [device] = yield* getDevice(subject.deviceId);
        const entitlement = yield* readEntitlement(subject.deviceId, device);
        if (!entitlement) return [];
        const rows = yield* sql<EnvironmentRow>`
          SELECT * FROM relay_environments ORDER BY environment_id
        `;
        return yield* Effect.forEach(
          rows.filter((row) =>
            allowsRelayAccess(relayId, principal, {
              kind: "activity.read",
              environmentId: row.environment_id,
              entitlement,
            }),
          ),
          readEnvironment,
        );
      }),
    );
  });

  const validateGrants = Effect.fn("RelayRuntime.validateGrants")(function* (current: number) {
    const rows = yield* sql<GrantRow>`SELECT * FROM relay_grants`;
    const entries = yield* Effect.forEach(rows, (row) =>
      Effect.map(decodeGrant(row), (grant) => [row.grant_id, { row, grant }] as const),
    );
    const indexed = new Map(entries);
    const roots = new Set<number>();
    for (const { row, grant } of indexed.values()) {
      const hasPairing = row.pairing_hash !== null;
      const hasSession = row.session_hash !== null;
      if (
        row.generation > current ||
        (row.revoked === 0
          ? row.generation !== current || hasPairing === hasSession
          : hasPairing || hasSession) ||
        (hasPairing && !Number.isSafeInteger(row.expires_at))
      ) {
        return yield* invalidState();
      }
      if (row.parent_grant_id === null) {
        if (
          roots.has(row.generation) ||
          (row.revoked === 0) !== (row.generation === current) ||
          grant.subject.kind !== "operator" ||
          grant.scope.environments.kind !== "all"
        ) {
          return yield* invalidState();
        }
        roots.add(row.generation);
        continue;
      }
      const parent = indexed.get(row.parent_grant_id);
      if (
        !parent ||
        parent.row.generation !== row.generation ||
        (row.revoked === 0 && (parent.row.revoked !== 0 || parent.row.session_hash === null))
      ) {
        return yield* invalidState();
      }
      const principal = { kind: "relay", grant: parent.grant } as const;
      if (
        !allowsRelayAccess(relayId, principal, { kind: "access.manage", grant }) &&
        !allowsRelayAccess(relayId, principal, { kind: "access.delegate", grant })
      ) {
        return yield* invalidState();
      }
    }
    if (roots.size !== current) return yield* invalidState();

    const deviceIssuers = new Map<string, string>();
    const checked = new Set<string>();
    for (const { row } of indexed.values()) {
      const path = new Map<string, GrantRow>();
      let ancestor: GrantRow | undefined = row;
      while (ancestor && !checked.has(ancestor.grant_id)) {
        if (path.has(ancestor.grant_id)) return yield* invalidState();
        path.set(ancestor.grant_id, ancestor);
        ancestor =
          ancestor.parent_grant_id === null
            ? undefined
            : indexed.get(ancestor.parent_grant_id)?.row;
      }
      for (const child of [...path.values()].reverse()) {
        checked.add(child.grant_id);
        if (child.subject_kind === "device" && child.parent_grant_id !== null) {
          const issuer = deviceIssuers.get(child.parent_grant_id) ?? child.parent_grant_id;
          deviceIssuers.set(child.grant_id, issuer);
        }
      }
    }
    return { indexed, deviceIssuers };
  });

  yield* transaction(
    Effect.gen(function* () {
      const current = yield* generation;
      const { indexed, deviceIssuers } = yield* validateGrants(current);
      const devices = new Map<SelfHostedRelayDeviceId, string>();

      const environments = yield* sql<EnvironmentRow>`SELECT * FROM relay_environments`;
      yield* Effect.forEach(environments, readEnvironment, { discard: true });
      for (const row of yield* sql<DeviceRow>`SELECT * FROM relay_devices`) {
        if (row.entitlement_json !== null) yield* readEntitlement(row.device_id, row);
        if (row.registration_json !== null) yield* readRegistration(row);
        if (row.binding_grant_id === null) continue;
        const binding = indexed.get(row.binding_grant_id);
        const issuer = deviceIssuers.get(row.binding_grant_id);
        if (binding?.grant.subject.kind === "operator" && binding.row.parent_grant_id === null) {
          devices.set(row.device_id, binding.row.grant_id);
          continue;
        }
        if (
          binding?.grant.subject.kind !== "device" ||
          binding.grant.subject.deviceId !== row.device_id ||
          (binding.row.revoked === 0 && binding.row.session_hash === null) ||
          issuer === undefined ||
          binding.row.parent_grant_id !== issuer
        ) {
          return yield* invalidState();
        }
        devices.set(row.device_id, issuer);
      }
      for (const { row, grant } of indexed.values()) {
        if (grant.subject.kind === "device" && row.revoked === 0 && row.session_hash !== null) {
          const issuer = devices.get(grant.subject.deviceId);
          if (issuer === undefined || issuer !== deviceIssuers.get(row.grant_id)) {
            return yield* invalidState();
          }
        }
      }
    }),
  );

  return RelayRuntime.of({
    localStatus,
    bootstrapOwner: Effect.fn("RelayRuntime.bootstrapOwner")(() => ownerSession("owner.bootstrap")),
    recoverOwner: Effect.fn("RelayRuntime.recoverOwner")(() => ownerSession("owner.recover")),
    authenticate: Effect.fn("RelayRuntime.authenticate")((credential) =>
      transaction(principalFor(credential)),
    ),
    authorize: Effect.fn("RelayRuntime.authorize")((credential, operations) =>
      transaction(
        Effect.gen(function* () {
          const principal = yield* principalFor(credential);
          for (const operation of operations) yield* requireAccess(principal, operation);
          return principal;
        }),
      ),
    ),
    status,
    issuePairing,
    redeemPairing,
    revokePairing: Effect.fn("RelayRuntime.revokePairing")((credential, pairingId) =>
      revokeGrant(credential, pairingId, "pairing"),
    ),
    revokeSession: Effect.fn("RelayRuntime.revokeSession")((credential, sessionId) =>
      revokeGrant(credential, sessionId, "session"),
    ),
    discoverEnvironments,
    activityEnvironments,
    enrollEnvironment,
    revokeEnvironment,
    registerDevice,
    registerLiveActivity,
    pushTargets,
    pushHandoff,
    accessChanges: Stream.fromPubSub(accessPubSub),
    getDeviceRegistration,
    setDeviceEntitlement,
    revokeDevice,
    authorizeLive,
    authorizeGuest,
    authorizePublicMcp,
    setHookPolicy,
    getHookPolicy,
    authorizeHook,
    listGrants,
    listDevices,
    listHookPolicies,
    setForwarding,
    setGuestAccess,
  });
});

export const relayRuntimeLayer = (options: RelayRuntimeOptions) =>
  Layer.effect(RelayRuntime, make(options)).pipe(
    Layer.provideMerge(Store.layer(options.homeDirectory)),
  );
