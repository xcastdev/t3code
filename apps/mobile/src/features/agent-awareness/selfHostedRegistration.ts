import type { SelfHostedRelayDeviceAccount } from "@t3tools/client-runtime/self-hosted-relay";
import type {
  SelfHostedRelayDeviceRegistration,
  SelfHostedRelayRegisterDeviceInput,
} from "@t3tools/contracts/selfHostedRelay";
import type { SelfHostedRelayActivityView } from "@t3tools/contracts/selfHostedRelayActivity";
import type {
  SelfHostedRelayPushPreferences,
  SelfHostedRelayRegisterLiveActivityInput,
  SelfHostedRelayRegisterLiveActivityResult,
} from "@t3tools/contracts/selfHostedRelayPush";

import type { AgentActivityWidgetSource } from "../../widgets/agentActivityWidgetTimeline";
import {
  makeSelfHostedRelayDeviceRegistration,
  SELF_HOSTED_LIVE_ACTIVITY_MIN_IOS,
  type SelfHostedRelayNativePush,
} from "./registrationPayload";

export interface SelfHostedLocalLiveActivity {
  getId(): string;
  /** The relay generation attribute; null for an activity the app started itself. */
  getGeneration(): string | null;
  getPushToken(): Promise<string | null>;
  end(dismissalPolicy: "immediate"): Promise<void>;
}

export interface SelfHostedActivityTokenEvent {
  readonly activityId: string;
  readonly generation: string;
  readonly pushToken: string;
}

type Unsubscribe = () => void;

export interface SelfHostedRegistrationDeps {
  readonly platform: "ios" | "android" | "other";
  /** False on Personal Team and other builds without native push: no token API is touched. */
  readonly pushAvailable: boolean;
  readonly iosMajorVersion: number;
  readonly androidApiLevel: number;
  /** iOS bundle identifier or Android application id. */
  readonly appIdentifier: string | undefined;
  readonly apsEnvironment: "sandbox" | "production";
  readonly account: () => Promise<SelfHostedRelayDeviceAccount | null>;
  readonly onAccountChange: (listener: () => void) => Unsubscribe;
  readonly onForeground: (listener: () => void) => Unsubscribe;
  readonly loadPreferences: () => Promise<SelfHostedRelayPushPreferences | undefined>;
  readonly registerDevice: (
    input: Pick<SelfHostedRelayRegisterDeviceInput, "preferences" | "push">,
  ) => Promise<SelfHostedRelayDeviceRegistration | null>;
  readonly registerLiveActivity: (
    input: Omit<SelfHostedRelayRegisterLiveActivityInput, "version" | "deviceId">,
  ) => Promise<SelfHostedRelayRegisterLiveActivityResult | null>;
  readonly activityView: () => Promise<SelfHostedRelayActivityView | null>;
  readonly notificationPermissionGranted: () => Promise<boolean>;
  readonly devicePushToken: () => Promise<string | null>;
  readonly onDevicePushToken: (listener: (token: string) => void) => Unsubscribe;
  readonly onPushToStartToken: (listener: (token: string) => void) => Unsubscribe;
  readonly onActivityToken: (
    listener: (event: SelfHostedActivityTokenEvent) => void,
  ) => Unsubscribe;
  readonly liveActivities: () => ReadonlyArray<SelfHostedLocalLiveActivity>;
  readonly publishWidget: (source: AgentActivityWidgetSource) => void;
  readonly configureAndroid: (deviceId: string, relayId: string, ongoingEnabled: boolean) => void;
  readonly clearAndroid: () => void;
  /** Hands push ownership between the hosted and self-hosted relays; true only once deliverable. */
  readonly setHostedPrecedence: (selfHostedActive: boolean) => void;
  readonly log: (context: string, error: unknown) => void;
}

export type SelfHostedRegistrationStatus = "inactive" | "pending" | "registered" | "failed";

export interface SelfHostedRegistrationState {
  readonly status: SelfHostedRegistrationStatus;
  readonly registration: SelfHostedRelayDeviceRegistration | null;
  readonly environments: SelfHostedRelayActivityView["environments"];
}

