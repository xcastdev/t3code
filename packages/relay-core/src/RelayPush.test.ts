// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import {
  SelfHostedRelayDeviceId,
  type SelfHostedRelayDevicePush,
  type SelfHostedRelayEnvironmentScope,
  type SelfHostedRelayRegisterDeviceInput,
} from "@t3tools/contracts/selfHostedRelay";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as RelayActivity from "./RelayActivity.ts";
import * as RelayDiagnostics from "./RelayDiagnostics.ts";
import * as RelayPush from "./RelayPush.ts";
import * as RelayRuntime from "./RelayRuntime.ts";
import { RelayStore } from "./RelayStore.ts";

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const epoch1 = "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a01";
const epoch2 = "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a02";
const bundleId = "codes.t3.private";
const minute = 60_000;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

interface Sent {
  readonly request: RelayPush.RelayPushRequest;
  readonly payload: Payload;
}

// Decoded provider bodies; tests read the fields they assert on.
interface Payload {
  readonly aps?: {
    readonly event?: string;
    readonly attributes?: { readonly generation: string };
    readonly "attributes-type"?: string;
    readonly "content-state"?: { readonly props: string };
    readonly "dismissal-date"?: number;
    readonly timestamp?: number;
    readonly alert?: { readonly title: string; readonly body: string };
  };
  readonly body?: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly deepLink: string;
  };
  readonly message?: {
    readonly token: string;
    readonly data: Readonly<Record<string, string>>;
    readonly android: { readonly restricted_package_name: string };
  };
}

interface Aggregate {
  readonly activeCount: number;
  readonly activities: ReadonlyArray<{
    readonly environmentId: string;
    readonly threadId: string;
    readonly phase: string;
    readonly deepLink: string;
  }>;
}

const contentOf = (sent: Sent): Aggregate | undefined => {
  const props = sent.payload.aps?.["content-state"]?.props;
  return props === undefined ? undefined : (JSON.parse(props) as Aggregate);
};

const harness = Effect.fn("RelayPushTest.harness")(function* (
  options: { readonly homeDirectory?: string; readonly streamCapacity?: number } = {},
) {
  const homeDirectory =
    options.homeDirectory ??
    (yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-push-"))),
      (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
    ));
  const sends = yield* Queue.unbounded<Sent>();
  const results = new Map<string, RelayPush.RelayPushResult>();
  const gates = new Map<string, Deferred.Deferred<void>>();
  const unsupportedApps = new Set<string>();
  const hook: { current: (handoff: RelayPush.RelayPushHandoff) => Effect.Effect<void> } = {
    current: () => Effect.void,
  };
  const transport = RelayPush.RelayPushTransport.of({
    providers: { apns: true, fcm: true },
    supports: (app) => !unsupportedApps.has(app.provider === "apns" ? app.bundleId : app.appId),
    send: (request) =>
      Effect.gen(function* () {
        const payload = JSON.parse(new TextDecoder().decode(request.body)) as Payload;
        yield* Queue.offer(sends, { request, payload });
        const gate = gates.get(request.token);
        if (gate) yield* Deferred.await(gate);
        return results.get(request.token) ?? { status: "accepted" as const };
      }),
  });
  const layer = RelayPush.layerWith({ onBeforeHandoff: (handoff) => hook.current(handoff) }).pipe(
    Layer.provideMerge(RelayDiagnostics.layer),
    Layer.provideMerge(
      RelayActivity.layerWith(
        options.streamCapacity === undefined ? {} : { streamCapacity: options.streamCapacity },
      ),
    ),
    Layer.provideMerge(Layer.succeed(RelayPush.RelayPushTransport, transport)),
    Layer.provideMerge(RelayRuntime.relayRuntimeLayer({ homeDirectory })),
  );
  return { homeDirectory, layer, sends, results, gates, hook, unsupportedApps };
});

const row = (
  environmentId: EnvironmentId,
  thread: string,
  phase: RelayAgentActivityState["phase"],
  updatedAtMs: number,
): RelayAgentActivityState => ({
  environmentId,
  threadId: ThreadId.make(thread),
  projectTitle: `Project ${thread}`,
  threadTitle: `Thread ${thread}`,
  phase,
  headline: "Working",
  modelTitle: "Model",
  updatedAt: iso(updatedAtMs),
  // Publisher links are untrusted; the relay rebuilds them.
  deepLink: "/settings/untrusted",
});

const iosPush = (name: string, overrides: Partial<SelfHostedRelayDevicePush> = {}) =>
  ({
    platform: "ios",
    bundleId,
    apsEnvironment: "sandbox",
    iosMajorVersion: 18,
    liveActivityProtocol: 1,
    alertToken: `alert-${name}`,
    pushToStartToken: `start-${name}`,
    ...overrides,
  }) as SelfHostedRelayDevicePush;

const androidPush = (name: string): SelfHostedRelayDevicePush => ({
  platform: "android",
  appId: "codes.t3.private.android",
  apiLevel: 35,
  notificationPermission: "granted",
  fcmToken: `fcm-${name}`,
});

type Preferences = typeof SelfHostedRelayRegisterDeviceInput.Encoded.preferences;

