import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import type { SelfHostedRelayPushFailureReason } from "@t3tools/contracts/selfHostedRelayPush";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

import {
  activityPhasePriority,
  agentActivityExpiresAt,
  MAX_SUMMARY_TEXT_LENGTH,
  sanitizeDeepLink,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
  truncateText,
} from "./RelayActivityAggregate.ts";
import { rowPhasesChanged } from "./RelayPushAlerts.ts";

const APNS_MAX_PAYLOAD_BYTES = 4096;
const FCM_FITTED_DATA_BYTES = 3800;
/** The widget extension's ActivityKit attributes type; push-to-start names it. */
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "LiveActivityAttributes";
const LIVE_ACTIVITY_NAME = "AgentActivity";
// Event-only updates can leave healthy agents silent for minutes.
const STALE_AFTER_SECONDS = 10 * 60;
const DISMISS_AFTER_SECONDS = 5 * 60;
// Without final content, the card freezes at stale state; dismiss it promptly.
const CONTENTLESS_DISMISS_AFTER_SECONDS = 15;
const MIN_FITTED_TEXT_LENGTH = 8;
const MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS = 15_000;

const encoder = new TextEncoder();
export const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value));

/** Publisher-supplied links are not trusted; the relay routes taps to the source thread. */
const relayDeepLink = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;

export const withRelayDeepLink = (state: RelayAgentActivityState): RelayAgentActivityState => ({
  ...state,
  deepLink: relayDeepLink(state.environmentId, state.threadId),
});

export interface RelayPushAlert {
  readonly title: string;
  readonly body: string;
}

export interface RelayPushNotification extends RelayPushAlert {
  readonly environmentId: string;
  readonly threadId: string;
  readonly deepLink: string;
}

const isAttentionPhase = (phase: string) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";

function alertForActivityRows(
  rows: ReadonlyArray<RelayAgentActivityAggregateRow>,
): RelayPushAlert | null {
  const first = rows[0];
  if (!first) return null;
  if (rows.length === 1) {
    return { title: first.threadTitle, body: `${first.status}: ${first.projectTitle}` };
  }
  return {
    title: `${rows.length} agents ${isAttentionPhase(first.phase) ? "need attention" : "finished"}`,
    body: rows.map((row) => row.threadTitle).join(", "),
  };
}

/** One alert for the rows a device may see; a group routes to the overview. */
export function notificationForRows(
  rows: ReadonlyArray<RelayAgentActivityAggregateRow>,
): RelayPushNotification | null {
  const alert = alertForActivityRows(rows);
  const first = rows[0];
  if (!alert || !first) return null;
  const single = rows.length === 1;
  return {
    title: truncateText(alert.title, MAX_SUMMARY_TEXT_LENGTH),
    body: truncateText(alert.body, MAX_SUMMARY_TEXT_LENGTH),
    environmentId: single ? first.environmentId : "",
    threadId: single ? first.threadId : "",
    deepLink: single ? sanitizeDeepLink(first.deepLink) : "/",
  };
}

const notificationThreadId = (notification: RelayPushNotification) =>
  notification.threadId.length > 0
    ? `${notification.environmentId}/${notification.threadId}`
    : "t3-agent-alerts";

/** APNs `alert` push body. Expo iOS exposes `body` as the notification's data. */
export function apnsAlertPayload(notification: RelayPushNotification) {
  return {
    aps: {
      alert: { title: notification.title, body: notification.body },
      sound: "default",
      "thread-id": notificationThreadId(notification),
    },
    body: {
      environmentId: notification.environmentId,
      threadId: notification.threadId,
      deepLink: notification.deepLink,
    },
  };
}

const contentState = (state: RelayAgentActivityAggregateState) => ({
  name: LIVE_ACTIVITY_NAME,
  props: JSON.stringify(state),
});

export type LiveActivityPayloadInput =
  | {
      readonly event: "start";
      /** Carried in the `generation` attribute so a late update token finds its own activity. */
      readonly generation: string;
      readonly state: RelayAgentActivityAggregateState;
      readonly nowEpochSeconds: number;
    }
  | {
      readonly event: "update";
      readonly state: RelayAgentActivityAggregateState;
      readonly alert?: RelayPushAlert | null;
      readonly nowEpochSeconds: number;
    }
  | {
      readonly event: "end";
      /** `null` ends contentlessly, with no stale titles or tap target. */
      readonly state: RelayAgentActivityAggregateState | null;
      readonly nowEpochSeconds: number;
    };

