import { expect, it } from "@effect/vitest";
import {
  SelfHostedRelayDeviceId,
  SelfHostedRelayGrantId,
  SelfHostedRelayId,
} from "@t3tools/contracts/selfHostedRelay";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { makeAccountStore, prepareAccount, SelfHostedRelayAccountStore } from "./account.ts";
import * as Devices from "./devices.ts";
import { SelfHostedRelayManagementFetch } from "./discovery.ts";

const relayId = SelfHostedRelayId.make("relay-one");
const session = {
  version: 1,
  relayId,
  sessionId: SelfHostedRelayGrantId.make("session-one"),
  credential: "private-session-token",
} as const;
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  alerts: { approval: true, input: false, completion: true, failure: true },
  environments: { kind: "all" },
} as const;

function fixture(respond: (url: string, init: RequestInit) => Response, deviceId?: string) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return Effect.gen(function* () {
    let raw: unknown;
    const fence = yield* Semaphore.make(1);
    const store = makeAccountStore({
      exclusive: (effect) => fence.withPermit(effect),
      read: Effect.sync(() => raw),
      write: (value) =>
        Effect.sync(() => {
          raw = value;
        }),
      newRevision: Effect.succeed("00000000-0000-4000-8000-000000000001"),
    });
    const configure = Effect.fn("test.configure")(function* () {
      const account = yield* prepareAccount({
        managementOrigin: "https://relay.example.test",
        label: "Phone",
        session: {
          ...session,
          ...(deviceId === undefined ? {} : { deviceId: SelfHostedRelayDeviceId.make(deviceId) }),
        },
      });
      yield* store.write({
        version: 2,
        revision: "00000000-0000-4000-8000-000000000002",
        account,
        withdrawal: null,
      });
    });
    const run = <A, E>(effect: Effect.Effect<A, E, SelfHostedRelayAccountStore>) =>
      effect.pipe(
        Effect.provideService(SelfHostedRelayAccountStore, store),
        Effect.provideService(SelfHostedRelayManagementFetch, (async (
          url: string | URL | Request,
          init?: RequestInit,
        ) => {
          calls.push({ url: String(url), init: init ?? {} });
          return respond(String(url), init ?? {});
        }) as typeof fetch),
      );
    return { calls, configure, run };
  });
}

