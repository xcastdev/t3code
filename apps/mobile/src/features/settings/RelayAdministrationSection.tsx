import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  RELAY_PAIRING_PERMISSIONS,
  type RelayPairingKind,
  relayGrantAllows,
  relayPairingEnvironments,
  relayReadResult,
  relayPairingSubject,
  type SelfHostedRelayAdminProblem,
  selfHostedRelayAdminProblem,
} from "@t3tools/client-runtime/state/self-hosted-relay-admin";
import type { EnvironmentId } from "@t3tools/contracts";
import type { SelfHostedRelayEnvironmentScope } from "@t3tools/contracts/selfHostedRelay";
import type {
  SelfHostedRelayAdminGrant,
  SelfHostedRelayAdminIssuedPairing,
  SelfHostedRelayAdminLink,
  SelfHostedRelayAdminRead,
} from "@t3tools/contracts/selfHostedRelayAdmin";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppTextInput } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { relayAdmin } from "../../state/selfHostedRelayAdmin";
import { SettingsSection } from "./components/SettingsSection";

// Web-only by decision: destination editing, scheduled task ingress, device entitlement edits,
// custom pairing permissions and encrypted backup export (a file download).

type Scoped = { readonly environmentId: EnvironmentId };

// The section shows its own problem row, so failures are not reported again.
const writeRelay = (input: Parameters<typeof relayAdmin.write.run>[1]) =>
  runAtomCommand(appAtomRegistry, relayAdmin.write, input, { reportFailure: false });

function useProblemMessages(): Record<SelfHostedRelayAdminProblem, string> {
  const gt = useGT();
  return {
    not_linked: gt("This environment is not linked to a relay."),
    invalid_link: gt(
      "That is not a relay pairing link. Use an https link, or an http link to this machine.",
    ),
    unreachable: gt("Could not reach the relay."),
    invalid_credential: gt("The relay no longer accepts this environment's link. Link it again."),
    access_denied: gt("The relay grant this environment holds does not allow that."),
    invalid_request: gt("The relay rejected that request."),
    unavailable: gt("The relay is unavailable right now."),
    moving: gt("The relay is moving to another installation and refuses changes."),
    conflict: gt("That conflicts with the relay's current state."),
    partial: gt(
      "Some changes were saved before the relay refused the rest. Check the list and try again.",
    ),
    storage: gt("This environment could not read or save its relay link."),
    unauthorized: gt("This connection lacks relay permission for that action."),
    offline: gt("The environment is offline."),
    failed: gt("The action failed. Try again."),
  };
}

/** Runs one relay command at a time and keeps the last problem. */
function useRelayCommand() {
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<SelfHostedRelayAdminProblem | null>(null);
  const run = async <A,>(
    key: string,
    execute: () => Promise<
      Parameters<typeof isAtomCommandInterrupted>[0] & { readonly _tag: string; readonly value?: A }
    >,
  ): Promise<A | null> => {
    if (pending !== null) return null;
    setPending(key);
    setProblem(null);
    const result = await execute();
    setPending(null);
    if (result._tag === "Success") return (result.value ?? null) as A | null;
    if (!isAtomCommandInterrupted(result)) {
      setProblem(selfHostedRelayAdminProblem(squashAtomCommandFailure(result)));
    }
    return null;
  };
  return { pending, problem, run };
}

/** One relay read, narrowed to the result its `kind` asked for. */
function useRelayRead<K extends SelfHostedRelayAdminRead["kind"]>(
  environmentId: EnvironmentId | null,
  input: Extract<SelfHostedRelayAdminRead, { readonly kind: K }>,
) {
  const query = useEnvironmentQuery(
    environmentId === null ? null : relayAdmin.read({ environmentId, input }),
  );
  return { ...query, data: relayReadResult(query.data, input.kind) };
}