export interface LiveActivityPayload {
  readonly priority: 5 | 10;
  readonly payload: unknown;
}

// A redacted start banner: push-to-start needs an alert, which must not name a thread.
const START_ALERT = { title: "T3 Code", body: "Agent work in progress" } as const;

function buildLiveActivityPayload(input: LiveActivityPayloadInput): LiveActivityPayload {
  const timestamp = input.nowEpochSeconds;
  switch (input.event) {
    case "start":
      return {
        priority: 10,
        payload: {
          aps: {
            timestamp,
            event: "start",
            "attributes-type": LIVE_ACTIVITY_ATTRIBUTES_TYPE,
            attributes: { generation: input.generation },
            "content-state": contentState(input.state),
            "stale-date": timestamp + STALE_AFTER_SECONDS,
            alert: START_ALERT,
          },
        },
      };
    case "update":
      return {
        priority: input.alert ? 10 : 5,
        payload: {
          aps: {
            timestamp,
            event: "update",
            ...(input.alert
              ? { alert: { title: input.alert.title, body: input.alert.body, sound: "default" } }
              : {}),
            "content-state": contentState(input.state),
            "stale-date": timestamp + STALE_AFTER_SECONDS,
          },
        },
      };
    case "end":
      return {
        priority: 10,
        payload: {
          aps: {
            timestamp,
            event: "end",
            ...(input.state ? { "content-state": contentState(input.state) } : {}),
            "dismissal-date":
              timestamp + (input.state ? DISMISS_AFTER_SECONDS : CONTENTLESS_DISMISS_AFTER_SECONDS),
          },
        },
      };
  }
}

const fitsApns = (payload: unknown) => jsonBytes(payload).byteLength <= APNS_MAX_PAYLOAD_BYTES;

// Text caps count characters, so multibyte titles can overflow APNs' 4 KB limit. Shorten titles
// and alert text until the encoded payload fits. Links and ids can't shrink, so if the shortest
// text still overflows, drop the last (lowest-priority) row and fit again.
export function liveActivityPayload(input: LiveActivityPayloadInput): LiveActivityPayload {
  let built = buildLiveActivityPayload(input);
  const state = input.state;
  if (state === null) return built;
  const alert = input.event === "update" ? input.alert : null;
  let rowCount = state.activities.length;
  let maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
  while (!fitsApns(built.payload) && (rowCount > 0 || maxTextLength > MIN_FITTED_TEXT_LENGTH)) {
    if (maxTextLength > MIN_FITTED_TEXT_LENGTH) {
      maxTextLength = Math.floor(maxTextLength * 0.8);
    } else {
      rowCount -= 1;
      maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
    }
    const length = maxTextLength;
    const fitted: RelayAgentActivityAggregateState = {
      ...state,
      activities: state.activities.slice(0, rowCount).map((row) => ({
        ...row,
        projectTitle: truncateText(row.projectTitle, length),
        threadTitle: truncateText(row.threadTitle, length),
        modelTitle: truncateText(row.modelTitle, length),
      })),
    };
    built = buildLiveActivityPayload(
      input.event === "update"
        ? {
            ...input,
            state: fitted,
            alert: alert
              ? { title: truncateText(alert.title, length), body: truncateText(alert.body, length) }
              : null,
          }
        : { ...input, state: fitted },
    );
  }
  return built;
}

const aggregateNeedsAttention = (aggregate: RelayAgentActivityAggregateState) =>
  aggregate.activities.some((row) => isAttentionPhase(row.phase));

/** Port of ApnsDeliveries' throttle: 15 s minimum, immediate for count, attention or phase changes. */
export function shouldUpdateLiveActivity(input: {
  readonly previousAggregate: RelayAgentActivityAggregateState | null;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly lastDeliveryAtMs: number | null;
  readonly nowMs: number;
}): boolean {
  if (!input.previousAggregate) return true;
  if (JSON.stringify(input.previousAggregate) === JSON.stringify(input.nextAggregate)) return false;
  if (input.previousAggregate.activeCount !== input.nextAggregate.activeCount) return true;
  if (aggregateNeedsAttention(input.nextAggregate)) return true;
  // Phase and row changes may be the last update until the next transition.
  if (rowPhasesChanged(input.previousAggregate, input.nextAggregate)) return true;
  return (
    input.lastDeliveryAtMs === null ||
    input.nowMs - input.lastDeliveryAtMs >= MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS
  );
}