const setup = Effect.fn("RelayPushTest.setup")(function* () {
  const relay = yield* RelayRuntime.RelayRuntime;
  const activity = yield* RelayActivity.RelayActivity;
  const push = yield* RelayPush.RelayPush;
  const owner = yield* relay.bootstrapOwner();
  for (const environmentId of [environmentA, environmentB]) {
    yield* relay.enrollEnvironment(owner.credential, {
      version: 1,
      environmentId,
      name: environmentId,
    });
  }
  const publisherSessions = new Map<EnvironmentId, { credential: string; sessionId: string }>();
  const publisherSession = Effect.fn("RelayPushTest.publisherSession")(function* (
    environmentId: EnvironmentId,
  ) {
    const existing = publisherSessions.get(environmentId);
    if (existing) return existing;
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject: { kind: "publisher", environmentId },
      scope: {
        permissions: ["environment.publish"],
        environments: { kind: "selected", environmentIds: [environmentId] },
      },
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const session = yield* relay.redeemPairing(pairing.credential);
    publisherSessions.set(environmentId, session);
    return session;
  });
  const publish = Effect.fn("RelayPushTest.publish")(function* (
    environmentId: EnvironmentId,
    rows: ReadonlyArray<RelayAgentActivityState>,
    epoch = epoch1,
  ) {
    const session = yield* publisherSession(environmentId);
    const publisher = yield* activity.openPublisher(session.credential, {
      version: 1,
      kind: "snapshot",
      environmentId,
      environmentName: environmentId,
      epoch,
      sequence: 0,
      activities: rows,
    });
    let sequence = 0;
    return {
      session,
      change: (
        upserts: ReadonlyArray<RelayAgentActivityState>,
        removes: ReadonlyArray<string> = [],
      ) =>
        publisher.apply({
          version: 1,
          kind: "change",
          epoch,
          sequence: ++sequence,
          upserts,
          removes,
        }),
      renew: () => publisher.apply({ version: 1, kind: "renew", epoch, sequence: ++sequence }),
    };
  });
  const device = Effect.fn("RelayPushTest.device")(function* (
    name: string,
    options: {
      readonly entitlement: SelfHostedRelayEnvironmentScope;
      readonly push: SelfHostedRelayDevicePush;
      readonly preferences?: Partial<Preferences>;
    },
  ) {
    const deviceId = SelfHostedRelayDeviceId.make(name);
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject: { kind: "device", deviceId },
      scope: { permissions: ["activity.read", "device.manageSelf"], environments: { kind: "all" } },
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const session = yield* relay.redeemPairing(pairing.credential);
    yield* relay.setDeviceEntitlement(owner.credential, {
      version: 1,
      deviceId,
      environments: options.entitlement,
    });
    const register = (push: SelfHostedRelayDevicePush, preferences = options.preferences) =>
      relay.registerDevice(session.credential, {
        version: 1,
        deviceId,
        label: name,
        preferences: { notificationsEnabled: true, liveActivitiesEnabled: true, ...preferences },
        push,
      });
    yield* register(options.push);
    const registerLiveActivity = (generation: string, updateToken: string) =>
      relay
        .registerLiveActivity(session.credential, {
          version: 1,
          deviceId,
          activityId: `activity-${generation}`,
          generation,
          updateToken,
        })
        .pipe(Effect.map((result) => result.action));
    return { deviceId, session, register, registerLiveActivity };
  });
  const now = Clock.currentTimeMillis;
  return { relay, activity, push, owner, publish, publisherSession, device, now };
});

const take = (sends: Queue.Queue<Sent>, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => Queue.take(sends));

/** Waits for one recompute and its sends, then returns everything sent since the last call. */
const drain = (sends: Queue.Queue<Sent>) =>
  Effect.gen(function* () {
    yield* (yield* RelayPush.RelayPush).reconcile;
    return yield* Queue.clear(sends);
  });

const byToken = (sent: ReadonlyArray<Sent>, token: string) =>
  sent.filter(({ request }) => request.token === token);

const aliveDb = Effect.gen(function* () {
  const { sql } = yield* RelayStore;
  return yield* sql<{
    generation_id: string;
    status: string;
    update_token: string | null;
  }>`SELECT generation_id, status, update_token FROM relay_push_activities ORDER BY started_at`;
});

