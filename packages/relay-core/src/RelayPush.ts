// @effect-diagnostics-next-line nodeBuiltinImport:off -- Live Activity generations and alert ids use the Node CSPRNG and SHA-256.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import type {
  SelfHostedRelayApsEnvironment,
  SelfHostedRelayDeviceId,
  SelfHostedRelayDevicePushView,
} from "@t3tools/contracts/selfHostedRelay";
import {
  SELF_HOSTED_RELAY_PUSH_ALERT_FRESHNESS_MS,
  SELF_HOSTED_RELAY_PUSH_RECONCILE_MS,
  SELF_HOSTED_RELAY_PUSH_RETIRE_WINDOW_MS,
  type SelfHostedRelayPushEvent,
  type SelfHostedRelayPushFailureReason,
  type SelfHostedRelayPushStatus,
  selfHostedRelayPushPreferences,
} from "@t3tools/contracts/selfHostedRelayPush";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import { RelayActivity } from "./RelayActivity.ts";
import { makeAggregateState } from "./RelayActivityAggregate.ts";
import { RelayDiagnostics, type RelayDiagnosticInput } from "./RelayDiagnostics.ts";
import {
  alertCandidates,
  alertRowsForDevice,
  type RelayPushAlertCandidate,
} from "./RelayPushAlerts.ts";
import {
  androidActivityData,
  androidAlertData,
  androidRecipientData,
  apnsAlertPayload,
  chooseLiveActivityDelivery,
  fcmMessageBody,
  fitFcmData,
  jsonBytes,
  liveActivityPayload,
  type LiveActivityPayloadInput,
  notificationForRows,
  shouldUpdateLiveActivity,
  withRelayDeepLink,
} from "./RelayPushPayloads.ts";
import { RelayRuntime, type RelayPushTarget } from "./RelayRuntime.ts";
import { RelayStore, storageError } from "./RelayStore.ts";

/** One provider request, built and redacted by relay-core; the transport only signs and sends it. */
export type RelayPushRequest =
  | {
      readonly provider: "apns";
      readonly token: string;
      /** `bundleId` for alerts, `bundleId.push-type.liveactivity` for Live Activities. */
      readonly topic: string;
      readonly pushType: "alert" | "liveactivity";
      readonly priority: 5 | 10;
      /** Unix seconds for `apns-expiration`; absent lets APNs choose. */
      readonly expiration?: number;
      /** The JSON payload, already within APNs' 4 KB limit. */
      readonly body: Uint8Array;
      readonly environment: SelfHostedRelayApsEnvironment;
    }
  | {
      readonly provider: "fcm";
      /** Android application id; selects the Firebase project. */
      readonly appId: string;
      readonly token: string;
      /** The FCM v1 `messages:send` JSON body. */
      readonly body: Uint8Array;
    };

/** The app a request is for: what a transport's credentials must cover. */
export type RelayPushApp =
  | { readonly provider: "apns"; readonly bundleId: string }
  | { readonly provider: "fcm"; readonly appId: string };

export interface RelayPushResult {
  /** `uncertain`: the provider may have accepted it. Only idempotent ends and refreshes retry. */
  readonly status: "accepted" | "failed" | "uncertain";
  /** `unregistered` and `bad_token` clear the token that was used. */
  readonly reason?: SelfHostedRelayPushFailureReason;
  readonly apnsId?: string;
}

/**
 * Signs and sends one provider request. Implementations hold provider credentials, apply their
 * own deadline, and map every failure to a result; they never fail or retry.
 */
export class RelayPushTransport extends Context.Service<
  RelayPushTransport,
  {
    readonly providers: { readonly apns: boolean; readonly fcm: boolean };
    /** Whether `send` would attempt this app at all; unsupported devices are never planned. */
    readonly supports: (app: RelayPushApp) => boolean;
    readonly send: (request: RelayPushRequest) => Effect.Effect<RelayPushResult>;
  }
>()("@t3tools/relay-core/RelayPush/RelayPushTransport") {}

type OperationError = Effect.Error<ReturnType<RelayRuntime["Service"]["authorize"]>>;

/** The app identity a registered push identity is delivered through. */
const pushApp = (
  push: Pick<SelfHostedRelayDevicePushView, "platform"> &
    ({ readonly bundleId: string } | { readonly appId: string }),
): RelayPushApp =>
  "bundleId" in push
    ? { provider: "apns", bundleId: push.bundleId }
    : { provider: "fcm", appId: push.appId };