export type LiveActivityDelivery =
  | { readonly kind: "none" }
  | { readonly kind: "start"; readonly aggregate: RelayAgentActivityAggregateState }
  | { readonly kind: "update"; readonly aggregate: RelayAgentActivityAggregateState }
  | { readonly kind: "end"; readonly aggregate: RelayAgentActivityAggregateState | null }
  /** The activity must close but has no update token yet: keep minimal state to end it later. */
  | { readonly kind: "retire" };

/**
 * Self-hosted counterpart of ApnsDeliveries' `chooseLiveActivityDelivery`: activities start only
 * by push-to-start and each generation is ended on its own update token.
 */
export function chooseLiveActivityDelivery(input: {
  /** Ongoing activity is enabled and the device can display one. */
  readonly enabled: boolean;
  readonly canStart: boolean;
  readonly aggregate: RelayAgentActivityAggregateState | null;
  /** An empty aggregate may be a restart before publishers resnapshot; keep the activity. */
  readonly holdEmpty: boolean;
  readonly current: {
    readonly updateToken: string | null;
    readonly lastAggregate: RelayAgentActivityAggregateState | null;
    readonly lastDeliveryAtMs: number | null;
  } | null;
  readonly nowMs: number;
}): LiveActivityDelivery {
  const { aggregate, current } = input;
  if (current === null) {
    return input.enabled && input.canStart && aggregate !== null && aggregate.activeCount > 0
      ? { kind: "start", aggregate }
      : { kind: "none" };
  }
  const close = (state: RelayAgentActivityAggregateState | null): LiveActivityDelivery =>
    current.updateToken === null ? { kind: "retire" } : { kind: "end", aggregate: state };
  if (!input.enabled) return close(null);
  if (aggregate === null) return input.holdEmpty ? { kind: "none" } : close(null);
  // Every source finished: end with the terminal rows and the normal dismissal deadline.
  if (aggregate.activeCount === 0) return close(aggregate);
  if (current.updateToken === null) return { kind: "none" };
  return shouldUpdateLiveActivity({
    previousAggregate: current.lastAggregate,
    nextAggregate: aggregate,
    lastDeliveryAtMs: current.lastDeliveryAtMs,
    nowMs: input.nowMs,
  })
    ? { kind: "update", aggregate }
    : { kind: "none" };
}

/** Lets the device drop pushes for a relay it left without FCM seeing the relay id. */
export function androidRecipientData(relayId: string, deviceId: string) {
  return { device_id: deviceId, user_hash: hashTelemetryId(`${relayId}:${deviceId}`) };
}