/** Relay administration through an environment's stored relay link, in compact form. */
export function RelayAdministrationSection() {
  const gt = useGT();
  const problems = useProblemMessages();
  const { environments } = useEnvironments();
  const [chosen, setChosen] = useState<EnvironmentId | null>(null);
  const connected = environments.filter((entry) => entry.connection.phase === "connected");
  // A chosen environment that went offline falls back to the first connected one.
  const environmentId =
    connected.find((entry) => entry.environmentId === chosen)?.environmentId ??
    connected[0]?.environmentId ??
    null;
  const overviewRead = useRelayRead(environmentId, { kind: "overview" });
  const overview = { ...overviewRead, data: overviewRead.data?.overview ?? null };
  const link = overview.data?.link ?? null;
  return (
    <>
      <SettingsSection
        title={gt("Relay administration")}
        {...(overview.failure === null
          ? {}
          : { footer: problems[selfHostedRelayAdminProblem(overview.failure)] })}
      >
        {connected.length > 1
          ? connected.map((entry) => (
              <ListChoiceRow
                key={entry.environmentId}
                label={entry.label}
                selected={entry.environmentId === environmentId}
                onPress={() => setChosen(entry.environmentId)}
              />
            ))
          : null}
        {environmentId === null ? (
          <ListRowLayout
            icon="info.circle"
            label={gt("No environment")}
            description={gt("Connect an environment to administer its relay.")}
          />
        ) : overview.failure !== null ? null : overview.data === null ? (
          <ListRowLayout icon="server.rack" label={gt("Loading…")} />
        ) : link === null ? (
          // Keyed so an armed unlink or an issued pairing never carries to another environment.
          <LinkRelayRows key={environmentId} environmentId={environmentId} />
        ) : (
          <RelayStatusRows key={environmentId} environmentId={environmentId} link={link} />
        )}
      </SettingsSection>
      {environmentId !== null && link?.grant ? (
        <LinkedSections
          key={environmentId}
          environmentId={environmentId}
          link={link}
          grant={link.grant}
        />
      ) : null}
    </>
  );
}

/** Pairing and revoking grants also need this environment's access grant. */
const ACCESS_WRITE = { kind: "revokeGrant" } as const;
/** Linking and unlinking also need `relay:configure`. */
const LINK_WRITE = { kind: "link" } as const;

function LinkRelayRows({ environmentId }: Scoped) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canWrite = useAtomValue(relayAdmin.write.permissionAtom(environmentId, LINK_WRITE));
  const { pending, problem, run } = useRelayCommand();
  const [pairingLink, setPairingLink] = useState("");
  return (
    <>
      <View collapsable={false} className="h-13 flex-row items-center gap-3 px-4">
        <AppTextInput
          accessibilityLabel={gt("Relay pairing link")}
          placeholder={gt("Relay pairing link")}
          value={pairingLink}
          editable={canWrite && pending === null}
          onChangeText={setPairingLink}
          autoCapitalize="none"
          autoCorrect={false}
          className="min-h-0 flex-1 rounded-none border-0 bg-transparent p-0 text-base leading-[23px]"
        />
      </View>
      <ListActionRow
        icon="link"
        label={gt("Link relay")}
        {...(problem !== null
          ? { description: problems[problem] }
          : canWrite
            ? {}
            : {
                description: gt(
                  "This connection lacks permission to change which relay this environment uses.",
                ),
              })}
        loading={pending === "link"}
        disabled={!canWrite || pairingLink.trim() === ""}
        onPress={() =>
          void run("link", () =>
            writeRelay({
              environmentId,
              input: { kind: "link", pairingLink: pairingLink.trim() },
            }),
          )
        }
      />
    </>
  );
}

