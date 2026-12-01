import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  selfHostedRelayAccountProblem,
  selfHostedRelayCommandProblem,
  type SelfHostedRelayAccountProblem,
} from "@t3tools/client-runtime/state/self-hosted-relay-account";
import Constants from "expo-constants";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { I18nProvider } from "../../i18n/I18nProvider";
import { selfHostedRelayAccount } from "../../state/selfHostedRelayAccount";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { RelayAdministrationSection } from "./RelayAdministrationSection";
import { SelfHostedRelayNotificationsSection } from "./SelfHostedRelayNotificationsSection";

export function SettingsRelayRouteScreen() {
  const insets = useSafeAreaInsets();
  return (
    <I18nProvider>
      <RelayScreen bottomInset={insets.bottom} />
    </I18nProvider>
  );
}

function RelayScreen(props: { readonly bottomInset: number }) {
  const gt = useGT();
  const state = useAtomValue(selfHostedRelayAccount.stateValueAtom);
  return (
    <SettingsScreen title={gt("Relay")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(props.bottomInset, 18) + 18 }}
      >
        {state.account === null ? <ConnectRelaySection /> : <ConnectedRelaySection />}
        <SelfHostedRelayNotificationsSection />
        <RelayAdministrationSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function useProblemMessages(): Record<SelfHostedRelayAccountProblem, string> {
  const gt = useGT();
  return {
    "invalid-pairing": gt("That is not a valid relay pairing link."),
    "pairing-rejected": gt("The relay refused this pairing. It may be used, expired or revoked."),
    unreachable: gt("Could not reach the relay. Check its address and your network."),
    storage: gt("This device could not save the relay account."),
    "invalid-response": gt("The relay sent a response this app does not understand."),
  };
}

function defaultDeviceName(): string {
  return (
    Constants.deviceName?.trim() || (Platform.OS === "android" ? "Android device" : "iOS device")
  );
}

function ConnectRelaySection() {
  const gt = useGT();
  const problems = useProblemMessages();
  const connect = useAtomCommand(selfHostedRelayAccount.connect, { reportFailure: false });
  const [pairing, setPairing] = useState("");
  const [label, setLabel] = useState(defaultDeviceName);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<SelfHostedRelayAccountProblem | null>(null);

  const submit = async () => {
    if (pending || pairing.trim() === "" || label.trim() === "") return;
    setPending(true);
    setProblem(null);
    const result = await connect({ pairing, label: label.trim() });
    setPending(false);
    if (result._tag === "Success") setPairing("");
    else if (!isAtomCommandInterrupted(result)) {
      setProblem(selfHostedRelayCommandProblem(squashAtomCommandFailure(result)));
    }
  };

  return (
    <SettingsSection
      title={gt("This device")}
      footer={
        problem === null
          ? gt(
              "Paste a pairing link from your relay to find its environments and get its notifications on this device.",
            )
          : problems[problem]
      }
    >
      <InputRow
        label={gt("Link")}
        placeholder={gt("Relay pairing link")}
        value={pairing}
        editable={!pending}
        onChangeText={setPairing}
      />
      <InputRow
        label={gt("Name")}
        placeholder={gt("Device name")}
        value={label}
        editable={!pending}
        maxLength={120}
        onChangeText={setLabel}
      />
      <ListActionRow
        icon="link"
        label={gt("Connect")}
        loading={pending}
        disabled={pairing.trim() === "" || label.trim() === ""}
        onPress={() => void submit()}
      />
    </SettingsSection>
  );
}

function ConnectedRelaySection() {
  const gt = useGT();
  const problems = useProblemMessages();
  const state = useAtomValue(selfHostedRelayAccount.stateValueAtom);
  const disconnect = useAtomCommand(selfHostedRelayAccount.disconnect, { reportFailure: false });
  const refresh = useAtomCommand(selfHostedRelayAccount.refresh, { reportFailure: false });
  const [pending, setPending] = useState<"disconnect" | "refresh" | null>(null);
  const [problem, setProblem] = useState<SelfHostedRelayAccountProblem | null>(null);
  const account = state.account;
  if (account === null) return null;

  const run = async (action: "disconnect" | "refresh") => {
    if (pending !== null) return;
    setPending(action);
    setProblem(null);
    const result = await (action === "disconnect" ? disconnect() : refresh());
    setPending(null);
    // A failed refresh lands in state.error, which the next successful refresh clears.
    if (action === "disconnect" && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setProblem(selfHostedRelayCommandProblem(squashAtomCommandFailure(result)));
    }
  };

  const directoryProblem =
    problem ?? (state.error === null ? null : selfHostedRelayAccountProblem(state.error));
  const environments = state.environments.map((environment) => environment.name).join(", ");

  return (
    <SettingsSection
      title={gt("This device")}
      {...(directoryProblem === null ? {} : { footer: problems[directoryProblem] })}
    >
      <ListRowLayout
        icon="server.rack"
        label={new URL(account.managementOrigin).host}
        description={gt("Relay {relayId}", { relayId: account.relayId })}
      />
      <ListRowLayout icon="iphone" label={gt("Device name")} description={account.label} />
      <ListRowLayout
        icon="desktopcomputer"
        label={gt("Shared environments")}
        description={
          state.refreshedAt === null
            ? gt("Waiting for the first update.")
            : environments === ""
              ? gt("The relay has not shared any environments with this device.")
              : environments
        }
      />
      <ListActionRow
        icon="arrow.clockwise"
        label={gt("Refresh")}
        description={
          state.refreshedAt === null
            ? gt("Waiting for the first update.")
            : gt("Updated {time}", { time: new Date(state.refreshedAt).toLocaleTimeString() })
        }
        loading={pending === "refresh"}
        disabled={pending !== null}
        onPress={() => void run("refresh")}
      />
      <ListActionRow
        icon="slash.circle"
        tone="danger"
        label={gt("Disconnect")}
        loading={pending === "disconnect"}
        disabled={pending !== null}
        onPress={() => void run("disconnect")}
      />
    </SettingsSection>
  );
}

function InputRow(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly editable: boolean;
  readonly maxLength?: number;
  readonly onChangeText: (value: string) => void;
}) {
  return (
    <View collapsable={false} className="h-13 flex-row items-center gap-3 px-4">
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="w-16 text-base leading-[23px] text-foreground-muted"
      >
        {props.label}
      </Text>
      <AppTextInput
        accessibilityLabel={props.placeholder}
        placeholder={props.placeholder}
        value={props.value}
        editable={props.editable}
        {...(props.maxLength === undefined ? {} : { maxLength: props.maxLength })}
        onChangeText={props.onChangeText}
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-0 flex-1 rounded-none border-0 bg-transparent p-0 text-base leading-[23px]"
      />
    </View>
  );
}