it.effect("alerts only for the live transitions each device's preferences allow", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: {
          liveActivitiesEnabled: false,
          alerts: { approval: true, input: false, completion: true, failure: false },
        },
      });
      yield* device("muted", {
        entitlement: { kind: "all" },
        push: iosPush("muted"),
        preferences: { liveActivitiesEnabled: false, notificationsEnabled: false },
      });
      const t = yield* now;
      const env = yield* publish(environmentA, [
        row(environmentA, "t1", "running", t),
        row(environmentA, "t2", "running", t),
        row(environmentA, "t3", "running", t),
        row(environmentA, "t4", "running", t),
      ]);
      yield* env.change([row(environmentA, "t1", "waiting_for_approval", t)]);
      const [approval] = yield* take(h.sends, 1);
      assert.equal(approval!.request.token, "alert-phone");
      assert.deepEqual(approval!.request, {
        ...(approval!.request as Extract<RelayPush.RelayPushRequest, { provider: "apns" }>),
        provider: "apns",
        topic: bundleId,
        pushType: "alert",
        priority: 10,
        environment: "sandbox",
        // Alerts expire with their freshness window instead of arriving late.
        expiration: Math.floor(t / 1_000) + 120,
      });
      assert.deepEqual(approval!.payload.aps?.alert, {
        title: "Thread t1",
        body: "Approval: Project t1",
      });
      assert.deepEqual(approval!.payload.body, {
        environmentId: environmentA,
        threadId: "t1",
        deepLink: "/threads/environment-a/t1",
      });
      // Input is muted, so the next alert is the completion.
      yield* env.change([row(environmentA, "t2", "waiting_for_input", t)]);
      yield* env.change([row(environmentA, "t3", "completed", t)]);
      const [completion] = yield* take(h.sends, 1);
      assert.equal(completion!.payload.aps?.alert?.body, "Done: Project t3");
      yield* env.change([row(environmentA, "t4", "failed", t)]);
      // A repeated phase is not a transition.
      yield* env.change([row(environmentA, "t1", "waiting_for_approval", t)]);
      assert.deepEqual(yield* drain(h.sends), []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("never alerts from snapshots, takeovers, stale rows, ticks, expiry or restart", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const alertOnly = { liveActivitiesEnabled: false } as const;
    const publisherCredential = yield* Effect.gen(function* () {
      const { publish, publisherSession, device, now } = yield* setup();
      yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: alertOnly,
      });
      const t = yield* now;
      const env = yield* publish(environmentA, [
        row(environmentA, "t1", "waiting_for_approval", t),
      ]);
      // A takeover snapshot with a new terminal row restores state only.
      yield* publish(environmentA, [row(environmentA, "t2", "completed", t)], epoch2);
      // The superseded publisher can no longer change anything.
      assert.equal(
        (yield* Effect.flip(env.change([row(environmentA, "t3", "failed", t)])))._tag,
        "RelayAccessDeniedError",
      );
      const b = yield* publish(environmentB, [row(environmentB, "t4", "running", t)]);
      yield* b.change([row(environmentB, "t4", "waiting_for_input", t - 5 * minute)]);
      yield* TestClock.adjust(15_000);
      assert.deepEqual(yield* drain(h.sends), []);
      // Lease expiry removes both environments' rows without alerting.
      yield* TestClock.adjust(minute);
      assert.deepEqual(yield* drain(h.sends), []);
      return (yield* publisherSession(environmentA)).credential;
    }).pipe(Effect.provide(h.layer));

    // A restarted relay restores activity from a fresh snapshot and alerts only on new changes.
    const restarted = yield* harness({ homeDirectory: h.homeDirectory });
    yield* Effect.gen(function* () {
      const activity = yield* RelayActivity.RelayActivity;
      const t = yield* Clock.currentTimeMillis;
      const publisher = yield* activity.openPublisher(publisherCredential, {
        version: 1,
        kind: "snapshot",
        environmentId: environmentA,
        environmentName: "A",
        epoch: epoch1,
        sequence: 0,
        activities: [row(environmentA, "t1", "waiting_for_approval", t)],
      });
      assert.deepEqual(yield* drain(restarted.sends), []);
      yield* publisher.apply({
        version: 1,
        kind: "change",
        epoch: epoch1,
        sequence: 1,
        upserts: [row(environmentA, "t5", "completed", t)],
        removes: [],
      });
      const [first] = yield* take(restarted.sends, 1);
      assert.equal(first!.payload.aps?.alert?.title, "Thread t5");
    }).pipe(Effect.provide(restarted.layer));
  }),
);

