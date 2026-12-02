import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { SelfHostedRelayPushPreferences } from "@t3tools/contracts/selfHostedRelayPush";
import { settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { I18nProvider } from "../../i18n/I18nProvider";
import { runtime } from "../../lib/runtime";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { supportsAgentAwarenessPush } from "../agent-awareness/capabilities";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  DEFAULT_SELF_HOSTED_RELAY_PUSH_PREFERENCES,
  SELF_HOSTED_LIVE_ACTIVITY_MIN_IOS,
} from "../agent-awareness/registrationPayload";
import { selfHostedRelayRegistration } from "../agent-awareness/selfHostedRegistrationEntry";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

type AlertEvent = "approval" | "input" | "completion" | "failure";

function iosSupportsLiveActivities(): boolean {
  return (
    Platform.OS !== "ios" ||
    Number.parseInt(String(Platform.Version), 10) >= SELF_HOSTED_LIVE_ACTIVITY_MIN_IOS
  );
}

/** Shown only while a self-hosted relay account owns this device's push registration. */
export function SelfHostedRelayNotificationsSection() {
  const state = useSyncExternalStore(
    selfHostedRelayRegistration.subscribe,
    selfHostedRelayRegistration.getState,
  );
  if (state.status === "inactive") return null;
  return (
    <I18nProvider>
      <SelfHostedRelayNotifications environments={state.environments} />
    </I18nProvider>
  );
}

function SelfHostedRelayNotifications(props: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentName: string;
    readonly connected: boolean;
  }>;
}) {
  const gt = useGT();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const pushAvailable = supportsAgentAwarenessPush();
  const liveActivitiesAvailable = pushAvailable && iosSupportsLiveActivities();
  const preferences =
    (AsyncResult.isSuccess(preferencesResult)
      ? preferencesResult.value.selfHostedRelayPush
      : undefined) ?? DEFAULT_SELF_HOSTED_RELAY_PUSH_PREFERENCES;
  const unavailable = gt("Unavailable in this app build");

  const save = async (next: SelfHostedRelayPushPreferences, requestPermission = false) => {
    if (requestPermission) {
      // The registration reports the resulting permission; a denial leaves the switch saved.
      await settleAsyncResult(() => runtime.runPromiseExit(requestAgentNotificationPermission));
    }
    const saved = await savePreferences({ selfHostedRelayPush: next });
    if (saved._tag === "Success") void selfHostedRelayRegistration.sync();
  };

  const setAlert = (event: AlertEvent, enabled: boolean) =>
    void save({ ...preferences, alerts: { ...preferences.alerts, [event]: enabled } });

  const scope = preferences.environments;
  const selectedIds = scope.kind === "selected" ? scope.environmentIds : [];
  const setEnvironment = (environmentId: EnvironmentId, included: boolean) => {
    const environmentIds = included
      ? [...selectedIds, environmentId]
      : selectedIds.filter((candidate) => candidate !== environmentId);
    void save({ ...preferences, environments: { kind: "selected", environmentIds } });
  };

  const alertRows: ReadonlyArray<{ readonly event: AlertEvent; readonly label: string }> = [
    { event: "approval", label: gt("Approval requests") },
    { event: "input", label: gt("Input requests") },
    { event: "completion", label: gt("Completed tasks") },
    { event: "failure", label: gt("Failed tasks") },
  ];

  return (
    <>
      <SettingsSection
        title={gt("Self-hosted relay")}
        {...(pushAvailable
          ? {}
          : {
              footer: gt(
                "This app build can't receive push notifications or Live Activities. Install a build signed with a push-enabled Apple team to turn them on.",
              ),
            })}
      >
        <SettingsSwitchRow
          icon="bell.badge"
          label={gt("Alerts")}
          disabled={!pushAvailable}
          {...(pushAvailable ? {} : { subtitle: unavailable })}
          value={pushAvailable && preferences.alerts.enabled}
          onValueChange={(enabled) =>
            void save({ ...preferences, alerts: { ...preferences.alerts, enabled } }, enabled)
          }
        />
        {alertRows.map((row) => (
          <SettingsSwitchRow
            key={row.event}
            label={row.label}
            disabled={!pushAvailable || !preferences.alerts.enabled}
            value={pushAvailable && preferences.alerts.enabled && preferences.alerts[row.event]}
            onValueChange={(enabled) => setAlert(row.event, enabled)}
          />
        ))}
        <SettingsSwitchRow
          icon="bolt.circle"
          label={Platform.OS === "android" ? gt("Ongoing notification") : gt("Live Activities")}
          disabled={!liveActivitiesAvailable}
          {...(!pushAvailable
            ? { subtitle: unavailable }
            : !liveActivitiesAvailable
              ? { subtitle: gt("Requires iOS 18 or later") }
              : {})}
          value={liveActivitiesAvailable && preferences.ongoingActivity}
          onValueChange={(ongoingActivity) =>
            void save(
              { ...preferences, ongoingActivity },
              ongoingActivity && Platform.OS === "android",
            )
          }
        />
      </SettingsSection>
      {pushAvailable ? (
        <SettingsSection
          title={gt("Activity scope")}
          footer={gt("Choose which environments this device gets alerts and activity for.")}
        >
          <ListChoiceRow
            label={gt("All environments")}
            selected={scope.kind === "all"}
            onPress={() => void save({ ...preferences, environments: { kind: "all" } })}
          />
          <ListChoiceRow
            label={gt("Selected environments")}
            selected={scope.kind === "selected"}
            onPress={() =>
              void save({
                ...preferences,
                environments: { kind: "selected", environmentIds: selectedIds },
              })
            }
          />
          {scope.kind === "selected"
            ? props.environments.map((environment) => (
                <SettingsSwitchRow
                  key={environment.environmentId}
                  label={environment.environmentName}
                  {...(environment.connected ? {} : { subtitle: gt("Offline") })}
                  value={selectedIds.includes(environment.environmentId)}
                  onValueChange={(included) => setEnvironment(environment.environmentId, included)}
                />
              ))
            : null}
        </SettingsSection>
      ) : null}
    </>
  );
}
