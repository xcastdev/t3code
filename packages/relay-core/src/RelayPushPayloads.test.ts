import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";

import { sanitizeRow } from "./RelayActivityAggregate.ts";
import {
  androidActivityData,
  apnsAlertPayload,
  chooseLiveActivityDelivery,
  classifyApnsResponse,
  classifyFcmResponse,
  fitFcmData,
  jsonBytes,
  liveActivityPayload,
  notificationForRows,
} from "./RelayPushPayloads.ts";

// Ported from infra/relay/src/agentActivity/ApnsClient.test.ts and FcmDeliveries.test.ts.
const updatedAt = "1970-01-01T00:00:00.000Z";
const baseRow = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running" as const,
  status: "Working",
  updatedAt,
  deepLink: "/threads/env/thread",
};
const state: RelayAgentActivityAggregateState = {
  title: "T3 Code",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt,
  activities: [baseRow],
};

interface Aps {
  readonly aps: Record<string, unknown> & { readonly "content-state"?: { readonly props: string } };
}
const aps = (payload: unknown) => (payload as Aps).aps;
const sentState = (payload: unknown) =>
  JSON.parse(aps(payload)["content-state"]!.props) as RelayAgentActivityAggregateState;
const size = (payload: unknown) => jsonBytes(payload).byteLength;

describe("Live Activity payloads", () => {
  it("starts with the generation attribute, content and a redacted banner", () => {
    const { priority, payload } = liveActivityPayload({
      event: "start",
      generation: "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a01",
      state,
      nowEpochSeconds: 100,
    });
    expect(priority).toBe(10);
    expect(aps(payload)).toMatchObject({
      timestamp: 100,
      event: "start",
      "attributes-type": "LiveActivityAttributes",
      attributes: { generation: "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a01" },
      "stale-date": 700,
      alert: { title: "T3 Code", body: "Agent work in progress" },
    });
    expect(sentState(payload)).toEqual(state);
  });

  it("raises priority only for alerting updates and dismisses ends on time", () => {
    expect(liveActivityPayload({ event: "update", state, nowEpochSeconds: 0 }).priority).toBe(5);
    const alerting = liveActivityPayload({
      event: "update",
      state,
      alert: { title: "Thread", body: "Approval: Project" },
      nowEpochSeconds: 0,
    });
    expect(alerting.priority).toBe(10);
    expect(aps(alerting.payload)).toMatchObject({
      alert: { title: "Thread", body: "Approval: Project", sound: "default" },
    });
    expect(
      aps(liveActivityPayload({ event: "end", state, nowEpochSeconds: 0 }).payload),
    ).toMatchObject({ event: "end", "dismissal-date": 300 });
    const contentless = aps(
      liveActivityPayload({ event: "end", state: null, nowEpochSeconds: 0 }).payload,
    );
    expect(contentless).toEqual({ timestamp: 0, event: "end", "dismissal-date": 15 });
  });

  it("shortens multibyte row titles so updates and starts fit within 4096 bytes", () => {
    const longState: RelayAgentActivityAggregateState = {
      ...state,
      activeCount: 5,
      activities: ["a", "b", "c", "d", "e"].map((id) =>
        sanitizeRow({
          ...baseRow,
          threadId: ThreadId.make(id),
          projectTitle: "界".repeat(200),
          threadTitle: "界".repeat(200),
        }),
      ),
    };
    for (const input of [
      {
        event: "update" as const,
        state: longState,
        alert: { title: "界".repeat(120), body: "界".repeat(120) },
        nowEpochSeconds: 0,
      },
      {
        event: "start" as const,
        generation: "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a01",
        state: longState,
        nowEpochSeconds: 0,
      },
    ]) {
      const { payload } = liveActivityPayload(input);
      expect(size(payload)).toBeLessThanOrEqual(4096);
      const sent = sentState(payload);
      expect(sent.activities.map((row) => row.threadId)).toEqual(["a", "b", "c", "d", "e"]);
      expect(sent.activities[0]?.threadTitle).toMatch(/^界+\.\.\.$/);
    }
  });

  it("fits updates at every sanitizer cap by dropping the lowest rows last", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const capped: RelayAgentActivityAggregateState = {
      ...state,
      activeCount: 5,
      activities: ids.map((id) =>
        sanitizeRow({
          ...baseRow,
          threadId: ThreadId.make(id),
          projectTitle: "界".repeat(120),
          threadTitle: "界".repeat(120),
          deepLink: `/${"d".repeat(511)}`,
        }),
      ),
    };
    const { payload } = liveActivityPayload({
      event: "update",
      state: capped,
      alert: { title: "界".repeat(120), body: `Working: ${"界".repeat(120)}` },
      nowEpochSeconds: 0,
    });
    expect(size(payload)).toBeLessThanOrEqual(4096);
    const sent = sentState(payload);
    expect(sent.activities.length).toBeGreaterThan(0);
    expect(sent.activities.map((row) => row.threadId)).toEqual(
      ids.slice(0, sent.activities.length),
    );
  });
});