function RelayStatusRows({
  environmentId,
  link,
}: Scoped & { readonly link: SelfHostedRelayAdminLink }) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canWrite = useAtomValue(relayAdmin.write.permissionAtom(environmentId, LINK_WRITE));
  const { pending, problem, run } = useRelayCommand();
  const [armed, setArmed] = useState(false);
  const lifecycle = link.status?.lifecycle?.state;
  return (
    <>
      <ListRowLayout
        icon="server.rack"
        label={new URL(link.managementOrigin).host}
        description={
          link.health === "ok"
            ? gt("Relay {relayId}", { relayId: link.relayId })
            : problems[link.health]
        }
      />
      {lifecycle !== undefined ? (
        <ListRowLayout icon="info.circle" label={gt("Lifecycle")} description={lifecycle} />
      ) : null}
      {link.push !== null ? (
        <ListRowLayout
          icon="iphone"
          label={gt("Push delivery")}
          description={gt("APNs {apns} · FCM {fcm}", {
            apns: link.push.apns.configured ? gt("configured") : gt("not configured"),
            fcm: link.push.fcm.configured ? gt("configured") : gt("not configured"),
          })}
        />
      ) : null}
      {link.bootstrappedOwner ? (
        <ListRowLayout
          icon="info.circle"
          label={gt("Owner")}
          description={gt(
            "This environment holds the owner of the relay it runs. The owner stays linked while the relay runs here.",
          )}
        />
      ) : (
        <ListActionRow
          icon="slash.circle"
          tone="danger"
          label={armed ? gt("Confirm unlink") : gt("Unlink")}
          {...(problem !== null
            ? { description: problems[problem] }
            : canWrite
              ? {}
              : {
                  description: gt(
                    "This connection lacks permission to change which relay this environment uses.",
                  ),
                })}
          loading={pending === "unlink"}
          disabled={!canWrite}
          onPress={() => {
            if (!armed) return setArmed(true);
            void run("unlink", () => writeRelay({ environmentId, input: { kind: "unlink" } }));
          }}
        />
      )}
    </>
  );
}

type SectionProps = Scoped & {
  readonly grant: SelfHostedRelayAdminGrant;
  readonly canWrite: boolean;
  readonly canAccess: boolean;
  readonly environments: NonNullable<SelfHostedRelayAdminLink["status"]>["environments"];
};

function LinkedSections({
  environmentId,
  link,
  grant,
}: Scoped & {
  readonly link: SelfHostedRelayAdminLink;
  readonly grant: SelfHostedRelayAdminGrant;
}) {
  const canWrite = useAtomValue(relayAdmin.write.permissionAtom(environmentId));
  const canAccess = useAtomValue(relayAdmin.write.permissionAtom(environmentId, ACCESS_WRITE));
  const props: SectionProps = {
    environmentId,
    grant,
    canWrite,
    canAccess,
    environments: link.status?.environments ?? [],
  };
  return (
    <>
      <EnvironmentsSection {...props} />
      <AccessSection {...props} />
      <DevicesSection {...props} />
      <HistorySection {...props} />
    </>
  );
}