const INACTIVE: SelfHostedRegistrationState = {
  status: "inactive",
  registration: null,
  environments: [],
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function makeSelfHostedRegistration(deps: SelfHostedRegistrationDeps) {
  const nativeIos = deps.platform === "ios" && deps.pushAvailable;
  const pushToStartSupported =
    nativeIos && deps.iosMajorVersion >= SELF_HOSTED_LIVE_ACTIVITY_MIN_IOS;
  let started = false;
  let active: SelfHostedRelayDeviceAccount | null = null;
  // Push moves off T3 Connect only once the relay confirms it can deliver to this app identity.
  let owning = false;
  let accountSubscriptions: Unsubscribe[] = [];
  let deviceToken: string | null = null;
  let pushToStartToken: string | null = null;
  // Activity id to the update token the relay last accepted for it.
  const handedOver = new Map<string, string>();
  let running: Promise<void> | null = null;
  let handoffs = Promise.resolve();
  let rerun = false;
  let state = INACTIVE;
  const listeners = new Set<() => void>();

  const setState = (next: Partial<SelfHostedRegistrationState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };

  const attempt = async <A>(
    context: string,
    operation: () => Promise<A>,
  ): Promise<A | undefined> => {
    try {
      return await operation();
    } catch (error) {
      deps.log(context, error);
      return undefined;
    }
  };

  const endActivity = (activity: SelfHostedLocalLiveActivity, context: string) => {
    handedOver.delete(activity.getId());
    activity.end("immediate").catch((error: unknown) => deps.log(context, error));
  };

  const localActivities = () =>
    nativeIos
      ? (() => {
          try {
            return deps.liveActivities();
          } catch (error) {
            deps.log("live activity lookup failed", error);
            return [];
          }
        })()
      : [];

  const generationOf = (activity: SelfHostedLocalLiveActivity) => {
    try {
      return activity.getGeneration();
    } catch {
      // Binaries built before the generation attribute cannot carry a relay activity.
      return null;
    }
  };

  const handOver = async (
    event: SelfHostedActivityTokenEvent,
    activity?: SelfHostedLocalLiveActivity,
  ) => {
    const result = await deps.registerLiveActivity({
      activityId: event.activityId,
      generation: event.generation,
      updateToken: event.pushToken,
    });
    if (result === null) return;
    if (result.action === "keep") {
      handedOver.set(event.activityId, event.pushToken);
      return;
    }
    const target =
      activity ?? localActivities().find((candidate) => candidate.getId() === event.activityId);
    if (target) endActivity(target, "ending a retired live activity failed");
  };

  const handleActivityToken = async (event: SelfHostedActivityTokenEvent) => {
    if (handedOver.get(event.activityId) === event.pushToken) return;
    if (!UUID.test(event.generation)) return;
    const account = active ?? (await attempt("self-hosted account read failed", deps.account));
    if (!account) return;
    await attempt("live activity token handoff failed", () => handOver(event));
  };

  const activate = (account: SelfHostedRelayDeviceAccount) => {
    active = account;
    if (!deps.pushAvailable || deps.platform === "other") return;
    accountSubscriptions.push(
      deps.onDevicePushToken((token) => {
        if (token === deviceToken) return;
        deviceToken = token;
        void sync();
      }),
    );
    if (pushToStartSupported) {
      accountSubscriptions.push(
        deps.onPushToStartToken((token) => {
          if (token === pushToStartToken) return;
          pushToStartToken = token;
          void sync();
        }),
      );
    }
  };

  const configureAndroid = (account: SelfHostedRelayDeviceAccount, ongoing: boolean) => {
    if (deps.platform === "android" && deps.pushAvailable) {
      deps.configureAndroid(account.deviceId, account.relayId, ongoing);
    }
  };

  const release = () => {
    if (!owning) return;
    owning = false;
    if (deps.platform === "android" && deps.pushAvailable) deps.clearAndroid();
    deps.setHostedPrecedence(false);
  };

  const deactivate = () => {
    for (const unsubscribe of accountSubscriptions) unsubscribe();
    accountSubscriptions = [];
    active = null;
    deviceToken = null;
    pushToStartToken = null;
    release();
    // Nothing will update or end these once the account is gone.
    for (const activity of localActivities()) {
      if (generationOf(activity) !== null) {
        endActivity(activity, "live activity cleanup after relay removal failed");
      }
    }
    handedOver.clear();
    setState(INACTIVE);
  };

  const nativePush = async (): Promise<SelfHostedRelayNativePush | null> => {
    if (!deps.pushAvailable || deps.platform === "other") return null;
    const granted =
      (await attempt("notification permission read failed", deps.notificationPermissionGranted)) ??
      false;
    // Android data delivery does not need notification permission; iOS alerts do.
    if (deps.platform === "android" || granted) {
      const looked = await attempt("native push token lookup failed", deps.devicePushToken);
      if (looked) deviceToken = looked;
    }
    return deps.platform === "android"
      ? {
          platform: "android",
          appId: deps.appIdentifier,
          apiLevel: deps.androidApiLevel,
          notificationPermissionGranted: granted,
          fcmToken: deviceToken,
        }
      : {
          platform: "ios",
          bundleId: deps.appIdentifier,
          apsEnvironment: deps.apsEnvironment,
          iosMajorVersion: deps.iosMajorVersion,
          notificationPermissionGranted: granted,
          alertToken: granted ? deviceToken : null,
          pushToStartToken,
        };
  };

  const register = async (account: SelfHostedRelayDeviceAccount) => {
    const preferences = await attempt(
      "self-hosted push preference read failed",
      deps.loadPreferences,
    );
    const body = makeSelfHostedRelayDeviceRegistration({ preferences, push: await nativePush() });
    // While owning, configure first so a data message right after the POST is not dropped.
    if (owning) configureAndroid(account, body.preferences.liveActivitiesEnabled);
    if (state.status !== "registered") setState({ status: "pending" });
    try {
      const registration = await deps.registerDevice(body);
      if (registration === null || active !== account) return;
      setState({ status: "registered", registration });
      if (registration.pushDeliverable !== true) {
        release();
      } else if (!owning) {
        owning = true;
        deps.setHostedPrecedence(true);
        configureAndroid(account, body.preferences.liveActivitiesEnabled);
      }
    } catch (error) {
      if (state.status !== "registered") setState({ status: "failed" });
      deps.log("self-hosted device registration failed", error);
    }
  };

  const reconcileActivities = async () => {
    if (!nativeIos) return;
    for (const activity of localActivities()) {
      const generation = generationOf(activity);
      if (generation === null || !UUID.test(generation)) {
        // App-started activities belong to T3 Connect until this relay owns push.
        if (owning) endActivity(activity, "ending an unmanaged live activity failed");
        continue;
      }
      // The relay answers `end` for a retired or unknown generation.
      const pushToken = await attempt("live activity token read failed", () =>
        activity.getPushToken(),
      );
      if (!pushToken) continue;
      await attempt("live activity token handoff failed", () =>
        handOver({ activityId: activity.getId(), generation, pushToken }, activity),
      );
    }
  };

  const refreshActivityView = async () => {
    const view = await attempt("self-hosted activity read failed", deps.activityView);
    if (view === null) return;
    // The widget follows whichever relay owns push.
    const ownsWidget = deps.platform === "ios" && owning;
    if (view === undefined) {
      if (ownsWidget) deps.publishWidget({ kind: "unavailable" });
      return;
    }
    setState({ environments: view.environments });
    if (ownsWidget) deps.publishWidget({ kind: "snapshot", aggregate: view.aggregate });
  };

  const syncOnce = async () => {
    const account = await attempt("self-hosted account read failed", deps.account);
    // An unreadable account store keeps the current state rather than tearing it down.
    if (account === undefined) return;
    if (
      active !== null &&
      (account === null ||
        account.deviceId !== active.deviceId ||
        account.relayId !== active.relayId)
    ) {
      deactivate();
    }
    if (account === null) return;
    if (active === null) activate(account);
    await register(account);
    await reconcileActivities();
    await refreshActivityView();
  };

  const sync = (): Promise<void> => {
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          rerun = false;
          await syncOnce();
        } while (rerun);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return {
    /** Idempotent; called once at app entry, before React mounts. */
    start(): Promise<void> {
      if (started || deps.platform === "other") return Promise.resolve();
      started = true;
      // Push-started activities hand their token over even when launched in the background.
      if (nativeIos) {
        deps.onActivityToken((event) => {
          // Serialized so a rotated token is never overtaken by the older one.
          handoffs = handoffs.then(() => handleActivityToken(event));
        });
      }
      deps.onAccountChange(() => void sync());
      deps.onForeground(() => void sync());
      return sync();
    },
    sync,
    /** Resolves once the current registration pass, including any queued rerun, finishes. */
    settled: async (): Promise<void> => {
      await Promise.all([running, handoffs]);
    },
    getState: (): SelfHostedRegistrationState => state,
    subscribe(listener: () => void): Unsubscribe {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type SelfHostedRegistration = ReturnType<typeof makeSelfHostedRegistration>;