describe("alert payloads", () => {
  it("puts routing metadata only in Expo's body field and groups multiple rows", () => {
    expect(apnsAlertPayload(notificationForRows([{ ...baseRow, status: "Input" }])!)).toEqual({
      aps: {
        alert: { title: "Thread", body: "Input: Project" },
        sound: "default",
        "thread-id": "env/thread",
      },
      body: { environmentId: "env", threadId: "thread", deepLink: "/threads/env/thread" },
    });
    const grouped = notificationForRows([
      { ...baseRow, phase: "completed", status: "Done" },
      { ...baseRow, threadId: ThreadId.make("other"), threadTitle: "Other", phase: "completed" },
    ])!;
    expect(grouped).toEqual({
      title: "2 agents finished",
      body: "Thread, Other",
      environmentId: "",
      threadId: "",
      deepLink: "/",
    });
    expect(apnsAlertPayload(grouped).aps["thread-id"]).toBe("t3-agent-alerts");
  });

  it("fits long routing metadata and multibyte alerts within 4096 bytes", () => {
    const environmentId = EnvironmentId.make("é".repeat(100));
    const notification = notificationForRows([
      sanitizeRow({
        ...baseRow,
        environmentId,
        threadId: ThreadId.make("t".repeat(100)),
        threadTitle: "界".repeat(400),
        projectTitle: "界".repeat(400),
        deepLink: `/threads/${encodeURIComponent(environmentId)}/${"t".repeat(100)}`,
      }),
    ])!;
    expect(size(apnsAlertPayload(notification))).toBeLessThanOrEqual(4096);
  });
});

describe("FCM data", () => {
  it("fits five Unicode rows and a grouped alert without corrupting text or routes", () => {
    const longTitle = '🤖漢字"\\'.repeat(30);
    const aggregate: RelayAgentActivityAggregateState = {
      ...state,
      activeCount: 5,
      activities: Array.from({ length: 5 }, (_, i) =>
        sanitizeRow({
          ...baseRow,
          threadId: ThreadId.make(`thread-${i}`),
          threadTitle: longTitle,
          projectTitle: longTitle,
        }),
      ),
    };
    const data = fitFcmData({
      ...androidActivityData(aggregate),
      t3_kind: "agent_activity",
      device_id: "d".repeat(128),
      user_id: "u".repeat(128),
      updated_at: "1788780000000",
      alert_id: "a".repeat(64),
      alert_title: "5 agents finished",
      alert_body: Array(5).fill(longTitle).join(", "),
      alert_path: "/threads/env/thread",
    });
    expect(jsonBytes(data).length).toBeLessThanOrEqual(3800);
    expect(data.alert_path).toBe("/threads/env/thread");
    expect(data.activity_path).toBe("/threads/env/thread");
    expect(data.alert_id).toBe("a".repeat(64));
    expect(data.activity_line_4).toContain("Working\t");
    for (const value of Object.values(data)) {
      expect(new TextDecoder().decode(new TextEncoder().encode(value))).toBe(value);
    }
  });

  it("stops reducing five-character row fields and fits the remaining alert", () => {
    const data = fitFcmData({
      device_id: "x".repeat(3710),
      activity_line_0: "Approval\taaaaa\tbbbbb",
      alert_body: "y".repeat(200),
    });
    expect(data.activity_line_0).toBe("Approval\taaaaa\tbbbbb");
    expect(jsonBytes(data).length).toBeLessThanOrEqual(3800);
  });
});

