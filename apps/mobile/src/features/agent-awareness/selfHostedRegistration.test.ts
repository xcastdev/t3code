import type { SelfHostedRelayDeviceAccount } from "@t3tools/client-runtime/self-hosted-relay";
import {
  SelfHostedRelayDeviceId,
  SelfHostedRelayId,
  type SelfHostedRelayDeviceRegistration,
} from "@t3tools/contracts/selfHostedRelay";
import type { SelfHostedRelayRegisterLiveActivityResult } from "@t3tools/contracts/selfHostedRelayPush";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./capabilities", () => ({ supportsAgentAwarenessPush: () => true }));

import {
  makeSelfHostedRegistration,
  type SelfHostedActivityTokenEvent,
  type SelfHostedLocalLiveActivity,
  type SelfHostedRegistrationDeps,
} from "./selfHostedRegistration";

const account: SelfHostedRelayDeviceAccount = {
  relayId: SelfHostedRelayId.make("relay-1"),
  deviceId: SelfHostedRelayDeviceId.make("phone-1"),
  label: "Phone",
};
const GENERATION = "6f1c1e0e-3f7a-4c1b-9d55-0b6f4b6b1a11";

function listenerSlot<A>() {
  const listeners: Array<(value: A) => void> = [];
  return {
    listeners,
    add: vi.fn((listener: (value: A) => void) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    }),
    emit: (value: A) => {
      for (const listener of listeners.slice()) listener(value);
    },
  };
}

function localActivity(id: string, generation: string | null, token: string | null = null) {
  return {
    getId: () => id,
    getGeneration: () => generation,
    getPushToken: vi.fn(() => Promise.resolve(token)),
    end: vi.fn(() => Promise.resolve()),
  } satisfies SelfHostedLocalLiveActivity;
}

function setup(
  options: Partial<
    Pick<
      SelfHostedRegistrationDeps,
      "platform" | "pushAvailable" | "iosMajorVersion" | "androidApiLevel"
    >
  > = {},
) {
  let current: SelfHostedRelayDeviceAccount | null = account;
  let deliverable: boolean | undefined = true;
  const accountChanges = listenerSlot<void>();
  const deviceTokens = listenerSlot<string>();
  const pushToStartTokens = listenerSlot<string>();
  const activityTokens = listenerSlot<SelfHostedActivityTokenEvent>();
  const deps = {
    platform: "ios" as const,
    pushAvailable: true,
    iosMajorVersion: 18,
    androidApiLevel: 0,
    appIdentifier: "com.example.t3",
    apsEnvironment: "production" as const,
    account: vi.fn(() => Promise.resolve(current)),
    onAccountChange: vi.fn((listener: () => void) => accountChanges.add(() => listener())),
    onForeground: vi.fn(() => () => {}),
    loadPreferences: vi.fn(() => Promise.resolve(undefined)),
    registerDevice: vi.fn((input: Parameters<SelfHostedRegistrationDeps["registerDevice"]>[0]) =>
      Promise.resolve({
        version: 1,
        relayId: account.relayId,
        deviceId: account.deviceId,
        label: "Phone",
        preferences: input.preferences,
        ...(deliverable === undefined ? {} : { pushDeliverable: deliverable }),
      } as SelfHostedRelayDeviceRegistration),
    ),
    registerLiveActivity: vi.fn((): Promise<SelfHostedRelayRegisterLiveActivityResult> =>
      Promise.resolve({ version: 1, action: "keep" }),
    ),
    activityView: vi.fn(() =>
      Promise.resolve({
        version: 1 as const,
        generatedAt: "now",
        environments: [],
        aggregate: null,
      }),
    ),
    notificationPermissionGranted: vi.fn(() => Promise.resolve(true)),
    devicePushToken: vi.fn((): Promise<string | null> => Promise.resolve("apns-1")),
    onDevicePushToken: vi.fn(deviceTokens.add),
    onPushToStartToken: vi.fn(pushToStartTokens.add),
    onActivityToken: vi.fn(activityTokens.add),
    liveActivities: vi.fn((): ReadonlyArray<SelfHostedLocalLiveActivity> => []),
    publishWidget: vi.fn(),
    configureAndroid: vi.fn(),
    clearAndroid: vi.fn(),
    setHostedPrecedence: vi.fn(),
    log: vi.fn(),
  };
  const registration = makeSelfHostedRegistration({ ...deps, ...options });
  return {
    deps,
    registration,
    deviceTokens,
    pushToStartTokens,
    activityTokens,
    setDeliverable: (next: boolean | undefined) => {
      deliverable = next;
    },
    setAccount: (next: SelfHostedRelayDeviceAccount | null) => {
      current = next;
      accountChanges.emit();
    },
  };
}