function EnvironmentsSection({ environmentId, grant, canWrite, environments }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const { pending, problem, run } = useRelayCommand();
  const canExpose = canWrite && relayGrantAllows(grant, "exposure.write");
  const canRevoke = canWrite && relayGrantAllows(grant, "environment.revoke");
  const [armed, setArmed] = useState<EnvironmentId | null>(null);
  return (
    <SettingsSection
      title={gt("Enrolled environments")}
      footer={
        problem === null
          ? gt("Forwarding lets paired clients reach an environment through the relay.")
          : problems[problem]
      }
    >
      {!relayGrantAllows(grant, "status.read") ? (
        <ListRowLayout
          icon="desktopcomputer"
          label={gt("Environments")}
          description={gt("This environment's relay grant cannot read enrolled environments.")}
        />
      ) : environments.length === 0 ? (
        <ListRowLayout
          icon="desktopcomputer"
          label={gt("No environments")}
          description={gt("Environments appear here once they enroll with this relay.")}
        />
      ) : (
        environments.map((enrolled) => (
          <View key={enrolled.environmentId}>
            <ListRowLayout
              icon="desktopcomputer"
              label={enrolled.name}
              description={enrolled.environmentId}
              accessory={
                <ThemedSwitch
                  accessibilityLabel={gt("Forwarding for {name}", { name: enrolled.name })}
                  value={enrolled.forwardingDisabled !== true}
                  disabled={!canExpose || pending !== null}
                  onValueChange={(enabled) =>
                    void run(`forward:${enrolled.environmentId}`, () =>
                      writeRelay({
                        environmentId,
                        input: {
                          kind: "setForwarding",
                          environmentId: enrolled.environmentId,
                          enabled,
                        },
                      }),
                    )
                  }
                />
              }
            />
            <ListRowLayout
              icon="person.2"
              label={gt("Guest access for {name}", { name: enrolled.name })}
              description={gt(
                "Allow anonymous guest links to reach this environment through the relay.",
              )}
              accessory={
                <ThemedSwitch
                  accessibilityLabel={gt("Guest access for {name}", { name: enrolled.name })}
                  value={enrolled.guestAccessEnabled === true}
                  disabled={!canExpose || pending !== null}
                  onValueChange={(enabled) =>
                    void run(`guest:${enrolled.environmentId}`, () =>
                      writeRelay({
                        environmentId,
                        input: {
                          kind: "setGuestAccess",
                          environmentId: enrolled.environmentId,
                          enabled,
                        },
                      }),
                    )
                  }
                />
              }
            />
            {canRevoke ? (
              <ListActionRow
                icon="slash.circle"
                tone="danger"
                label={
                  armed === enrolled.environmentId
                    ? gt("Confirm revoke {name}", { name: enrolled.name })
                    : gt("Revoke {name}", { name: enrolled.name })
                }
                loading={pending === `revoke:${enrolled.environmentId}`}
                disabled={pending !== null}
                onPress={() => {
                  if (armed !== enrolled.environmentId) return setArmed(enrolled.environmentId);
                  void run(`revoke:${enrolled.environmentId}`, () =>
                    writeRelay({
                      environmentId,
                      input: { kind: "revokeEnvironment", environmentId: enrolled.environmentId },
                    }),
                  );
                }}
              />
            ) : null}
          </View>
        ))
      )}
    </SettingsSection>
  );
}