describe("Live Activity decisions", () => {
  const running = state;
  const finished = { ...state, activeCount: 0 };
  const choose = (input: Partial<Parameters<typeof chooseLiveActivityDelivery>[0]>) =>
    chooseLiveActivityDelivery({
      enabled: true,
      canStart: true,
      aggregate: running,
      holdEmpty: false,
      current: null,
      nowMs: 0,
      ...input,
    }).kind;
  const withToken = { updateToken: "token", lastAggregate: running, lastDeliveryAtMs: 0 };
  const pending = { updateToken: null, lastAggregate: running, lastDeliveryAtMs: 0 };

  it.each([
    ["starts only for running work with a start token", {}, "start"],
    ["does not start without a start token", { canStart: false }, "none"],
    ["does not start for finished work", { aggregate: finished }, "none"],
    ["does not start when disabled", { enabled: false }, "none"],
    [
      "ends with terminal content when every source finished",
      { current: withToken, aggregate: finished },
      "end",
    ],
    ["ends when the last source is lost", { current: withToken, aggregate: null }, "end"],
    [
      "holds an empty aggregate after a restart",
      { current: withToken, aggregate: null, holdEmpty: true },
      "none",
    ],
    [
      "ends when the device disables ongoing activity",
      { current: withToken, enabled: false },
      "end",
    ],
    [
      "retires an activity that must close before its token arrives",
      { current: pending, aggregate: null },
      "retire",
    ],
    ["waits for the token while work continues", { current: pending }, "none"],
    ["suppresses an unchanged aggregate", { current: withToken, nowMs: 60_000 }, "none"],
    [
      "throttles a title-only change within 15 s",
      {
        current: withToken,
        aggregate: { ...running, activities: [{ ...baseRow, threadTitle: "Renamed" }] },
        nowMs: 14_999,
      },
      "none",
    ],
    [
      "sends a title-only change after 15 s",
      {
        current: withToken,
        aggregate: { ...running, activities: [{ ...baseRow, threadTitle: "Renamed" }] },
        nowMs: 15_000,
      },
      "update",
    ],
    [
      "sends a count change immediately",
      { current: withToken, aggregate: { ...running, activeCount: 2 }, nowMs: 1 },
      "update",
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(choose(input)).toBe(expected);
  });
});

describe("provider outcomes", () => {
  it.each([
    [200, undefined, { status: "accepted" }],
    [410, "Unregistered", { status: "failed", reason: "unregistered" }],
    [400, "BadDeviceToken", { status: "failed", reason: "bad_token" }],
    [400, "DeviceTokenNotForTopic", { status: "failed", reason: "bad_token" }],
    [413, "PayloadTooLarge", { status: "failed", reason: "payload_too_large" }],
    [403, "InvalidProviderToken", { status: "failed", reason: "auth" }],
    [429, "TooManyRequests", { status: "failed", reason: "rate_limited" }],
    [503, "ServiceUnavailable", { status: "uncertain", reason: "provider_error" }],
  ] as const)("maps APNs %i %s", (status, reason, expected) => {
    expect(classifyApnsResponse(status, reason)).toEqual(expected);
  });
});

describe("FCM outcomes", () => {
  // Only UNREGISTERED proves the token is dead, as on the hosted relay.
  it.each([
    [200, undefined, { status: "accepted" }],
    [404, "UNREGISTERED", { status: "failed", reason: "unregistered" }],
    [404, "NOT_FOUND", { status: "failed", reason: "provider_error" }],
    [400, "INVALID_ARGUMENT", { status: "failed", reason: "provider_error" }],
    [403, "SENDER_ID_MISMATCH", { status: "failed", reason: "auth" }],
    [429, "QUOTA_EXCEEDED", { status: "failed", reason: "rate_limited" }],
    [503, "UNAVAILABLE", { status: "uncertain", reason: "provider_error" }],
  ] as const)("maps FCM %i %s", (status, errorCode, expected) => {
    expect(classifyFcmResponse(status, errorCode)).toEqual(expected);
  });
});
