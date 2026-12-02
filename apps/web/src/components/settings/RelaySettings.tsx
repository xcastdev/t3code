import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  selfHostedRelayAccountProblem,
  selfHostedRelayCommandProblem,
  type SelfHostedRelayAccountProblem,
} from "@t3tools/client-runtime/state/self-hosted-relay-account";
import { useGT } from "gt-react";
import { useContext, useState, type FormEvent } from "react";

import { isElectron } from "../../env";
import { selfHostedRelayAccount } from "../../state/selfHostedRelayAccount";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RelayAdministration } from "./RelayAdministration";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

export function RelaySettingsPanel() {
  return (
    <SettingsPageContainer>
      <RelayThisDeviceSection />
      <RelayAdministration />
    </SettingsPageContainer>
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

function RelayThisDeviceSection() {
  const gt = useGT();
  const state = useAtomValue(selfHostedRelayAccount.stateValueAtom);
  return (
    <SettingsSection id="relay-this-device" title={gt("This device")}>
      {state.account === null ? <ConnectRelayForm /> : <ConnectedRelay />}
    </SettingsSection>
  );
}

function ConnectRelayForm() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const problems = useProblemMessages();
  const [pairing, setPairing] = useState("");
  const [label, setLabel] = useState(() => (isElectron ? gt("Desktop app") : gt("Web browser")));
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<SelfHostedRelayAccountProblem | null>(null);
  const available = useAtomValue(selfHostedRelayAccount.availableValueAtom);
  const locked = pending || !available;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    setPending(true);
    setProblem(null);
    const result = await runAtomCommand(
      registry,
      selfHostedRelayAccount.connect,
      {
        pairing,
        label: label.trim(),
      },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Success") setPairing("");
    else if (!isAtomCommandInterrupted(result)) {
      setProblem(selfHostedRelayCommandProblem(squashAtomCommandFailure(result)));
    }
  };

  return (
    <SettingsRow
      title={gt("Connect to a relay")}
      description={
        !available ? (
          gt(
            "This browser cannot keep a relay account on this page. Open T3 Code over HTTPS or use the desktop app.",
          )
        ) : problem === null ? (
          gt(
            "Paste a pairing link from your relay to find its environments and get its notifications on this device.",
          )
        ) : (
          <span role="alert" className="text-destructive-foreground">
            {problems[problem]}
          </span>
        )
      }
    >
      <form
        className="grid gap-2 pb-3 @min-[32rem]/settings-row:grid-cols-[2fr_1fr_auto]"
        onSubmit={submit}
      >
        <Input
          size="sm"
          aria-label={gt("Relay pairing link")}
          placeholder={gt("Relay pairing link")}
          autoComplete="off"
          spellCheck={false}
          value={pairing}
          disabled={locked}
          onChange={(event) => setPairing(event.target.value)}
        />
        <Input
          size="sm"
          aria-label={gt("Device name")}
          placeholder={gt("Device name")}
          maxLength={120}
          value={label}
          disabled={locked}
          onChange={(event) => setLabel(event.target.value)}
        />
        <Button
          type="submit"
          size="xs"
          disabled={locked || pairing.trim() === "" || label.trim() === ""}
        >
          {pending ? gt("Connecting…") : gt("Connect")}
        </Button>
      </form>
    </SettingsRow>
  );
}

function ConnectedRelay() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const problems = useProblemMessages();
  const state = useAtomValue(selfHostedRelayAccount.stateValueAtom);
  const [pending, setPending] = useState<"disconnect" | "refresh" | null>(null);
  const [problem, setProblem] = useState<SelfHostedRelayAccountProblem | null>(null);
  const account = state.account;
  if (account === null) return null;

  const run = async (action: "disconnect" | "refresh") => {
    if (pending !== null) return;
    setPending(action);
    setProblem(null);
    const command =
      action === "disconnect" ? selfHostedRelayAccount.disconnect : selfHostedRelayAccount.refresh;
    const result = await runAtomCommand(registry, command, undefined, { reportFailure: false });
    setPending(null);
    // A failed refresh lands in state.error, which the next successful refresh clears.
    if (action === "disconnect" && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setProblem(selfHostedRelayCommandProblem(squashAtomCommandFailure(result)));
    }
  };

  const directoryProblem = state.error === null ? null : selfHostedRelayAccountProblem(state.error);
  const environments = state.environments.map((environment) => environment.name).join(", ");

  return (
    <>
      <SettingsRow
        title={new URL(account.managementOrigin).host}
        description={
          problem === null ? (
            gt("Relay {relayId} · {origin}", {
              relayId: account.relayId,
              origin: account.managementOrigin,
            })
          ) : (
            <span role="alert" className="text-destructive-foreground">
              {problems[problem]}
            </span>
          )
        }
        control={
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={pending !== null}
            onClick={() => void run("disconnect")}
          >
            {pending === "disconnect" ? gt("Disconnecting…") : gt("Disconnect")}
          </Button>
        }
      />
      <SettingsRow title={gt("Device name")} description={account.label} />
      <SettingsRow
        title={gt("Environment directory")}
        description={
          directoryProblem !== null ? (
            <span role="alert" className="text-destructive-foreground">
              {problems[directoryProblem]}
            </span>
          ) : state.refreshedAt === null ? (
            gt("Waiting for the first update.")
          ) : (
            gt("Updated {time}", {
              time: formatDayAwareTimestamp(new Date(state.refreshedAt).toISOString(), "locale"),
            })
          )
        }
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={pending !== null}
            onClick={() => void run("refresh")}
          >
            {pending === "refresh" ? gt("Refreshing…") : gt("Refresh")}
          </Button>
        }
      />
      <SettingsRow
        title={gt("Shared environments")}
        description={
          state.refreshedAt === null
            ? gt("Waiting for the first update.")
            : environments === ""
              ? gt("The relay has not shared any environments with this device.")
              : environments
        }
      />
    </>
  );
}