it.effect("registers with the paired device subject and the session bearer only", () =>
  Effect.gen(function* () {
    const test = yield* fixture(
      () =>
        Response.json({
          version: 1,
          relayId,
          deviceId: "phone-1",
          label: "Phone",
          preferences,
          push: {
            platform: "ios",
            bundleId: "com.example.t3",
            apsEnvironment: "production",
            iosMajorVersion: 18,
            liveActivityProtocol: 1,
            hasAlertToken: true,
            hasPushToStartToken: false,
          },
        }),
      "phone-1",
    );
    expect(
      yield* test.run(Devices.registerDevice({ preferences })),
      "no account means no request",
    ).toBeNull();
    expect(test.calls).toHaveLength(0);

    yield* test.configure();
    const registration = yield* test.run(
      Devices.registerDevice({
        preferences,
        push: {
          platform: "ios",
          bundleId: "com.example.t3",
          apsEnvironment: "production",
          iosMajorVersion: 18,
          liveActivityProtocol: 1,
          alertToken: "apns-token",
        },
      }),
    );
    expect(registration?.push).toMatchObject({ hasAlertToken: true });
    const [call] = test.calls;
    expect(call?.url).toBe("https://relay.example.test/api/self-hosted-relay/v1/devices");
    expect(call?.init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
    expect(new Headers(call?.init.headers).get("authorization")).toBe(
      "Bearer private-session-token",
    );
    expect(JSON.parse(String(call?.init.body))).toEqual({
      version: 1,
      deviceId: "phone-1",
      label: "Phone",
      preferences,
      push: {
        platform: "ios",
        bundleId: "com.example.t3",
        apsEnvironment: "production",
        iosMajorVersion: 18,
        liveActivityProtocol: 1,
        alertToken: "apns-token",
      },
    });
  }),
);

it.effect("stays idle for an account paired without a device subject", () =>
  Effect.gen(function* () {
    const test = yield* fixture(() => Response.json({}));
    yield* test.configure();
    expect(yield* test.run(Devices.deviceAccount)).toBeNull();
    expect(yield* test.run(Devices.activityView)).toBeNull();
    expect(test.calls).toHaveLength(0);
  }),
);

it.effect("hands over a live activity token and reports the relay's verdict", () =>
  Effect.gen(function* () {
    const test = yield* fixture(() => Response.json({ version: 1, action: "end" }), "phone/1");
    yield* test.configure();
    const result = yield* test.run(
      Devices.registerLiveActivity({
        activityId: "activity-1",
        generation: "6f1c1e0e-3f7a-4c1b-9d55-0b6f4b6b1a11",
        updateToken: "update-token",
      }),
    );
    expect(result).toEqual({ version: 1, action: "end" });
    expect(test.calls[0]?.url).toBe(
      "https://relay.example.test/api/self-hosted-relay/v1/devices/phone%2F1/live-activities",
    );
    expect(JSON.parse(String(test.calls[0]?.init.body))).toMatchObject({
      deviceId: "phone/1",
      generation: "6f1c1e0e-3f7a-4c1b-9d55-0b6f4b6b1a11",
    });
  }),
);

it.effect("maps relay failures to typed reasons", () =>
  Effect.gen(function* () {
    let status = 401;
    const test = yield* fixture(
      () => new Response("{}", { status, headers: { "content-type": "application/json" } }),
      "phone-1",
    );
    yield* test.configure();
    expect(yield* test.run(Devices.activityView).pipe(Effect.flip)).toMatchObject({
      reason: "unauthorized",
    });
    status = 404;
    expect(yield* test.run(Devices.activityView).pipe(Effect.flip)).toMatchObject({
      reason: "not-found",
    });
  }),
);

it.effect("rejects a registration for another relay or device", () =>
  Effect.gen(function* () {
    const test = yield* fixture(
      () =>
        Response.json({
          version: 1,
          relayId: "relay-two",
          deviceId: "phone-1",
          label: "Phone",
          preferences,
        }),
      "phone-1",
    );
    yield* test.configure();
    expect(
      yield* test.run(Devices.registerDevice({ preferences })).pipe(Effect.flip),
    ).toMatchObject({ reason: "invalid-response" });
  }),
);

it.effect("withdraws with every push off and the last push identity stripped of its tokens", () =>
  Effect.gen(function* () {
    const test = yield* fixture(
      () =>
        Response.json({
          version: 1,
          relayId,
          deviceId: "phone-1",
          label: "Phone",
          preferences,
        }),
      "phone-1",
    );
    yield* test.configure();
    const identity = {
      platform: "ios",
      bundleId: "com.example.t3",
      apsEnvironment: "production",
      iosMajorVersion: 18,
      liveActivityProtocol: 1,
    } as const;
    yield* test.run(
      Devices.registerDevice({
        preferences,
        push: { ...identity, alertToken: "apns-token", pushToStartToken: "start-token" },
      }),
    );
    const store = yield* test.run(SelfHostedRelayAccountStore);
    const record = yield* store.read;
    yield* test.run(
      Effect.flatMap(SelfHostedRelayManagementFetch, (fetch) =>
        Devices.withdrawDevice(record!.account!, fetch),
      ),
    );
    const withdrawal = test.calls.at(-1);
    expect(withdrawal?.url).toBe("https://relay.example.test/api/self-hosted-relay/v1/devices");
    expect(JSON.parse(String(withdrawal?.init.body))).toEqual({
      version: 1,
      deviceId: "phone-1",
      label: "Phone",
      preferences: {
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        alerts: { approval: false, input: false, completion: false, failure: false },
        environments: { kind: "all" },
      },
      push: identity,
    });
  }),
);