describe("self-hosted relay registration", () => {
  it("registers a Personal Team build without touching any push token API", async () => {
    const test = setup({ pushAvailable: false });
    await test.registration.start();

    expect(test.deps.registerDevice).toHaveBeenCalledOnce();
    const [body] = test.deps.registerDevice.mock.calls[0]!;
    expect(body.push).toBeUndefined();
    expect(body.preferences).toMatchObject({
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
    });
    for (const tokenApi of [
      test.deps.notificationPermissionGranted,
      test.deps.devicePushToken,
      test.deps.onDevicePushToken,
      test.deps.onPushToStartToken,
      test.deps.onActivityToken,
      test.deps.liveActivities,
    ]) {
      expect(tokenApi).not.toHaveBeenCalled();
    }
    expect(test.registration.getState().status).toBe("registered");
  });

  it("re-registers with the replacement token when the native token rotates", async () => {
    const test = setup({ platform: "android", androidApiLevel: 34 });
    test.deps.notificationPermissionGranted.mockResolvedValue(false);
    test.deps.devicePushToken.mockResolvedValue("fcm-1");
    await test.registration.start();
    expect(test.deps.configureAndroid).toHaveBeenCalledWith("phone-1", "relay-1", false);
    expect(test.deps.registerDevice.mock.calls[0]![0].push).toEqual({
      platform: "android",
      appId: "com.example.t3",
      apiLevel: 34,
      notificationPermission: "denied",
      fcmToken: "fcm-1",
    });

    test.deps.devicePushToken.mockResolvedValue(null);
    test.deviceTokens.emit("fcm-2");
    await test.registration.settled();

    expect(test.deps.registerDevice).toHaveBeenCalledTimes(2);
    expect(test.deps.registerDevice.mock.calls[1]![0].push).toMatchObject({ fcmToken: "fcm-2" });
  });

  it("registers the push-to-start token it observes on iOS 18", async () => {
    const test = setup();
    await test.registration.start();
    test.pushToStartTokens.emit("start-1");
    await test.registration.settled();

    expect(test.deps.registerDevice.mock.calls.at(-1)![0].push).toMatchObject({
      platform: "ios",
      alertToken: "apns-1",
      pushToStartToken: "start-1",
      liveActivityProtocol: 1,
    });
  });

  it("ends a push-started activity the relay answers with end", async () => {
    const activity = localActivity("activity-1", GENERATION);
    const test = setup();
    test.deps.registerLiveActivity.mockResolvedValue({ version: 1, action: "end" });
    await test.registration.start();
    test.deps.liveActivities.mockReturnValue([activity]);

    test.activityTokens.emit({
      activityId: "activity-1",
      generation: GENERATION,
      pushToken: "u-1",
    });
    await test.registration.settled();

    expect(test.deps.registerLiveActivity).toHaveBeenCalledWith({
      activityId: "activity-1",
      generation: GENERATION,
      updateToken: "u-1",
    });
    expect(activity.end).toHaveBeenCalledWith("immediate");
  });

  it("ends app-started activities once it owns push and relay ones only on end", async () => {
    const unmanaged = localActivity("app-started", null);
    const tracked = localActivity("tracked", GENERATION, "u-1");
    const test = setup();
    test.deps.liveActivities.mockReturnValue([unmanaged, tracked]);

    await test.registration.sync();
    expect(unmanaged.end).toHaveBeenCalledWith("immediate");
    expect(test.deps.registerLiveActivity).toHaveBeenCalledWith({
      activityId: "tracked",
      generation: GENERATION,
      updateToken: "u-1",
    });
    await test.registration.sync();
    expect(tracked.end).not.toHaveBeenCalled();

    test.deps.registerLiveActivity.mockResolvedValue({ version: 1, action: "end" });
    await test.registration.sync();
    expect(tracked.end).toHaveBeenCalledWith("immediate");
  });

  it("keeps hosted push until the relay can deliver to this app, and returns it", async () => {
    const hostedActivity = localActivity("hosted", null);
    const test = setup();
    test.deps.liveActivities.mockReturnValue([hostedActivity]);
    test.setDeliverable(undefined);
    await test.registration.start();
    expect(test.deps.setHostedPrecedence).not.toHaveBeenCalledWith(true);
    expect(hostedActivity.end).not.toHaveBeenCalled();
    expect(test.deps.publishWidget).not.toHaveBeenCalled();

    test.setDeliverable(true);
    await test.registration.sync();
    expect(test.deps.setHostedPrecedence).toHaveBeenLastCalledWith(true);
    expect(hostedActivity.end).toHaveBeenCalled();

    test.setDeliverable(false);
    await test.registration.sync();
    expect(test.deps.setHostedPrecedence).toHaveBeenLastCalledWith(false);
  });

  it("configures the Android card only while it owns push", async () => {
    const test = setup({ platform: "android", androidApiLevel: 34 });
    test.setDeliverable(false);
    await test.registration.start();
    expect(test.deps.configureAndroid).not.toHaveBeenCalled();

    test.setDeliverable(true);
    await test.registration.sync();
    expect(test.deps.configureAndroid).toHaveBeenCalledWith("phone-1", "relay-1", true);

    test.setDeliverable(false);
    await test.registration.sync();
    expect(test.deps.clearAndroid).toHaveBeenCalledOnce();
    expect(test.deps.setHostedPrecedence).toHaveBeenLastCalledWith(false);
  });

  it("takes push over from the hosted relay and hands it back when the account goes", async () => {
    const test = setup({ platform: "android", androidApiLevel: 34 });
    await test.registration.start();
    expect(test.deps.setHostedPrecedence).toHaveBeenLastCalledWith(true);

    test.setAccount(null);
    await test.registration.settled();
    expect(test.deps.setHostedPrecedence).toHaveBeenLastCalledWith(false);
    expect(test.deps.clearAndroid).toHaveBeenCalledOnce();
    expect(test.deviceTokens.listeners).toHaveLength(0);
    expect(test.registration.getState().status).toBe("inactive");
  });
});