function AccessSection({ environmentId, grant, canAccess }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canList =
    relayGrantAllows(grant, "access.manage") || relayGrantAllows(grant, "access.delegate");
  const canIssue = canAccess && relayGrantAllows(grant, "access.manage");
  const grants = useRelayRead(canList ? environmentId : null, { kind: "grants" });
  const { pending, problem, run } = useRelayCommand();
  const [kind, setKind] = useState<RelayPairingKind>("device");
  const [issued, setIssued] = useState<SelfHostedRelayAdminIssuedPairing | null>(null);
  const [copied, setCopied] = useState(false);
  const kindLabels: Record<RelayPairingKind, string> = {
    device: gt("Device (phone or browser)"),
    client: gt("Client"),
    administrator: gt("Administrator"),
    reader: gt("Read-only administrator"),
    environment: gt("Environment"),
  };
  const all: SelfHostedRelayEnvironmentScope = { kind: "all" };
  const issue = async () => {
    const result = await run("issue", () =>
      writeRelay({
        environmentId,
        input: {
          kind: "issuePairing",
          subject: relayPairingSubject(kind, { deviceId: uuidv4(), environmentId }),
          permissions: RELAY_PAIRING_PERMISSIONS[kind].filter((permission) =>
            relayGrantAllows(grant, permission),
          ),
          environments: relayPairingEnvironments(kind, environmentId, all),
          expiresInMinutes: 60,
        },
      }),
    );
    if (result?.kind === "pairing") {
      setIssued(result.pairing);
      setCopied(false);
    }
  };
  const shared = issued?.link ?? issued?.credential;
  return (
    <SettingsSection
      title={gt("Relay access")}
      footer={
        problem !== null
          ? problems[problem]
          : grants.failure !== null
            ? problems[selfHostedRelayAdminProblem(grants.failure)]
            : gt("A new pairing is shown once and expires in an hour.")
      }
    >
      {canIssue ? (
        <>
          {(Object.keys(kindLabels) as RelayPairingKind[]).map((option) => (
            <ListChoiceRow
              key={option}
              label={kindLabels[option]}
              selected={kind === option}
              onPress={() => setKind(option)}
            />
          ))}
          <ListActionRow
            icon="person.badge.plus"
            label={gt("Issue pairing")}
            loading={pending === "issue"}
            disabled={pending !== null}
            onPress={() => void issue()}
          />
        </>
      ) : null}
      {shared !== undefined ? (
        <ListActionRow
          icon="doc.on.doc"
          label={copied ? gt("Copied") : gt("Copy pairing link")}
          description={shared}
          onPress={() =>
            void Clipboard.setStringAsync(shared).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        />
      ) : null}
      {(grants.data?.grants ?? [])
        .filter((entry) => !entry.self && (entry.state === "active" || entry.state === "pending"))
        .map((entry) => (
          <ListActionRow
            key={entry.grantId}
            icon="person.2"
            tone="danger"
            label={gt("Revoke {name}", {
              name: entry.label ?? `${entry.subject.kind} ${entry.grantId.slice(0, 8)}`,
            })}
            description={entry.state === "pending" ? gt("Waiting to be redeemed") : gt("Active")}
            loading={pending === entry.grantId}
            disabled={!canAccess || pending !== null}
            onPress={() =>
              void run(entry.grantId, () =>
                writeRelay({
                  environmentId,
                  input: {
                    kind: "revokeGrant",
                    grantId: entry.grantId,
                    grant: entry.state === "pending" ? "pairing" : "session",
                  },
                }),
              )
            }
          />
        ))}
    </SettingsSection>
  );
}

function DevicesSection({ environmentId, grant, canWrite }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canRead =
    relayGrantAllows(grant, "device.manageEntitlement") || relayGrantAllows(grant, "status.read");
  const canManage = canWrite && relayGrantAllows(grant, "device.manageEntitlement");
  const devices = useRelayRead(canRead ? environmentId : null, { kind: "devices" });
  const { pending, problem, run } = useRelayCommand();
  if (!canRead) return null;
  const list = devices.data?.devices ?? [];
  return (
    <SettingsSection
      title={gt("Relay devices")}
      {...(problem !== null
        ? { footer: problems[problem] }
        : devices.failure !== null
          ? { footer: problems[selfHostedRelayAdminProblem(devices.failure)] }
          : {})}
    >
      {list.length === 0 ? (
        <ListRowLayout
          icon="iphone"
          label={gt("No devices")}
          description={gt("Devices appear here after they pair and register.")}
        />
      ) : (
        list.map((device) => {
          const label = device.registration?.label ?? device.deviceId;
          const description = device.registration?.pushDeliverable
            ? gt("Push ready")
            : gt("No push");
          return canManage ? (
            <ListActionRow
              key={device.deviceId}
              icon="iphone"
              tone="danger"
              label={gt("Revoke {name}", { name: label })}
              description={description}
              loading={pending === device.deviceId}
              disabled={pending !== null}
              onPress={() =>
                void run(device.deviceId, () =>
                  writeRelay({
                    environmentId,
                    input: { kind: "revokeDevice", deviceId: device.deviceId },
                  }),
                )
              }
            />
          ) : (
            <ListRowLayout
              key={device.deviceId}
              icon="iphone"
              label={label}
              description={description}
            />
          );
        })
      )}
    </SettingsSection>
  );
}

function HistorySection({ environmentId, grant }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canRead = relayGrantAllows(grant, "status.read");
  const history = useRelayRead(canRead ? environmentId : null, { kind: "diagnostics", limit: 30 });
  if (!canRead) return null;
  const entries = history.data?.entries ?? [];
  return (
    <SettingsSection
      title={gt("Relay history")}
      footer={
        history.failure !== null
          ? problems[selfHostedRelayAdminProblem(history.failure)]
          : gt("Identifiers and reason codes only, kept for seven days.")
      }
    >
      {entries.length === 0 ? (
        <ListRowLayout icon="list.number" label={gt("No history")} />
      ) : (
        entries.map((entry) => (
          <ListRowLayout
            key={entry.id}
            icon="list.number"
            label={entry.kind}
            description={[
              new Date(entry.at).toLocaleString(),
              entry.environmentId,
              entry.destinationId,
              entry.reason,
            ]
              .filter((part) => part !== undefined)
              .join(" · ")}
          />
        ))
      )}
    </SettingsSection>
  );
}
