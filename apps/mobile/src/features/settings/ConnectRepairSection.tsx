import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsSection } from "./components/SettingsSection";

export function ConnectRepairSection(props: {
  readonly onPairDirectly: () => void;
  readonly onUseRelay: () => void;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={gt("Needs re-pair")}>
      <View className="p-4">
        <Text className="text-sm text-foreground-muted">
          {gt(
            "Paired through T3 Connect, which this app no longer uses. Pair it again to keep using it.",
          )}
        </Text>
      </View>
      <SettingsActionRow icon="link" label={gt("Pair directly")} onPress={props.onPairDirectly} />
      <SettingsActionRow icon="server.rack" label={gt("Use a relay")} onPress={props.onUseRelay} />
    </SettingsSection>
  );
}