it.effect("starts by push-to-start with a generation and redacted, entitled content", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      const t = yield* now;
      yield* publish(environmentB, [row(environmentB, "secret", "running", t)]);
      yield* device("phone", {
        entitlement: { kind: "selected", environmentIds: [environmentA] },
        push: iosPush("phone"),
      });
      yield* publish(environmentA, [row(environmentA, "t1", "running", t)]);
      const [start] = yield* take(h.sends, 1);
      const generations = yield* aliveDb;
      assert.equal(generations.length, 1);
      assert.deepEqual(start!.request, {
        ...(start!.request as Extract<RelayPush.RelayPushRequest, { provider: "apns" }>),
        token: "start-phone",
        topic: `${bundleId}.push-type.liveactivity`,
        pushType: "liveactivity",
        priority: 10,
      });
      assert.equal(start!.payload.aps?.event, "start");
      assert.equal(start!.payload.aps?.["attributes-type"], "LiveActivityAttributes");
      assert.deepEqual(start!.payload.aps?.attributes, {
        generation: generations[0]!.generation_id,
      });
      const content = contentOf(start!)!;
      assert.equal(content.activeCount, 1);
      assert.deepEqual(
        content.activities.map((activity) => [activity.environmentId, activity.deepLink]),
        [[environmentA, "/threads/environment-a/t1"]],
      );
      // The start banner is generic; thread titles stay in the content state.
      assert.deepEqual(start!.payload.aps?.alert, {
        title: "T3 Code",
        body: "Agent work in progress",
      });
      const body = new TextDecoder().decode(start!.request.body);
      assert.notInclude(body, "secret");
      assert.notInclude(body, environmentB);
      assert.notInclude(body, "untrusted");
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("sends a late update token the current content, then finishes two environments", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      const t = yield* now;
      const a = yield* publish(environmentA, [row(environmentA, "a1", "running", t)]);
      const [start] = yield* take(h.sends, 1);
      const generation = start!.payload.aps!.attributes!.generation;
      // Work changes while the token is still in flight.
      const b = yield* publish(environmentB, [row(environmentB, "b1", "running", t)]);
      assert.deepEqual(yield* drain(h.sends), []);
      assert.equal(yield* phone.registerLiveActivity(generation, "update-1"), "keep");
      const [late] = yield* take(h.sends, 1);
      assert.equal(late!.request.token, "update-1");
      assert.equal(late!.payload.aps?.event, "update");
      assert.equal(contentOf(late!)?.activeCount, 2);

      // One environment finishing keeps the activity running.
      yield* a.change([row(environmentA, "a1", "completed", t)]);
      const [update] = yield* take(h.sends, 1);
      assert.equal(update!.payload.aps?.event, "update");
      assert.equal(contentOf(update!)?.activeCount, 1);

      // ActivityKit rotated the update token; the end goes to the new one.
      assert.equal(yield* phone.registerLiveActivity(generation, "update-2"), "keep");
      yield* TestClock.adjust(1_000);
      yield* b.change([row(environmentB, "b1", "failed", t + 1_000)]);
      const [end] = yield* take(h.sends, 1);
      assert.equal(end!.request.token, "update-2");
      assert.equal(end!.payload.aps?.event, "end");
      assert.equal(end!.payload.aps?.["dismissal-date"], end!.payload.aps!.timestamp! + 300);
      const final = contentOf(end!)!;
      assert.equal(final.activeCount, 0);
      assert.sameMembers(
        final.activities.map((activity) => activity.phase),
        ["completed", "failed"],
      );
      assert.deepEqual(yield* aliveDb, []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("ends contentlessly when the last source's lease expires", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      yield* publish(environmentA, [row(environmentA, "a1", "running", yield* now)]);
      const [start] = yield* take(h.sends, 1);
      yield* phone.registerLiveActivity(start!.payload.aps!.attributes!.generation, "update-1");
      assert.deepEqual(yield* drain(h.sends), []);
      yield* TestClock.adjust(minute + 1);
      const [end] = yield* take(h.sends, 1);
      assert.equal(end!.request.token, "update-1");
      assert.equal(end!.payload.aps?.event, "end");
      assert.isUndefined(end!.payload.aps?.["content-state"]);
      assert.equal(end!.payload.aps?.["dismissal-date"], end!.payload.aps!.timestamp! + 15);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("rotates tokens, moves a duplicate token, and clears tokens the provider rejects", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { relay, publish, device, now } = yield* setup();
      const alertOnly = { liveActivitiesEnabled: false } as const;
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: alertOnly,
      });
      const t = yield* now;
      const env = yield* publish(environmentA, [
        row(environmentA, "t1", "running", t),
        row(environmentA, "t2", "running", t),
        row(environmentA, "t3", "running", t),
        row(environmentA, "t4", "running", t),
      ]);
      yield* phone.register(iosPush("phone", { alertToken: "alert-rotated" }));
      yield* env.change([row(environmentA, "t1", "completed", t)]);
      assert.deepEqual(
        (yield* take(h.sends, 1)).map(({ request }) => request.token),
        ["alert-rotated"],
      );

      // A second device registering the same token takes it over.
      const tablet = yield* device("tablet", {
        entitlement: { kind: "all" },
        push: iosPush("tablet", { alertToken: "alert-rotated" }),
        preferences: alertOnly,
      });
      const moved = yield* relay.getDeviceRegistration(phone.session.credential, phone.deviceId);
      assert.deepEqual(moved.push, {
        platform: "ios",
        bundleId,
        apsEnvironment: "sandbox",
        iosMajorVersion: 18,
        liveActivityProtocol: 1,
        hasAlertToken: false,
        hasPushToStartToken: true,
      });
      assert.notInclude(JSON.stringify(moved), "alert-rotated");
      yield* env.change([row(environmentA, "t2", "completed", t)]);
      assert.deepEqual(
        (yield* drain(h.sends)).map(({ request }) => request.token),
        ["alert-rotated"],
      );

      h.results.set("alert-rotated", { status: "failed", reason: "unregistered" });
      yield* env.change([row(environmentA, "t3", "completed", t)]);
      assert.equal((yield* drain(h.sends)).length, 1);
      const cleared = yield* relay.getDeviceRegistration(
        tablet.session.credential,
        tablet.deviceId,
      );
      assert.isTrue(cleared.push?.platform === "ios" && !cleared.push.hasAlertToken);
      yield* env.change([row(environmentA, "t4", "completed", t)]);
      assert.deepEqual(yield* drain(h.sends), []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("keeps two devices' entitlements and preferences apart in every serialized body", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      yield* device("everything", { entitlement: { kind: "all" }, push: iosPush("everything") });
      yield* device("limited", {
        entitlement: { kind: "selected", environmentIds: [environmentA] },
        push: androidPush("limited"),
        preferences: {
          alerts: { approval: false, input: false, completion: true, failure: false },
        },
      });
      const t = yield* now;
      const a = yield* publish(environmentA, [row(environmentA, "a1", "running", t)]);
      const b = yield* publish(environmentB, [row(environmentB, "hidden", "running", t)]);
      yield* b.change([row(environmentB, "hidden", "waiting_for_approval", t)]);
      yield* a.change([row(environmentA, "a1", "completed", t)]);
      const sent = yield* drain(h.sends);
      const limited = byToken(sent, "fcm-limited");
      assert.isAbove(limited.length, 0);
      for (const { request } of limited) {
        const body = new TextDecoder().decode(request.body);
        assert.notInclude(body, "hidden");
        assert.notInclude(body, environmentB);
        assert.notInclude(body, "Approval");
      }
      const fcmAlert = limited.find(({ payload }) => payload.message?.data.alert_title);
      const { relayId } = yield* RelayStore;
      assert.deepEqual(
        [
          fcmAlert?.payload.message?.data.alert_title,
          fcmAlert?.payload.message?.data.alert_path,
          fcmAlert?.payload.message?.android.restricted_package_name,
          fcmAlert?.payload.message?.data.user_id,
          fcmAlert?.payload.message?.data.user_hash,
        ],
        [
          "Thread a1",
          "/threads/environment-a/a1",
          "codes.t3.private.android",
          undefined,
          // The phone checks sha256("<relay id>:<device id>") before showing a push.
          NodeCrypto.createHash("sha256")
            .update(`${relayId}:${fcmAlert?.payload.message?.data.device_id}`)
            .digest("hex"),
        ],
      );
      // Counts come only from the entitled environment.
      assert.isTrue(
        limited.every(({ payload }) => Number(payload.message?.data.activity_active_count) <= 1),
      );
      const everything = sent.filter(({ request }) => request.token.endsWith("everything"));
      assert.isTrue(
        everything.some(({ payload }) => payload.aps?.alert?.title === "Thread hidden"),
      );
    }).pipe(Effect.provide(h.layer));
  }),
);