export function androidActivityData(aggregate: RelayAgentActivityAggregateState | null) {
  const rows = [...(aggregate?.activities ?? [])].sort(
    (a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase),
  );
  const activeCount = aggregate?.activeCount ?? 0;
  const attentionCount = rows.filter((row) => activityPhasePriority(row.phase) === 0).length;
  const failed = rows.some((row) => row.phase === "failed");
  const clean = (value: string) => value.replace(/\s+/g, " ").trim();
  const lines = rows.map((row) =>
    [row.status, clean(row.threadTitle), clean(row.projectTitle)].join("\t"),
  );
  const hero = rows[0];
  const title =
    activeCount > 0
      ? `${activeCount} active agent${activeCount === 1 ? "" : "s"}${attentionCount ? ` · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : ""}`
      : failed
        ? "Agent work failed"
        : "Agent work completed";
  const expiresAt = Math.max(
    0,
    ...rows.map((row) =>
      row.phase === "completed" || row.phase === "failed"
        ? Date.parse(row.updatedAt) + TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS
        : agentActivityExpiresAt(row),
    ),
  );
  return {
    active: String(activeCount > 0),
    activity_chip: activeCount > 0 ? (attentionCount > 0 ? "Review" : "Active") : "",
    activity_title: title,
    activity_phase: hero?.phase ?? "",
    activity_active_count: String(activeCount),
    activity_attention_count: String(attentionCount),
    activity_body: hero
      ? `${hero.status}: ${clean(hero.threadTitle)} · ${clean(hero.projectTitle)}`
      : "",
    ...Object.fromEntries(lines.map((line, index) => [`activity_line_${index}`, line])),
    activity_path: rows[0]?.deepLink ?? "/",
    activity_expires_at: String(expiresAt),
  };
}

/** Android alert fields; the id is hashed by the caller to stay within budget. */
export function androidAlertData(rows: ReadonlyArray<RelayAgentActivityAggregateRow>) {
  const notification = notificationForRows(rows);
  const first = rows[0];
  if (!notification || !first) return null;
  if (rows.length === 1) {
    return {
      alert_id: JSON.stringify([first.environmentId, first.threadId, first.phase, first.updatedAt]),
      alert_group: JSON.stringify([first.environmentId, first.threadId]),
      alert_title: notification.title,
      alert_body: notification.body,
      alert_path: notification.deepLink,
    };
  }
  return {
    // Stable group IDs let the native handler deduplicate across rows in any order.
    alert_id: JSON.stringify(
      rows
        .map((row) => [row.environmentId, row.threadId, row.phase, row.updatedAt])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ),
    alert_title: notification.title,
    alert_body: notification.body,
    alert_path: "/",
  };
}

/** Keep Unicode, escaping and grouped alerts within FCM's 4 KB data budget. */
export function fitFcmData(input: Readonly<Record<string, string>>): Record<string, string> {
  const data = { ...input };
  const textKeys = Object.keys(data).filter(
    (key) => key.endsWith("_body") || key.endsWith("_title") || key.startsWith("activity_line_"),
  );
  while (jsonBytes(data).length > FCM_FITTED_DATA_BYTES) {
    const key = textKeys.sort(
      (a, b) => encoder.encode(data[b]!).length - encoder.encode(data[a]!).length,
    )[0];
    if (!key) break;
    if (data[key]!.length <= 8) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    const parts = key.startsWith("activity_line_") ? data[key]!.split("\t") : [data[key]!];
    const part = parts.length === 3 ? (parts[1]!.length > parts[2]!.length ? 1 : 2) : 0;
    const characters = Array.from(parts[part]!);
    // Five characters would become four plus the ellipsis and never shrink.
    if (characters.length <= 5) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    parts[part] =
      characters
        .slice(0, Math.floor(characters.length * 0.8))
        .join("")
        .trimEnd() + "…";
    data[key] = parts.join("\t");
  }
  return data;
}

/** FCM HTTP v1 `messages:send` body for one data message. */
export function fcmMessageBody(input: {
  readonly token: string;
  readonly appId: string;
  readonly data: Readonly<Record<string, string>>;
  readonly alert: boolean;
}) {
  return {
    message: {
      token: input.token,
      data: input.data,
      android: {
        priority: "HIGH",
        ttl: "300s",
        ...(!input.alert ? { collapse_key: "t3-agent-activity" } : {}),
        restricted_package_name: input.appId,
      },
    },
  };
}

const PERMANENT_APNS_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
]);

export interface RelayPushProviderOutcome {
  readonly status: "accepted" | "failed" | "uncertain";
  readonly reason?: SelfHostedRelayPushFailureReason;
}

/** Maps an APNs HTTP response to a delivery outcome; 410 and permanent 400s clear the token. */
export function classifyApnsResponse(status: number, reason?: string): RelayPushProviderOutcome {
  if (status >= 200 && status < 300) return { status: "accepted" };
  if (status === 410 || (status === 400 && reason === "Unregistered")) {
    return { status: "failed", reason: "unregistered" };
  }
  if (status === 400 && reason !== undefined && PERMANENT_APNS_TOKEN_REASONS.has(reason)) {
    return { status: "failed", reason: "bad_token" };
  }
  if (status === 413 || reason === "PayloadTooLarge") {
    return { status: "failed", reason: "payload_too_large" };
  }
  if (status === 403) return { status: "failed", reason: "auth" };
  if (status === 429) return { status: "failed", reason: "rate_limited" };
  return { status: status >= 500 ? "uncertain" : "failed", reason: "provider_error" };
}

/** Maps an FCM v1 response (status plus `FcmError.errorCode`) to a delivery outcome. */
export function classifyFcmResponse(status: number, errorCode?: string): RelayPushProviderOutcome {
  if (status >= 200 && status < 300) return { status: "accepted" };
  // Only UNREGISTERED proves the token is dead; a 404 or INVALID_ARGUMENT can be our payload.
  if (errorCode === "UNREGISTERED") return { status: "failed", reason: "unregistered" };
  if (status === 401 || status === 403 || errorCode === "SENDER_ID_MISMATCH") {
    return { status: "failed", reason: "auth" };
  }
  if (status === 429 || errorCode === "QUOTA_EXCEEDED") {
    return { status: "failed", reason: "rate_limited" };
  }
  return { status: status >= 500 ? "uncertain" : "failed", reason: "provider_error" };
}
