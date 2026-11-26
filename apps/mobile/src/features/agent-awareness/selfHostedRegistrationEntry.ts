import {
  SelfHostedRelayAccountStore,
  SelfHostedRelayDevices,
  SelfHostedRelayManagementFetch,
} from "@t3tools/client-runtime/self-hosted-relay";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import Constants from "expo-constants";
import { fetch as fetchManagement } from "expo/fetch";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";

import * as RelayAccountStore from "../../connection/selfHostedRelayAccountStore";
import { runtime } from "../../lib/runtime";
import { loadPreferences } from "../../persistence/imperative";
import { publishAgentActivityWidget } from "../../widgets/publishAgentActivityWidget";
import {
  addAgentLiveActivityPushTokenListener,
  addAgentLiveActivityPushToStartTokenListener,
  getAgentLiveActivities,
} from "./agentLiveActivity";
import {
  clearAndroidAgentNotifications,
  configureAndroidAgentNotifications,
} from "./androidNotifications";
import { supportsAgentAwarenessPush } from "./capabilities";
import { resolveApsEnvironment } from "./registrationPayload";
import { setAgentAwarenessSelfHostedPrecedence } from "./remoteRegistration";
import { makeSelfHostedRegistration } from "./selfHostedRegistration";

const storeEffect = Effect.cached(RelayAccountStore.make()).pipe(Effect.runSync);

const runDevices = <A, E>(effect: Effect.Effect<A, E, SelfHostedRelayAccountStore>) =>
  runtime.runPromise(
    storeEffect.pipe(
      Effect.flatMap((store) =>
        effect.pipe(
          Effect.provideService(SelfHostedRelayAccountStore, store),
          Effect.provideService(SelfHostedRelayManagementFetch, fetchManagement),
        ),
      ),
    ),
  );

function iosMajorVersion(): number {
  const major = Number.parseInt(String(Platform.Version).split(".")[0] ?? "", 10);
  return Number.isFinite(major) ? major : 0;
}

function log(context: string, error: unknown): void {
  if (!__DEV__) return;
  console.warn(`[agent-awareness] self-hosted ${context}`, {
    message: error instanceof Error ? error.message : String(error),
    traceId: findErrorTraceId(error),
  });
}

const platform = Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : "other";

export const selfHostedRelayRegistration = makeSelfHostedRegistration({
  platform,
  pushAvailable: supportsAgentAwarenessPush(),
  iosMajorVersion: Platform.OS === "ios" ? iosMajorVersion() : 0,
  androidApiLevel: Platform.OS === "android" ? Number(Platform.Version) : 0,
  appIdentifier:
    Platform.OS === "android"
      ? Constants.expoConfig?.android?.package?.trim()
      : Constants.expoConfig?.ios?.bundleIdentifier?.trim(),
  apsEnvironment: resolveApsEnvironment(Constants.expoConfig?.extra),
  account: () => runDevices(SelfHostedRelayDevices.deviceAccount),
  onAccountChange: (listener) => {
    const fiber = runtime.runFork(
      storeEffect.pipe(
        Effect.flatMap((store) => Stream.runForEach(store.changes, () => Effect.sync(listener))),
      ),
    );
    return () => {
      fiber.interruptUnsafe();
    };
  },
  onForeground: (listener) => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") listener();
    });
    return () => subscription.remove();
  },
  loadPreferences: async () => (await loadPreferences()).selfHostedRelayPush,
  registerDevice: (input) => runDevices(SelfHostedRelayDevices.registerDevice(input)),
  registerLiveActivity: (input) => runDevices(SelfHostedRelayDevices.registerLiveActivity(input)),
  activityView: () => runDevices(SelfHostedRelayDevices.activityView),
  notificationPermissionGranted: async () => (await Notifications.getPermissionsAsync()).granted,
  devicePushToken: async () => {
    const token = await Notifications.getDevicePushTokenAsync();
    return token.type === Platform.OS && typeof token.data === "string" && token.data.trim()
      ? token.data.trim()
      : null;
  },
  onDevicePushToken: (listener) => {
    const subscription = Notifications.addPushTokenListener((token) => {
      if (token.type === Platform.OS && typeof token.data === "string" && token.data.trim()) {
        listener(token.data.trim());
      }
    });
    return () => subscription.remove();
  },
  onPushToStartToken: (listener) => {
    const subscription = addAgentLiveActivityPushToStartTokenListener(listener);
    return () => subscription.remove();
  },
  onActivityToken: (listener) => {
    const subscription = addAgentLiveActivityPushTokenListener(listener);
    return () => subscription.remove();
  },
  liveActivities: getAgentLiveActivities,
  publishWidget: (source) => {
    publishAgentActivityWidget(source).catch((error: unknown) =>
      log("widget publish failed", error),
    );
  },
  configureAndroid: configureAndroidAgentNotifications,
  clearAndroid: clearAndroidAgentNotifications,
  setHostedPrecedence: setAgentAwarenessSelfHostedPrecedence,
  log,
});