const alertSetup = Effect.fn("RelayPushTest.alertSetup")(function* (
  h: Effect.Success<ReturnType<typeof harness>>,
) {
  const context = yield* setup();
  const phone = yield* context.device("phone", {
    entitlement: { kind: "all" },
    push: iosPush("phone"),
    preferences: { notificationsEnabled: true },
  });
  const t = yield* context.now;
  const env = yield* context.publish(environmentA, [row(environmentA, "t1", "running", t)]);
  const [start] = yield* take(h.sends, 1);
  yield* phone.registerLiveActivity(start!.payload.aps!.attributes!.generation, "update-1");
  assert.deepEqual(yield* drain(h.sends), []);
  return { ...context, phone, env, t };
});

it.effect("drops a send whose access was revoked before handoff and ends contentlessly", () =>
  Effect.gen(function* () {
    for (const revoke of ["device", "environment", "publisher"] as const) {
      const h = yield* harness();
      yield* Effect.gen(function* () {
        const { relay, owner, publisherSession, phone, env, t } = yield* alertSetup(h);
        const publisher = yield* publisherSession(environmentA);
        let revoked = false;
        h.hook.current = () =>
          revoked
            ? Effect.void
            : Effect.gen(function* () {
                revoked = true;
                if (revoke === "device")
                  yield* relay.revokeDevice(owner.credential, phone.deviceId);
                if (revoke === "environment") {
                  yield* relay.revokeEnvironment(owner.credential, environmentA);
                }
                if (revoke === "publisher") {
                  yield* relay.revokeSession(owner.credential, publisher.sessionId as never);
                }
              }).pipe(Effect.orDie);
        yield* env.change([row(environmentA, "t1", "waiting_for_approval", t)]);
        const sent = yield* drain(h.sends);
        assert.isTrue(revoked);
        // Only the contentless end reaches the provider, on the activity's own token.
        assert.deepEqual(
          sent.map(({ request, payload }) => [request.token, payload.aps?.event]),
          [["update-1", "end"]],
          revoke,
        );
        assert.isUndefined(sent[0]!.payload.aps?.["content-state"]);
        const diagnostics = yield* (yield* RelayDiagnostics.RelayDiagnostics).list(
          owner.credential,
        );
        assert.isTrue(
          diagnostics.entries.some((entry) => entry.kind === "push.dropped_stale_access"),
        );
      }).pipe(Effect.provide(h.layer));
    }
  }),
);

it.effect("lets a send handed off before revocation finish without blocking the revoke", () =>
  Effect.gen(function* () {
    for (const revoke of ["device", "environment", "publisher"] as const) {
      const h = yield* harness();
      yield* Effect.gen(function* () {
        const { relay, owner, publisherSession, phone, env, t } = yield* alertSetup(h);
        const publisher = yield* publisherSession(environmentA);
        const gate = yield* Deferred.make<void>();
        h.gates.set("alert-phone", gate);
        h.gates.set("update-1", gate);
        yield* env.change([row(environmentA, "t1", "waiting_for_approval", t)]);
        // The alert and the activity update were handed off together, before revocation.
        assert.sameMembers(
          (yield* take(h.sends, 2)).map(({ request }) => request.token),
          ["alert-phone", "update-1"],
        );
        // The provider has not answered; revocation must still commit and return.
        if (revoke === "device") yield* relay.revokeDevice(owner.credential, phone.deviceId);
        if (revoke === "environment")
          yield* relay.revokeEnvironment(owner.credential, environmentA);
        if (revoke === "publisher") {
          yield* relay.revokeSession(owner.credential, publisher.sessionId as never);
        }
        assert.isFalse(yield* Deferred.isDone(gate));
        // The activity closes contentlessly on its own token; nothing else follows.
        const [end] = yield* take(h.sends, 1);
        assert.deepEqual([end!.request.token, end!.payload.aps?.event], ["update-1", "end"]);
        assert.isUndefined(end!.payload.aps?.["content-state"]);
        yield* Deferred.succeed(gate, undefined);
        assert.deepEqual(yield* drain(h.sends), [], revoke);
      }).pipe(Effect.provide(h.layer));
    }
  }),
);

