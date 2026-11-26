import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./capabilities", () => ({ supportsAgentAwarenessPush: () => true }));

import {
  makeSelfHostedRelayDeviceRegistration,
  resolveApsEnvironment,
} from "./registrationPayload";

const ios = {
  platform: "ios",
  bundleId: "com.example.t3",
  apsEnvironment: "production",
  iosMajorVersion: 18,
  notificationPermissionGranted: true,
  alertToken: "apns-1",
  pushToStartToken: "start-1",
} as const;

describe("makeSelfHostedRelayDeviceRegistration", () => {
  it("sends the user's narrowed scope and per-event alert choices", () => {
    const environments = {
      kind: "selected",
      environmentIds: [EnvironmentId.make("env-1")],
    } as const;
    expect(
      makeSelfHostedRelayDeviceRegistration({
        preferences: {
          alerts: { enabled: true, approval: true, input: false, completion: true, failure: false },
          ongoingActivity: false,
          environments,
        },
        push: ios,
      }),
    ).toEqual({
      preferences: {
        notificationsEnabled: true,
        liveActivitiesEnabled: false,
        alerts: { approval: true, input: false, completion: true, failure: false },
        environments,
      },
      push: {
        platform: "ios",
        bundleId: "com.example.t3",
        apsEnvironment: "production",
        iosMajorVersion: 18,
        liveActivityProtocol: 1,
        alertToken: "apns-1",
        pushToStartToken: "start-1",
      },
    });
  });

  it("drops what the device cannot receive", () => {
    const beforeIos18 = makeSelfHostedRelayDeviceRegistration({
      preferences: undefined,
      push: { ...ios, iosMajorVersion: 17, notificationPermissionGranted: false },
    });
    expect(beforeIos18.preferences).toMatchObject({
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
    });
    expect(beforeIos18.push).not.toHaveProperty("alertToken");
    expect(beforeIos18.push).not.toHaveProperty("pushToStartToken");

    expect(
      makeSelfHostedRelayDeviceRegistration({ preferences: undefined, push: null }),
    ).not.toHaveProperty("push");
    expect(
      makeSelfHostedRelayDeviceRegistration({
        preferences: undefined,
        push: { ...ios, bundleId: undefined },
      }),
    ).not.toHaveProperty("push");
  });

  it("maps Android permission to granted or denied and keeps the FCM token either way", () => {
    const android = {
      platform: "android",
      appId: "com.example.t3",
      apiLevel: 34,
      notificationPermissionGranted: false,
      fcmToken: "fcm-1",
    } as const;
    const denied = makeSelfHostedRelayDeviceRegistration({ preferences: undefined, push: android });
    expect(denied.push).toEqual({
      platform: "android",
      appId: "com.example.t3",
      apiLevel: 34,
      notificationPermission: "denied",
      fcmToken: "fcm-1",
    });
    expect(denied.preferences.liveActivitiesEnabled).toBe(false);
    const granted = makeSelfHostedRelayDeviceRegistration({
      preferences: undefined,
      push: { ...android, notificationPermissionGranted: true },
    });
    expect(granted.push).toMatchObject({ notificationPermission: "granted" });
    expect(granted.preferences).toMatchObject({
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
    });
  });
});

describe("resolveApsEnvironment", () => {
  it("follows the signed entitlement in app config over the app variant", () => {
    expect(resolveApsEnvironment({ appVariant: "production", apsEnvironment: "sandbox" })).toBe(
      "sandbox",
    );
    expect(resolveApsEnvironment({ appVariant: "development", apsEnvironment: "production" })).toBe(
      "production",
    );
    expect(resolveApsEnvironment({ appVariant: "development" })).toBe("sandbox");
    expect(resolveApsEnvironment(undefined)).toBe("production");
  });
});