export class RelayPush extends Context.Service<
  RelayPush,
  {
    /** Provider configuration and active Live Activity generations, for relay-wide status readers. */
    readonly status: (
      credential: string,
    ) => Effect.Effect<SelfHostedRelayPushStatus, OperationError>;
    /** Whether this relay's push configuration can deliver to a registered push identity. */
    readonly deliverable: (push: SelfHostedRelayDevicePushView | undefined) => boolean;
    /** Recomputes every device now and waits for that pass and its provider sends to finish. */
    readonly reconcile: Effect.Effect<void>;
  }
>()("@t3tools/relay-core/RelayPush") {}

export interface RelayPushHandoff {
  readonly deviceId: SelfHostedRelayDeviceId;
  readonly epoch: number;
  readonly requests: ReadonlyArray<RelayPushRequest>;
}

export interface RelayPushOptions {
  /** Runs before each device's final authorization check; tests use it to race revocation. */
  readonly onBeforeHandoff?: (handoff: RelayPushHandoff) => Effect.Effect<void>;
  /** Overrides the 15 s reconcile interval. */
  readonly reconcileIntervalMs?: number;
}

// Publishers reconnect and resnapshot well within this after a relay restart.
const RESTART_GRACE_MS = 2 * 60 * 1_000;
const MAX_PENDING_CANDIDATES = 256;
const MAX_HANDOFF_ATTEMPTS = 8;
const MIN_START_IOS_MAJOR = 18;
// A start the provider definitely refuses waits for a new registration or this long.
const START_REFUSED_BACKOFF_MS = 60 * 60 * 1_000;
// A transient refusal (rate limit, provider outage) retries soon.
const START_RETRY_MS = 30_000;
const PERSISTENT_START_FAILURES = new Set<SelfHostedRelayPushFailureReason>([
  "unregistered",
  "bad_token",
  "payload_too_large",
  "auth",
]);
// Doubles after each abandoned start (no update token in the retire window), up to the cap.
const ABANDON_BACKOFF_MS = SELF_HOSTED_RELAY_PUSH_RETIRE_WINDOW_MS;
const MAX_ABANDON_BACKOFF_MS = 6 * 60 * 60 * 1_000;
// Ends and refreshes are idempotent: an unaccepted one is resent on a pass after this.
const RETRY_AFTER_MS = 10_000;
const ALERT_EXPIRATION_SECONDS = SELF_HOSTED_RELAY_PUSH_ALERT_FRESHNESS_MS / 1_000;

interface GenerationRow {
  readonly generation_id: string;
  readonly device_id: string;
  readonly bundle_id: string;
  readonly aps_environment: SelfHostedRelayApsEnvironment;
  readonly status: "starting" | "active" | "retiring";
  readonly update_token: string | null;
  readonly started_at: number;
  readonly retire_until: number | null;
}

interface CardRow {
  readonly device_id: string;
  readonly app_id: string;
  readonly fcm_token: string;
  readonly shown_at: number;
}

type TokenOwner =
  | { readonly kind: "alert" | "fcm"; readonly deviceId: SelfHostedRelayDeviceId }
  | {
      readonly kind: "start";
      readonly deviceId: SelfHostedRelayDeviceId;
      readonly generationId: string;
    }
  | { readonly kind: "activity"; readonly generationId: string };

interface Send {
  readonly request: RelayPushRequest;
  readonly event: SelfHostedRelayPushEvent;
  readonly deviceId: string;
  readonly environmentId?: EnvironmentId;
  readonly owner: TokenOwner | null;
  /** Routine refreshes record failures only, so they cannot crowd out history. */
  readonly quiet: boolean;
  /** For starts: the registration a refusal backs off. */
  readonly fingerprint?: string;
  /** A retryable send: no second copy is planned while this one is in flight. */
  readonly key?: string;
  readonly onResult?: (result: RelayPushResult) => Effect.Effect<void, SqlError>;
}

interface Plan {
  readonly sends: Array<Send>;
  readonly writes: Array<Effect.Effect<unknown, SqlError>>;
  readonly apply: Array<() => void>;
  readonly notes: Array<RelayDiagnosticInput>;
}

interface Delivered {
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly at: number;
}

const emptyPlan = (): Plan => ({ sends: [], writes: [], apply: [], notes: [] });

// Any registration change, including a token rotation, gives a device a fresh start.
const pushFingerprint = (push: NonNullable<RelayPushTarget["push"]>) => JSON.stringify(push);

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const tokenGone = (result: RelayPushResult) =>
  result.status === "failed" && (result.reason === "unregistered" || result.reason === "bad_token");

