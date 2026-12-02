import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { selfHostedRelayRegistration } from "../agent-awareness/selfHostedRegistrationEntry";
import { ExternalNotificationsSection } from "./ExternalNotificationsSection";
import { SelfHostedRelayNotificationsSection } from "./SelfHostedRelayNotificationsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsNotificationsRouteScreen() {
  const gt = useGT();
  const selfHostedRelayActive =
    useSyncExternalStore(
      selfHostedRelayRegistration.subscribe,
      selfHostedRelayRegistration.getState,
    ).status !== "inactive";
  return (
    <SettingsScreen title={gt("Notifications")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
      >
        {selfHostedRelayActive ? (
          <SelfHostedRelayNotificationsSection />
        ) : (
          <Text className="text-base text-foreground-muted">
            {gt("Pair a relay in Settings → Relay to get agent notifications on this device.")}
          </Text>
        )}
        <ExternalNotificationsSection />
      </ScrollView>
    </SettingsScreen>
  );
}