it.effect("ends a retiring generation on its own late token and isolates its successor", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { relay, owner, publish, device, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      const t = yield* now;
      yield* publish(environmentA, [row(environmentA, "a1", "running", t)]);
      const [start1] = yield* take(h.sends, 1);
      const g1 = start1!.payload.aps!.attributes!.generation;
      const setEntitlement = (environments: SelfHostedRelayEnvironmentScope) =>
        relay.setDeviceEntitlement(owner.credential, {
          version: 1,
          deviceId: phone.deviceId,
          environments,
        });
      // Losing the last source before G1's token arrives retires it.
      yield* setEntitlement({ kind: "selected", environmentIds: [] });
      assert.deepEqual(yield* drain(h.sends), []);
      assert.deepEqual(
        (yield* aliveDb).map((generation) => [generation.generation_id, generation.status]),
        [[g1, "retiring"]],
      );
      // Access returns: a new activity G2 starts while G1 is still retiring.
      yield* setEntitlement({ kind: "all" });
      const [start2] = yield* take(h.sends, 1);
      const g2 = start2!.payload.aps!.attributes!.generation;
      assert.notEqual(g2, g1);
      assert.equal(start2!.payload.aps?.event, "start");

      assert.equal(yield* phone.registerLiveActivity(g1, "update-g1"), "end");
      const [end1] = yield* take(h.sends, 1);
      assert.deepEqual([end1!.request.token, end1!.payload.aps?.event], ["update-g1", "end"]);
      assert.isUndefined(end1!.payload.aps?.["content-state"]);
      assert.equal(yield* phone.registerLiveActivity(g2, "update-g2"), "keep");
      // G1 is gone: a replayed token cannot reach anything.
      assert.equal(yield* phone.registerLiveActivity(g1, "update-g1"), "end");
      yield* setEntitlement({ kind: "selected", environmentIds: [environmentB] });
      const sent = yield* drain(h.sends);
      assert.deepEqual(
        sent.map(({ request, payload }) => [request.token, payload.aps?.event]),
        [["update-g2", "end"]],
      );
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("ends without sending when a retired generation's token arrives too late", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { relay, owner, publish, device, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      yield* publish(environmentA, [row(environmentA, "a1", "running", yield* now)]);
      const [start] = yield* take(h.sends, 1);
      yield* relay.setDeviceEntitlement(owner.credential, {
        version: 1,
        deviceId: phone.deviceId,
        environments: { kind: "selected", environmentIds: [] },
      });
      assert.deepEqual(yield* drain(h.sends), []);
      yield* TestClock.adjust(11 * minute);
      assert.equal(
        yield* phone.registerLiveActivity(start!.payload.aps!.attributes!.generation, "late"),
        "end",
      );
      assert.deepEqual(yield* drain(h.sends), []);
      assert.deepEqual(yield* aliveDb, []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("converges dropped changes on the next pass without alerting", () =>
  Effect.gen(function* () {
    const h = yield* harness({ streamCapacity: 1 });
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
      });
      const t = yield* now;
      const env = yield* publish(environmentA, [row(environmentA, "a1", "running", t)]);
      const [start] = yield* take(h.sends, 1);
      yield* phone.registerLiveActivity(start!.payload.aps!.attributes!.generation, "update-1");
      assert.deepEqual(yield* drain(h.sends), []);
      // Stall the worker inside a handoff so later changes overflow the one-slot stream.
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      h.hook.current = () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
      yield* env.change([row(environmentA, "a2", "running", t)]);
      yield* Deferred.await(entered);
      h.hook.current = () => Effect.void;
      for (const thread of ["a3", "a4", "a5"]) {
        yield* env.change([row(environmentA, thread, "running", t)]);
      }
      yield* env.change([row(environmentA, "a1", "waiting_for_input", t)]);
      yield* Deferred.succeed(release, undefined);
      const sent = yield* drain(h.sends);
      assert.deepEqual(byToken(sent, "alert-phone"), []);
      const last = contentOf(byToken(sent, "update-1").at(-1)!)!;
      assert.equal(last.activeCount, 5);
      assert.include(
        last.activities.map((activity) => activity.phase),
        "waiting_for_input",
      );
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("records redacted push diagnostics", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { publish, device, owner, now, push } = yield* setup();
      yield* device("phone", { entitlement: { kind: "all" }, push: iosPush("phone") });
      h.results.set("alert-phone", { status: "uncertain", reason: "timeout" });
      const t = yield* now;
      const env = yield* publish(environmentA, [row(environmentA, "a1", "running", t)]);
      yield* env.change([row(environmentA, "a1", "waiting_for_approval", t)]);
      yield* drain(h.sends);
      const { entries } = yield* (yield* RelayDiagnostics.RelayDiagnostics).list(owner.credential);
      const pushEntries = entries.filter((entry) => entry.kind.startsWith("push."));
      assert.sameDeepMembers(
        pushEntries.map(({ kind, deviceId, pushEvent, reason, environmentId }) => ({
          kind,
          deviceId,
          pushEvent,
          reason,
          environmentId,
        })),
        [
          {
            kind: "push.accepted",
            deviceId: SelfHostedRelayDeviceId.make("phone"),
            pushEvent: "la_start",
            reason: undefined,
            environmentId: undefined,
          },
          {
            kind: "push.uncertain",
            deviceId: SelfHostedRelayDeviceId.make("phone"),
            pushEvent: "alert",
            reason: "timeout",
            environmentId: environmentA,
          },
        ],
      );
      const serialized = JSON.stringify(entries);
      for (const secret of ["alert-phone", "start-phone", "Thread", "Project", "/threads"]) {
        assert.notInclude(serialized, secret);
      }
      assert.deepEqual(yield* push.status(owner.credential), {
        version: 1,
        apns: { configured: true },
        fcm: { configured: true },
        activeGenerations: 1,
      });
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("never plans pushes for an app the transport does not support", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.unsupportedApps.add("codes.t3.unlisted");
    yield* Effect.gen(function* () {
      const { publish, device, owner, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone", { bundleId: "codes.t3.unlisted" }),
      });
      const t = yield* now;
      const env = yield* publish(environmentA, [row(environmentA, "a1", "running", t)]);
      yield* env.change([row(environmentA, "a1", "waiting_for_approval", t)]);
      for (let pass = 0; pass < 3; pass++) {
        yield* TestClock.adjust(15_000);
        assert.deepEqual(yield* drain(h.sends), []);
      }
      const unsupported = (yield* (yield* RelayDiagnostics.RelayDiagnostics).list(
        owner.credential,
      )).entries.filter((entry) => entry.kind.startsWith("push."));
      assert.deepEqual(
        unsupported.map(({ kind, deviceId }) => `${kind}:${deviceId}`),
        ["push.unsupported:phone"],
      );
      // A supported registration is planned again at once.
      yield* phone.register(iosPush("phone"));
      const [start] = yield* take(h.sends, 1);
      assert.equal(start!.payload.aps?.event, "start");
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("backs off a refused push-to-start until the registration changes", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.results.set("start-phone", { status: "failed", reason: "auth" });
    yield* Effect.gen(function* () {
      const { publish, device, owner, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      yield* publish(environmentA, [row(environmentA, "a1", "running", yield* now)]);
      const [refused] = yield* take(h.sends, 1);
      assert.equal(refused!.request.token, "start-phone");
      for (let pass = 0; pass < 3; pass++) {
        yield* TestClock.adjust(15_000);
        assert.deepEqual(yield* drain(h.sends), []);
      }
      assert.deepEqual(yield* aliveDb, []);
      const failures = (yield* (yield* RelayDiagnostics.RelayDiagnostics).list(
        owner.credential,
      )).entries.filter((entry) => entry.kind === "push.failed");
      assert.equal(failures.length, 1);
      yield* phone.register(iosPush("phone", { pushToStartToken: "start-rotated" }));
      const [retried] = yield* take(h.sends, 1);
      assert.deepEqual(
        [retried!.request.token, retried!.payload.aps?.event],
        ["start-rotated", "start"],
      );
    }).pipe(Effect.provide(h.layer));
  }),
);

const withLiveActivity = Effect.fn("RelayPushTest.withLiveActivity")(function* (
  h: Effect.Success<ReturnType<typeof harness>>,
  rows: (t: number) => ReadonlyArray<RelayAgentActivityState>,
) {
  const context = yield* setup();
  const phone = yield* context.device("phone", {
    entitlement: { kind: "all" },
    push: iosPush("phone"),
    preferences: { notificationsEnabled: false },
  });
  const t = yield* context.now;
  const all = rows(t);
  const publishers = new Map<EnvironmentId, Effect.Success<ReturnType<typeof context.publish>>>();
  for (const environmentId of new Set(all.map((state) => state.environmentId))) {
    publishers.set(
      environmentId,
      yield* context.publish(
        environmentId,
        all.filter((state) => state.environmentId === environmentId),
      ),
    );
  }
  const [start] = yield* take(h.sends, 1);
  yield* phone.registerLiveActivity(start!.payload.aps!.attributes!.generation, "update-1");
  assert.deepEqual(yield* drain(h.sends), []);
  return { ...context, phone, publishers, t };
});

it.effect("retries a failed end on later passes until the provider accepts it", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      yield* withLiveActivity(h, (t) => [row(environmentA, "a1", "running", t)]);
      h.results.set("update-1", { status: "uncertain", reason: "timeout" });
      yield* TestClock.adjust(minute + 1);
      const [first] = yield* take(h.sends, 1);
      assert.deepEqual([first!.request.token, first!.payload.aps?.event], ["update-1", "end"]);
      h.results.set("update-1", { status: "failed", reason: "rate_limited" });
      yield* TestClock.adjust(15_000);
      const [second] = yield* take(h.sends, 1);
      assert.deepEqual([second!.request.token, second!.payload.aps?.event], ["update-1", "end"]);
      assert.isUndefined(second!.payload.aps?.["content-state"]);
      h.results.delete("update-1");
      yield* TestClock.adjust(15_000);
      const [accepted] = yield* take(h.sends, 1);
      assert.equal(accepted!.payload.aps?.event, "end");
      yield* drain(h.sends);
      assert.deepEqual(yield* aliveDb, []);
      yield* TestClock.adjust(15_000);
      assert.deepEqual(yield* drain(h.sends), []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("retries a failed redacted update until the provider accepts it", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { relay, owner, phone } = yield* withLiveActivity(h, (t) => [
        row(environmentA, "a1", "running", t),
        row(environmentB, "secret", "running", t),
      ]);
      h.results.set("update-1", { status: "failed", reason: "provider_error" });
      yield* relay.setDeviceEntitlement(owner.credential, {
        version: 1,
        deviceId: phone.deviceId,
        environments: { kind: "selected", environmentIds: [environmentA] },
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const [redacted] = yield* take(h.sends, 1);
        assert.equal(redacted!.request.token, "update-1");
        assert.equal(contentOf(redacted!)?.activeCount, 1);
        assert.notInclude(new TextDecoder().decode(redacted!.request.body), "secret");
        if (attempt === 0) yield* TestClock.adjust(15_000);
      }
      h.results.delete("update-1");
      yield* TestClock.adjust(15_000);
      assert.equal(contentOf((yield* take(h.sends, 1))[0]!)?.activeCount, 1);
      yield* TestClock.adjust(15_000);
      assert.deepEqual(yield* drain(h.sends), []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("backs off further starts after each abandoned one, escalating", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      const t = yield* now;
      const env = yield* publish(environmentA, [row(environmentA, "a1", "running", t)]);
      const starts: Array<number> = [];
      // No update token ever arrives; the publisher stays alive for 45 minutes.
      for (let step = 0; step <= 90; step++) {
        for (const sent of yield* drain(h.sends)) {
          if (sent.payload.aps?.event === "start") starts.push((yield* now) - t);
        }
        yield* env.renew();
        yield* TestClock.adjust(30_000);
      }
      // Abandoned at 10 min, then 10 min of backoff; the next wait is 20 min.
      assert.deepEqual(
        starts.map((at) => Math.floor(at / minute)),
        [0, 20],
      );
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("retries a transiently refused start soon instead of after an hour", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.results.set("start-phone", { status: "failed", reason: "rate_limited" });
    yield* Effect.gen(function* () {
      const { publish, device, now } = yield* setup();
      yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      yield* publish(environmentA, [row(environmentA, "a1", "running", yield* now)]);
      yield* take(h.sends, 1);
      h.results.delete("start-phone");
      yield* TestClock.adjust(15_000);
      assert.deepEqual(yield* drain(h.sends), []);
      yield* TestClock.adjust(15_000);
      const [retried] = yield* take(h.sends, 1);
      assert.equal(retried!.payload.aps?.event, "start");
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("clears a revoked Android device's ongoing card contentlessly", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.gen(function* () {
      const { relay, owner, publish, device, now } = yield* setup();
      const tablet = yield* device("tablet", {
        entitlement: { kind: "all" },
        push: androidPush("tablet"),
        preferences: { notificationsEnabled: false },
      });
      yield* publish(environmentA, [row(environmentA, "a1", "running", yield* now)]);
      const [shown] = yield* take(h.sends, 1);
      assert.equal(shown!.payload.message?.data.active, "true");
      yield* relay.revokeDevice(owner.credential, tablet.deviceId);
      const [cleared] = yield* take(h.sends, 1);
      assert.equal(cleared!.request.token, "fcm-tablet");
      assert.equal(cleared!.payload.message?.data.active, "false");
      const body = new TextDecoder().decode(cleared!.request.body);
      assert.notInclude(body, "Thread a1");
      assert.notInclude(body, "Project a1");
      assert.notInclude(body, "/threads/");
      yield* TestClock.adjust(15_000);
      assert.deepEqual(yield* drain(h.sends), []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("ends activities whose access was removed while the relay was down", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const owner = yield* Effect.gen(function* () {
      const { owner, publish, device, now } = yield* setup();
      const phone = yield* device("phone", {
        entitlement: { kind: "all" },
        push: iosPush("phone"),
        preferences: { notificationsEnabled: false },
      });
      yield* device("tablet", {
        entitlement: { kind: "all" },
        push: androidPush("tablet"),
        preferences: { notificationsEnabled: false },
      });
      yield* publish(environmentA, [row(environmentA, "a1", "running", yield* now)]);
      const shown = yield* take(h.sends, 2);
      const start = shown.find((sent) => sent.payload.aps?.event === "start")!;
      yield* phone.registerLiveActivity(start.payload.aps!.attributes!.generation, "update-1");
      yield* drain(h.sends);
      return owner;
    }).pipe(Effect.provide(h.layer));

    // The owner removes both devices' access while push delivery is not running.
    yield* Effect.gen(function* () {
      const relay = yield* RelayRuntime.RelayRuntime;
      for (const deviceId of ["phone", "tablet"]) {
        yield* relay.setDeviceEntitlement(owner.credential, {
          version: 1,
          deviceId: SelfHostedRelayDeviceId.make(deviceId),
          environments: { kind: "selected", environmentIds: [] },
        });
      }
    }).pipe(Effect.provide(RelayRuntime.relayRuntimeLayer({ homeDirectory: h.homeDirectory })));

    const restarted = yield* harness({ homeDirectory: h.homeDirectory });
    yield* Effect.gen(function* () {
      const sent = yield* drain(restarted.sends);
      assert.sameDeepMembers(
        sent.map(({ request, payload }) => [
          request.token,
          payload.aps?.event ?? payload.message?.data.active,
        ]),
        [
          ["update-1", "end"],
          ["fcm-tablet", "false"],
        ],
      );
    }).pipe(Effect.provide(restarted.layer));
  }),
);