const make = Effect.fn("RelayPush.make")(function* (options: RelayPushOptions) {
  const runtime = yield* RelayRuntime;
  const activity = yield* RelayActivity;
  const diagnostics = yield* RelayDiagnostics;
  const transport = yield* RelayPushTransport;
  const { sql, relayId } = yield* RelayStore;
  const startedAt = yield* Clock.currentTimeMillis;
  const inflight = yield* FiberSet.make<void>();
  const wake = yield* Queue.sliding<void>(1);
  const waiters: Array<Deferred.Deferred<void>> = [];
  // Drained at the start of each pass. While a pass stalls, the bounded subscription overflows,
  // so a stalled worker loses alerts but never content: every pass recomputes from rows.
  const changeSubscription = yield* activity.subscribeChanges;
  // In memory and pruned with their rows and devices; a restart resends content once, never alerts.
  const delivered = new Map<string, Delivered>();
  const unsupported = new Map<string, string>();
  const startBackoff = new Map<string, { readonly fingerprint: string; readonly until: number }>();
  const abandons = new Map<string, { readonly count: number; readonly until: number }>();
  const retryAt = new Map<string, number>();
  const sending = new Set<string>();

  // Diagnostics are best effort: losing a history row must not change a delivery outcome.
  const diagnose = (entry: RelayDiagnosticInput) =>
    diagnostics.append(entry).pipe(
      Effect.catchTags({
        RelayStorageError: ({ reason }) =>
          Effect.logWarning("Relay diagnostics unavailable", { reason }),
      }),
    );

  const invalidate = (owner: TokenOwner, token: string) => {
    switch (owner.kind) {
      case "alert":
        return sql`UPDATE relay_device_push SET alert_token = NULL
          WHERE device_id = ${owner.deviceId} AND alert_token = ${token}`;
      case "start":
        return sql`UPDATE relay_device_push SET push_to_start_token = NULL
          WHERE device_id = ${owner.deviceId} AND push_to_start_token = ${token}`;
      case "fcm":
        return sql`UPDATE relay_device_push SET fcm_token = NULL
          WHERE device_id = ${owner.deviceId} AND fcm_token = ${token}`;
      case "activity":
        // The activity is gone on the device; forget its generation.
        return sql`DELETE FROM relay_push_activities
          WHERE generation_id = ${owner.generationId} AND update_token = ${token}`;
    }
  };

  const logCleanup = <A>(effect: Effect.Effect<A, SqlError>) =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.logWarning("Relay push state cleanup unavailable", {
            reason: storageError(cause).reason,
          }),
      }),
    );

  const deliver = Effect.fn("RelayPush.deliver")(function* (send: Send) {
    const result = yield* transport
      .send(send.request)
      .pipe(Effect.catchCause(() => Effect.succeed<RelayPushResult>({ status: "uncertain" })));
    const nowMs = yield* Clock.currentTimeMillis;
    if (send.key !== undefined) {
      sending.delete(send.key);
      if (result.status === "accepted") retryAt.delete(send.key);
      else retryAt.set(send.key, nowMs + RETRY_AFTER_MS);
    }
    const base = {
      deviceId: send.deviceId as SelfHostedRelayDeviceId,
      pushEvent: send.event,
      ...(send.environmentId === undefined ? {} : { environmentId: send.environmentId }),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    };
    if (result.status !== "accepted" || !send.quiet) {
      yield* diagnose({ kind: `push.${result.status}`, ...base });
    }
    const owner = send.owner;
    if (result.status === "failed" && owner?.kind === "start") {
      if (send.fingerprint !== undefined) {
        const persistent =
          result.reason !== undefined && PERSISTENT_START_FAILURES.has(result.reason);
        startBackoff.set(send.deviceId, {
          fingerprint: send.fingerprint,
          until: nowMs + (persistent ? START_REFUSED_BACKOFF_MS : START_RETRY_MS),
        });
      }
      // A refused start never produces an update token; free the device for the next start.
      yield* sql`DELETE FROM relay_push_activities WHERE generation_id = ${owner.generationId}`.pipe(
        logCleanup,
      );
    }
    if (send.onResult) yield* send.onResult(result).pipe(logCleanup);
    if (tokenGone(result) && owner !== null) {
      yield* invalidate(owner, send.request.token).pipe(
        Effect.mapError(storageError),
        Effect.andThen(diagnose({ kind: "push.token_invalidated", ...base })),
        Effect.catchTags({
          RelayStorageError: ({ reason }) =>
            Effect.logWarning("Relay push token cleanup unavailable", { reason }),
        }),
      );
    }
  });

  const commit = Effect.fn("RelayPush.commit")(function* (plan: Plan) {
    if (plan.writes.length > 0) {
      yield* sql
        .withTransaction(Effect.all(plan.writes, { discard: true }))
        .pipe(Effect.mapError(storageError));
    }
    for (const apply of plan.apply) apply();
    for (const note of plan.notes) yield* diagnose(note);
    for (const send of plan.sends) if (send.key !== undefined) sending.add(send.key);
    // Handoff runs uninterruptibly; the provider send itself must stay interruptible.
    for (const send of plan.sends)
      yield* FiberSet.run(inflight, Effect.interruptible(deliver(send)));
  });

  /** A retryable send for `key` may be planned now: none in flight and its retry delay passed. */
  const ready = (key: string, nowMs: number) =>
    !sending.has(key) && (retryAt.get(key) ?? 0) <= nowMs;

  const apnsLiveActivity = (
    app: { readonly bundleId: string; readonly environment: SelfHostedRelayApsEnvironment },
    token: string,
    input: LiveActivityPayloadInput,
  ): RelayPushRequest => {
    const { payload, priority } = liveActivityPayload(input);
    return {
      provider: "apns",
      token,
      topic: `${app.bundleId}.push-type.liveactivity`,
      pushType: "liveactivity",
      priority,
      body: jsonBytes(payload),
      environment: app.environment,
    };
  };
  const generationApp = (row: GenerationRow) => ({
    bundleId: row.bundle_id,
    environment: row.aps_environment,
  });

  /**
   * Ends a generation on its own token. The row stays retiring, token kept, until an end is
   * accepted, the token is gone or the retire window passes, so a failed end is resent.
   */
  const planEnd = (
    plan: Plan,
    row: GenerationRow,
    state: RelayAgentActivityAggregateState | null,
    nowMs: number,
  ) => {
    const generationId = row.generation_id;
    // Separate from the update key: an end never waits behind an in-flight update.
    const key = `end:${generationId}`;
    if (row.status !== "retiring") {
      plan.writes.push(sql`UPDATE relay_push_activities SET status = 'retiring',
        retire_until = ${nowMs + SELF_HOSTED_RELAY_PUSH_RETIRE_WINDOW_MS}
        WHERE generation_id = ${generationId}`);
    }
    plan.apply.push(() => delivered.delete(generationId));
    if (!ready(key, nowMs)) return;
    plan.sends.push({
      request: apnsLiveActivity(generationApp(row), row.update_token!, {
        event: "end",
        state,
        nowEpochSeconds: Math.floor(nowMs / 1_000),
      }),
      event: "la_end",
      deviceId: row.device_id,
      owner: null,
      quiet: false,
      key,
      onResult: (result) =>
        result.status === "accepted" || tokenGone(result)
          ? sql`DELETE FROM relay_push_activities WHERE generation_id = ${generationId}`
          : Effect.void,
    });
  };

  const androidClear = (plan: Plan, card: CardRow, nowMs: number) => {
    const key = `card:${card.device_id}`;
    if (!ready(key, nowMs)) return;
    const data = fitFcmData({
      t3_kind: "agent_activity",
      ...androidRecipientData(relayId, card.device_id),
      updated_at: String(nowMs),
      ...androidActivityData(null),
    });
    plan.sends.push({
      request: {
        provider: "fcm",
        appId: card.app_id,
        token: card.fcm_token,
        body: jsonBytes(
          fcmMessageBody({ token: card.fcm_token, appId: card.app_id, data, alert: false }),
        ),
      },
      event: "fcm",
      deviceId: card.device_id,
      owner: null,
      quiet: true,
      key,
      onResult: (result) =>
        result.status === "accepted" || tokenGone(result)
          ? sql`DELETE FROM relay_push_android_cards
              WHERE device_id = ${card.device_id} AND fcm_token = ${card.fcm_token}`.pipe(
              Effect.andThen(
                Effect.sync(() => delivered.set(card.device_id, { aggregate: null, at: nowMs })),
              ),
            )
          : Effect.void,
    });
  };

  const planDevice = (
    target: RelayPushTarget,
    generations: ReadonlyArray<GenerationRow>,
    card: CardRow | undefined,
    candidates: ReadonlyArray<RelayPushAlertCandidate>,
    nowMs: number,
  ): Plan => {
    const plan = emptyPlan();
    const { deviceId } = target;
    const app = target.push === null ? null : pushApp(target.push);
    const supported = app !== null && transport.supports(app);
    // An app the push config does not cover is planned as if it had no push identity.
    const push = supported ? target.push : null;
    const fingerprint = target.push === null ? "" : pushFingerprint(target.push);
    if (app !== null && !supported && unsupported.get(deviceId) !== fingerprint) {
      plan.notes.push({ kind: "push.unsupported", deviceId });
      plan.apply.push(() => unsupported.set(deviceId, fingerprint));
    } else if (supported && unsupported.has(deviceId)) {
      plan.apply.push(() => unsupported.delete(deviceId));
    }
    const backoff = startBackoff.get(deviceId);
    const abandon = abandons.get(deviceId);
    // A start whose update token never arrived (dismissed, or never displayed) is abandoned.
    const abandoned = generations.filter(
      (row) =>
        row.status === "starting" &&
        row.update_token === null &&
        nowMs - row.started_at >= SELF_HOSTED_RELAY_PUSH_RETIRE_WINDOW_MS,
    );
    // Abandoning one never starts its replacement in the same pass.
    const startBackedOff =
      abandoned.length > 0 ||
      (backoff !== undefined && backoff.fingerprint === fingerprint && nowMs < backoff.until) ||
      (abandon !== undefined && nowMs < abandon.until);
    const preferences = selfHostedRelayPushPreferences(target.registration.preferences);
    const environmentIds = new Set(target.environmentIds);
    const aggregate = makeAggregateState({
      activeStates: activity.rows(target.environmentIds).map(withRelayDeepLink),
      terminalState: null,
      nowMs,
    });
    const alertRows = alertRowsForDevice({
      candidates,
      environmentIds,
      preferences,
      isCurrent: activity.isCurrent,
      nowMs,
    });
    const nowSeconds = Math.floor(nowMs / 1_000);
    const alertEnvironment =
      alertRows.length === 1 ? { environmentId: alertRows[0]!.environmentId } : {};
    // Something shown before a restart outlives empty rows only while an entitled source has not
    // resnapshotted yet; with no entitled source left it ends at once.
    const awaitingSnapshot = (shownAt: number) =>
      shownAt < startedAt &&
      nowMs - startedAt < RESTART_GRACE_MS &&
      target.environmentIds.some((environmentId) => !activity.hasSnapshot(environmentId));

    const ios = push?.platform === "ios" ? push : null;
    for (const row of abandoned) {
      plan.writes.push(
        sql`DELETE FROM relay_push_activities WHERE generation_id = ${row.generation_id}`,
      );
      plan.apply.push(() => delivered.delete(row.generation_id));
    }
    if (abandoned.length > 0) {
      const count = (abandon?.count ?? 0) + 1;
      plan.apply.push(() =>
        abandons.set(deviceId, {
          count,
          until: nowMs + Math.min(ABANDON_BACKOFF_MS * 2 ** (count - 1), MAX_ABANDON_BACKOFF_MS),
        }),
      );
    }
    const live = generations.filter((row) => row.status !== "retiring" && !abandoned.includes(row));
    const current = ios ? live[0] : undefined;
    if (current?.update_token != null && abandon !== undefined) {
      // A displayed activity proves the device accepts starts again.
      plan.apply.push(() => abandons.delete(deviceId));
    }
    const holdEmpty =
      aggregate === null && current !== undefined && awaitingSnapshot(current.started_at);
    // Generations that are not the device's single current activity, including every generation
    // of a device that no longer has an iOS push identity: these can only be ended.
    const closing = [
      ...generations.filter((row) => row.status === "retiring"),
      ...live.filter((row) => row !== current),
    ];

    if (ios) {
      const notification = notificationForRows(alertRows);
      if (notification && ios.alertToken) {
        plan.sends.push({
          request: {
            provider: "apns",
            token: ios.alertToken,
            topic: ios.bundleId,
            pushType: "alert",
            priority: 10,
            expiration: nowSeconds + ALERT_EXPIRATION_SECONDS,
            body: jsonBytes(apnsAlertPayload(notification)),
            environment: ios.apsEnvironment,
          },
          event: "alert",
          deviceId,
          ...alertEnvironment,
          owner: { kind: "alert", deviceId },
          quiet: false,
        });
      }
      const last = current ? delivered.get(current.generation_id) : undefined;
      const decision = chooseLiveActivityDelivery({
        enabled: preferences.ongoingActivity && ios.liveActivityProtocol === 1,
        canStart:
          ios.pushToStartToken !== undefined &&
          ios.iosMajorVersion >= MIN_START_IOS_MAJOR &&
          !startBackedOff,
        aggregate,
        holdEmpty,
        current: current
          ? {
              updateToken: current.update_token,
              lastAggregate: last?.aggregate ?? null,
              lastDeliveryAtMs: last?.at ?? null,
            }
          : null,
        nowMs,
      });
      switch (decision.kind) {
        case "start": {
          const generationId = NodeCrypto.randomUUID();
          plan.writes.push(sql`INSERT INTO relay_push_activities
            (generation_id, device_id, bundle_id, aps_environment, status, started_at) VALUES
            (${generationId}, ${deviceId}, ${ios.bundleId}, ${ios.apsEnvironment}, 'starting',
              ${nowMs})`);
          plan.sends.push({
            request: apnsLiveActivity(
              { bundleId: ios.bundleId, environment: ios.apsEnvironment },
              ios.pushToStartToken!,
              {
                event: "start",
                generation: generationId,
                state: decision.aggregate,
                nowEpochSeconds: nowSeconds,
              },
            ),
            event: "la_start",
            deviceId,
            owner: { kind: "start", deviceId, generationId },
            fingerprint,
            quiet: false,
            onResult: (result) =>
              Effect.sync(() => {
                if (result.status === "accepted") {
                  delivered.set(generationId, { aggregate: decision.aggregate, at: nowMs });
                }
              }),
          });
          break;
        }
        case "update": {
          const generationId = current!.generation_id;
          if (!ready(generationId, nowMs)) break;
          plan.sends.push({
            request: apnsLiveActivity(generationApp(current!), current!.update_token!, {
              event: "update",
              state: decision.aggregate,
              nowEpochSeconds: nowSeconds,
            }),
            event: "la_update",
            deviceId,
            owner: { kind: "activity", generationId },
            quiet: true,
            key: generationId,
            // Only an accepted update is a baseline; anything else is recomputed and resent.
            onResult: (result) =>
              Effect.sync(() => {
                if (result.status === "accepted") {
                  delivered.set(generationId, { aggregate: decision.aggregate, at: nowMs });
                }
              }),
          });
          break;
        }
        case "end":
          planEnd(plan, current!, decision.aggregate, nowMs);
          break;
        case "retire":
          closing.push(current!);
          break;
        case "none":
          break;
      }
    }

    for (const row of closing) {
      if (row.update_token === null) {
        if (row.status !== "retiring") {
          plan.writes.push(sql`UPDATE relay_push_activities SET status = 'retiring',
            retire_until = ${nowMs + SELF_HOSTED_RELAY_PUSH_RETIRE_WINDOW_MS}
            WHERE generation_id = ${row.generation_id}`);
          plan.apply.push(() => delivered.delete(row.generation_id));
        } else if ((row.retire_until ?? 0) < nowMs) {
          plan.writes.push(
            sql`DELETE FROM relay_push_activities WHERE generation_id = ${row.generation_id}`,
          );
        }
      } else if (
        !transport.supports({ provider: "apns", bundleId: row.bundle_id }) ||
        (row.status === "retiring" && (row.retire_until ?? 0) < nowMs)
      ) {
        // The transport would refuse the end, or its retry window is over: stop trying.
        plan.writes.push(
          sql`DELETE FROM relay_push_activities WHERE generation_id = ${row.generation_id}`,
        );
        plan.apply.push(() => delivered.delete(row.generation_id));
      } else {
        planEnd(plan, row, null, nowMs);
      }
    }

    const android =
      push?.platform === "android" &&
      push.fcmToken !== undefined &&
      push.notificationPermission === "granted"
        ? push
        : null;
    if (android) {
      const displayed = preferences.ongoingActivity ? aggregate : null;
      const alert = androidAlertData(alertRows);
      const last = delivered.get(deviceId);
      const key = `card:${deviceId}`;
      const hold = displayed === null && card !== undefined && awaitingSnapshot(card.shown_at);
      const refresh =
        ready(key, nowMs) &&
        (displayed
          ? shouldUpdateLiveActivity({
              previousAggregate: last?.aggregate ?? null,
              nextAggregate: displayed,
              lastDeliveryAtMs: last?.at ?? null,
              nowMs,
            })
          : card !== undefined && !hold);
      if (alert || refresh) {
        const token = android.fcmToken!;
        const data = fitFcmData({
          t3_kind: "agent_activity",
          ...androidRecipientData(relayId, deviceId),
          updated_at: String(nowMs),
          ...androidActivityData(displayed),
          ...(alert ? { ...alert, alert_id: sha256(alert.alert_id) } : {}),
        });
        plan.sends.push({
          request: {
            provider: "fcm",
            appId: android.appId,
            token,
            body: jsonBytes(fcmMessageBody({ token, appId: android.appId, data, alert: !!alert })),
          },
          event: alert ? "alert" : "fcm",
          deviceId,
          ...(alert ? alertEnvironment : {}),
          owner: { kind: "fcm", deviceId },
          quiet: !alert,
          ...(alert ? {} : { key }),
          onResult: (result) => {
            if (result.status !== "accepted") return Effect.void;
            delivered.set(deviceId, { aggregate: displayed, at: nowMs });
            // The stored card is what a revocation or restart must still clear.
            return displayed === null
              ? sql`DELETE FROM relay_push_android_cards WHERE device_id = ${deviceId}`
              : sql`INSERT INTO relay_push_android_cards (device_id, app_id, fcm_token, shown_at)
                  VALUES (${deviceId}, ${android.appId}, ${token}, ${nowMs})
                  ON CONFLICT(device_id) DO UPDATE SET app_id = excluded.app_id,
                    fcm_token = excluded.fcm_token, shown_at = excluded.shown_at`;
          },
        });
      }
    } else if (card !== undefined) {
      // No usable Android identity remains (revoked, unregistered or unsupported).
      if (transport.supports({ provider: "fcm", appId: card.app_id })) {
        androidClear(plan, card, nowMs);
      } else {
        plan.writes.push(sql`DELETE FROM relay_push_android_cards WHERE device_id = ${deviceId}`);
      }
    }
    return plan;
  };

  const readGenerations = sql<GenerationRow>`
    SELECT generation_id, device_id, bundle_id, aps_environment, status, update_token,
      started_at, retire_until
    FROM relay_push_activities ORDER BY started_at, generation_id
  `;
  const readCards = sql<CardRow>`SELECT * FROM relay_push_android_cards`;

  const isEmpty = (plan: Plan) =>
    plan.sends.length === 0 &&
    plan.writes.length === 0 &&
    plan.apply.length === 0 &&
    plan.notes.length === 0;

  const prune = (deviceIds: ReadonlySet<string>, generationIds: ReadonlySet<string>) => {
    for (const map of [unsupported, startBackoff, abandons]) {
      for (const key of map.keys()) if (!deviceIds.has(key)) map.delete(key);
    }
    for (const map of [delivered, retryAt]) {
      for (const key of map.keys()) {
        const id = key.replace(/^(?:card|end):/u, "");
        if (!deviceIds.has(id) && !generationIds.has(id)) map.delete(key);
      }
    }
  };

  const revokedTarget = (deviceId: string): RelayPushTarget => ({
    deviceId: deviceId as SelfHostedRelayDeviceId,
    registration: {
      version: 1,
      relayId,
      deviceId: deviceId as SelfHostedRelayDeviceId,
      label: "revoked",
      preferences: {
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        alerts: { approval: false, input: false, completion: false, failure: false },
        environments: { kind: "selected", environmentIds: [] },
      },
    },
    environmentIds: [],
    push: null,
  });

  const iterate = Effect.fn("RelayPush.iterate")(function* (
    candidates: ReadonlyArray<RelayPushAlertCandidate>,
  ) {
    const done = new Set<string>();
    for (let attempt = 0; attempt < MAX_HANDOFF_ATTEMPTS; attempt++) {
      const { epoch, targets } = yield* runtime.pushTargets();
      const generations = new Map<string, Array<GenerationRow>>();
      const generationIds = new Set<string>();
      for (const row of yield* readGenerations.pipe(Effect.mapError(storageError))) {
        generations.set(row.device_id, [...(generations.get(row.device_id) ?? []), row]);
        generationIds.add(row.generation_id);
      }
      const cards = new Map(
        (yield* readCards.pipe(Effect.mapError(storageError))).map((card) => [
          card.device_id,
          card,
        ]),
      );
      const nowMs = yield* Clock.currentTimeMillis;
      prune(
        new Set([
          ...targets.map((target) => target.deviceId),
          ...generations.keys(),
          ...cards.keys(),
        ]),
        generationIds,
      );
      let stale = false;
      for (const target of targets) {
        const owned = generations.get(target.deviceId) ?? [];
        const card = cards.get(target.deviceId);
        generations.delete(target.deviceId);
        cards.delete(target.deviceId);
        if (done.has(target.deviceId)) continue;
        const plan = planDevice(target, owned, card, candidates, nowMs);
        if (isEmpty(plan)) {
          done.add(target.deviceId);
          continue;
        }
        yield* (
          options.onBeforeHandoff?.({
            deviceId: target.deviceId,
            epoch,
            requests: plan.sends.map((send) => send.request),
          }) ?? Effect.void
        );
        const handed = yield* runtime.pushHandoff(epoch, commit(plan));
        if (Option.isNone(handed)) {
          yield* diagnose({ kind: "push.dropped_stale_access", deviceId: target.deviceId });
          stale = true;
          break;
        }
        done.add(target.deviceId);
      }
      if (stale) continue;
      // Devices that were revoked or unregistered: their activities and cards end contentlessly.
      for (const deviceId of new Set([...generations.keys(), ...cards.keys()])) {
        const plan = planDevice(
          revokedTarget(deviceId),
          generations.get(deviceId) ?? [],
          cards.get(deviceId),
          [],
          nowMs,
        );
        if (!isEmpty(plan)) yield* commit(plan);
      }
      return;
    }
    yield* Effect.logWarning("Relay push access kept changing; deferring to the next pass");
  });
  const pass = Effect.gen(function* () {
    yield* Queue.take(wake);
    const nowMs = yield* Clock.currentTimeMillis;
    const candidates: Array<RelayPushAlertCandidate> = [];
    for (const change of yield* PubSub.takeUpTo(changeSubscription, Number.MAX_SAFE_INTEGER)) {
      for (const candidate of alertCandidates(change, nowMs)) {
        // Beyond the cap the newest alerts drop; reconciliation still converges content.
        if (candidates.length < MAX_PENDING_CANDIDATES) {
          candidates.push({ ...candidate, state: withRelayDeepLink(candidate.state) });
        }
      }
    }
    const settled = waiters.splice(0);
    yield* iterate(candidates).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Relay push pass failed", cause)),
    );
    if (settled.length > 0) {
      yield* FiberSet.awaitEmpty(inflight);
      for (const waiter of settled) Deferred.doneUnsafe(waiter, Effect.void);
    }
  });

  const signal = () => Queue.offerUnsafe(wake, undefined);

  // Only wakes the worker; the worker reads the changes themselves from its own subscription.
  yield* activity.changes.pipe(
    Stream.runForEach(() => Effect.sync(signal)),
    Effect.forkScoped,
  );
  yield* runtime.accessChanges.pipe(
    Stream.runForEach(() => Effect.sync(signal)),
    Effect.forkScoped,
  );
  yield* Effect.sleep(options.reconcileIntervalMs ?? SELF_HOSTED_RELAY_PUSH_RECONCILE_MS).pipe(
    Effect.andThen(Effect.sync(signal)),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* pass.pipe(Effect.forever, Effect.forkScoped);
  // The first pass after start ends or retires anything a restart left behind.
  signal();

  const status = Effect.fn("RelayPush.status")(function* (credential: string) {
    yield* runtime.authorize(credential, [{ kind: "status.read" }]);
    const [row] = yield* sql<{ total: number }>`
      SELECT count(*) AS total FROM relay_push_activities WHERE status <> 'retiring'
    `.pipe(Effect.mapError(storageError));
    return {
      version: 1,
      apns: { configured: transport.providers.apns },
      fcm: { configured: transport.providers.fcm },
      activeGenerations: row?.total ?? 0,
    } satisfies SelfHostedRelayPushStatus;
  });

  const reconcile = Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    waiters.push(done);
    signal();
    yield* Deferred.await(done);
  });

  const deliverable = (push: SelfHostedRelayDevicePushView | undefined) =>
    push !== undefined && transport.supports(pushApp(push));

  return RelayPush.of({ status, deliverable, reconcile });
});

/**
 * Requires `RelayRuntime`, `RelayStore`, `RelayActivity`, `RelayDiagnostics` and a
 * `RelayPushTransport`. Without provider configuration, do not build it: tokens are still stored.
 */
export const layerWith = (options: RelayPushOptions) => Layer.effect(RelayPush, make(options));
export const layer = layerWith({});
