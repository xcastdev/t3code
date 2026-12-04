import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  destinationsPatch,
  type DestinationDraft,
} from "@t3tools/client-runtime/external-notification-presentation";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  RELAY_PAIRING_PERMISSIONS,
  type RelayPairingKind,
  relayGrantAllows,
  relayReadResult,
  relayPairingEnvironments,
  relayPairingSubject,
  type SelfHostedRelayAdminProblem,
  selfHostedRelayAdminProblem,
} from "@t3tools/client-runtime/state/self-hosted-relay-admin";
import {
  type EnvironmentId,
  type ExternalNotificationSettings,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import {
  type SelfHostedRelayEnvironmentScope,
  SelfHostedRelayPermission,
} from "@t3tools/contracts/selfHostedRelay";
import type {
  SelfHostedRelayAdminGrant,
  SelfHostedRelayAdminIssuedPairing,
  SelfHostedRelayAdminLink,
  SelfHostedRelayAdminRead,
} from "@t3tools/contracts/selfHostedRelayAdmin";
import type { SelfHostedRelayExternalDestination } from "@t3tools/contracts/selfHostedRelayNotifications";
import { useGT } from "gt-react";
import { ChevronDownIcon, CopyIcon } from "lucide-react";
import { useContext, useState, type FormEvent, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { randomUUID } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { relayAdmin } from "../../state/selfHostedRelayAdmin";
import { serverEnvironment } from "../../state/server";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { DestinationListEditor } from "./ExternalNotificationsSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useAccessEnvironment } from "./useAccessEnvironment";

type Scoped = { readonly environmentId: EnvironmentId };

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

function Problem({ children }: { readonly children: ReactNode }) {
  return (
    <span role="alert" className="text-destructive-foreground">
      {children}
    </span>
  );
}

/** Runs one relay command at a time and remembers the last problem by key. */
function useRelayCommand() {
  const registry = useContext(RegistryContext);
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<{
    readonly key: string;
    readonly problem: SelfHostedRelayAdminProblem;
  } | null>(null);
  const run = async <A,>(
    key: string,
    execute: (
      registry: React.ContextType<typeof RegistryContext>,
    ) => Promise<AtomCommandResult<A, unknown>>,
  ): Promise<A | null> => {
    if (pending !== null) return null;
    setPending(key);
    setProblem(null);
    const result = await execute(registry);
    setPending(null);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      setProblem({ key, problem: selfHostedRelayAdminProblem(squashAtomCommandFailure(result)) });
    }
    return null;
  };
  return { pending, problem, run, registry };
}

/** Pairing, revoking grants and exporting also need this environment's access grant. */
const ACCESS_WRITE = { kind: "revokeGrant" } as const;
/** Linking and unlinking also need `relay:configure`. */
const LINK_WRITE = { kind: "link" } as const;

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

/** Relay administration through one environment's stored relay link. */
export function RelayAdministration() {
  const gt = useGT();
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const { candidates, environment } = useAccessEnvironment(selected);
  const environmentId = environment?.environmentId ?? null;
  const connected = environment?.connection.phase === "connected";
  const overviewRead = useRelayRead(connected ? environmentId : null, { kind: "overview" });
  const overview = { ...overviewRead, data: overviewRead.data?.overview ?? null };
  const problems = useProblemMessages();
  const picker =
    candidates.length > 1 && environmentId !== null ? (
      <Select
        value={environmentId}
        onValueChange={(next) => {
          if (next !== null) setSelected(next);
        }}
      >
        <SelectTrigger size="sm" aria-label={gt("Environment")}>
          <SelectValue>
            {(value: EnvironmentId) => {
              const match = candidates.find((candidate) => candidate.environmentId === value);
              return match ? settingsScopeEnvironmentLabel(match, candidates) : null;
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {candidates.map((candidate) => (
            <SelectItem hideIndicator key={candidate.environmentId} value={candidate.environmentId}>
              <span className="flex min-w-0 items-center gap-2">
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={resolveEnvironmentMachineKind(candidate.serverConfig)}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 truncate">
                  {settingsScopeEnvironmentLabel(candidate, candidates)}
                </span>
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : null;

  const link = overview.data?.link ?? null;
  return (
    // Keyed so issued credentials and drafts never carry over to another environment.
    <div key={environmentId ?? "none"} className="contents">
      <SettingsSection id="relay-status" title={gt("Relay administration")} headerAction={picker}>
        {environmentId === null || !connected ? (
          <SettingsRow
            title={gt("Relay link")}
            description={gt("Connect an environment to administer its relay.")}
          />
        ) : overview.failure !== null ? (
          <SettingsRow
            title={gt("Relay link")}
            description={
              <Problem>{problems[selfHostedRelayAdminProblem(overview.failure)]}</Problem>
            }
          />
        ) : overview.data === null ? (
          <SettingsRow title={gt("Relay link")} description={gt("Loading…")} />
        ) : link === null ? (
          <LinkRelayForm environmentId={environmentId} embedded={overview.data.embeddedRelay} />
        ) : (
          <RelayStatus environmentId={environmentId} link={link} />
        )}
      </SettingsSection>
      {environmentId !== null && link !== null && link.grant !== null ? (
        <LinkedRelaySections environmentId={environmentId} link={link} grant={link.grant} />
      ) : null}
    </div>
  );
}

function LinkRelayForm({ environmentId, embedded }: Scoped & { readonly embedded: boolean }) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canWrite = useAtomValue(relayAdmin.write.permissionAtom(environmentId, LINK_WRITE));
  const { pending, problem, run } = useRelayCommand();
  const [pairingLink, setPairingLink] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    await run("link", (registry) =>
      runAtomCommand(
        registry,
        relayAdmin.write,
        {
          environmentId,
          input: { kind: "link", pairingLink: pairingLink.trim() },
        },
        { reportFailure: false },
      ),
    );
  };
  return (
    <SettingsRow
      title={gt("Link a relay")}
      description={
        problem !== null ? (
          <Problem>{problems[problem.problem]}</Problem>
        ) : !canWrite ? (
          gt("This connection lacks permission to change which relay this environment uses.")
        ) : embedded ? (
          gt(
            "This environment runs a relay but holds no link to it. Paste a pairing link from `xcode-cli relay` to administer it here.",
          )
        ) : (
          gt(
            "Paste an administrator pairing link from your relay so this environment can manage it.",
          )
        )
      }
    >
      <form className="flex gap-2 pb-3" onSubmit={submit}>
        <Input
          size="sm"
          aria-label={gt("Relay pairing link")}
          placeholder={gt("Relay pairing link")}
          autoComplete="off"
          spellCheck={false}
          value={pairingLink}
          disabled={!canWrite || pending !== null}
          onChange={(event) => setPairingLink(event.target.value)}
        />
        <Button
          type="submit"
          size="xs"
          disabled={!canWrite || pending !== null || pairingLink.trim() === ""}
        >
          {pending === "link" ? gt("Linking…") : gt("Link")}
        </Button>
      </form>
    </SettingsRow>
  );
}

function RelayStatus({
  environmentId,
  link,
}: Scoped & { readonly link: SelfHostedRelayAdminLink }) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canWrite = useAtomValue(relayAdmin.write.permissionAtom(environmentId, LINK_WRITE));
  const { pending, problem, run } = useRelayCommand();
  const [armed, setArmed] = useState(false);
  const health = {
    ok: gt("Connected"),
    unreachable: problems.unreachable,
    invalid_credential: problems.invalid_credential,
    unavailable: problems.unavailable,
  }[link.health];
  const lifecycle = link.status?.lifecycle?.state;
  const lifecycleLabels = useLifecycleLabels();
  const push = link.push;
  return (
    <>
      <SettingsRow
        title={new URL(link.managementOrigin).host}
        description={
          problem !== null ? (
            <Problem>{problems[problem.problem]}</Problem>
          ) : canWrite || link.bootstrappedOwner ? (
            gt("Relay {relayId} · {health}", { relayId: link.relayId, health })
          ) : (
            <>
              {gt("Relay {relayId} · {health}", { relayId: link.relayId, health })}
              <span className="block">
                {gt(
                  "This connection lacks permission to change which relay this environment uses.",
                )}
              </span>
            </>
          )
        }
        control={
          link.bootstrappedOwner ? null : (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canWrite || pending !== null}
              onClick={() => {
                if (!armed) return setArmed(true);
                void run("unlink", (registry) =>
                  runAtomCommand(
                    registry,
                    relayAdmin.write,
                    { environmentId, input: { kind: "unlink" } },
                    { reportFailure: false },
                  ),
                );
              }}
            >
              {pending === "unlink"
                ? gt("Unlinking…")
                : armed
                  ? gt("Confirm unlink")
                  : gt("Unlink")}
            </Button>
          )
        }
      />
      <SettingsRow
        title={gt("Where it runs")}
        description={
          link.bootstrappedOwner
            ? gt(
                "Inside this environment's server, which holds its owner. The owner stays linked while the relay runs here.",
              )
            : link.embedded
              ? gt("Inside this environment's server.")
              : gt("A separate relay at {origin}.", { origin: link.managementOrigin })
        }
      />
      {link.grant !== null ? (
        <SettingsRow
          title={gt("This environment's relay grant")}
          description={grantDescription(gt, link.grant)}
        />
      ) : null}
      {lifecycle !== undefined ? (
        <SettingsRow title={gt("Lifecycle")} description={lifecycleLabels[lifecycle]} />
      ) : null}
      <SettingsRow
        title={gt("Push delivery")}
        description={
          push === null
            ? gt("Not visible to this relay grant.")
            : gt("APNs {apns} · FCM {fcm} · {count} live activities", {
                apns: push.apns.configured ? gt("configured") : gt("not configured"),
                fcm: push.fcm.configured ? gt("configured") : gt("not configured"),
                count: push.activeGenerations,
              })
        }
      />
    </>
  );
}

type Translate = ReturnType<typeof useGT>;

function useLifecycleLabels() {
  const gt = useGT();
  return {
    frozen: gt("Moving: the relay refuses changes until the move finishes or is aborted."),
    finalized: gt("Moved to another installation."),
    aborted: gt("A move was aborted; the relay accepts changes again."),
    arrived: gt("Activated here by a move."),
    inactive: gt("Restored from a backup and waiting for `xcode-cli relay recovery activate`."),
  };
}

function grantDescription(gt: Translate, grant: SelfHostedRelayAdminGrant) {
  return gt("{subject} · {count} permissions · {scope}", {
    subject: grant.subject.kind,
    count: grant.scope.permissions.length,
    scope: scopeLabel(gt, grant.scope.environments),
  });
}

function scopeLabel(gt: Translate, scope: SelfHostedRelayEnvironmentScope) {
  return scope.kind === "all"
    ? gt("all environments")
    : scope.environmentIds.length === 0
      ? gt("no environments")
      : scope.environmentIds.join(", ");
}

function LinkedRelaySections({
  environmentId,
  link,
  grant,
}: Scoped & {
  readonly link: SelfHostedRelayAdminLink;
  readonly grant: SelfHostedRelayAdminGrant;
}) {
  const canWrite = useAtomValue(relayAdmin.write.permissionAtom(environmentId));
  const canAccess = useAtomValue(relayAdmin.write.permissionAtom(environmentId, ACCESS_WRITE));
  const environments = link.status?.environments ?? [];
  const props = { environmentId, grant, canWrite, canAccess, environments };
  return (
    <>
      <RelayEnvironmentsSection {...props} />
      <RelayAccessSection {...props} />
      <RelayDevicesSection {...props} />
      <RelayDestinationsSection {...props} />
      <RelayIngressSection {...props} />
      <RelayHistorySection {...props} />
      <RelayBackupSection {...props} link={link} />
    </>
  );
}

type SectionProps = Scoped & {
  readonly grant: SelfHostedRelayAdminGrant;
  readonly canWrite: boolean;
  /** Also holds this environment's `access:write`, for writes that move relay authority. */
  readonly canAccess: boolean;
  readonly environments: NonNullable<SelfHostedRelayAdminLink["status"]>["environments"];
};

function RelayEnvironmentsSection({ environmentId, grant, canWrite, environments }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const { pending, problem, run } = useRelayCommand();
  const [armed, setArmed] = useState<EnvironmentId | null>(null);
  const canExpose = canWrite && relayGrantAllows(grant, "exposure.write");
  const canRevoke = canWrite && relayGrantAllows(grant, "environment.revoke");
  return (
    <SettingsSection id="relay-environments" title={gt("Enrolled environments")}>
      {!relayGrantAllows(grant, "status.read") ? (
        <SettingsRow
          title={gt("Environments")}
          description={gt("This environment's relay grant cannot read enrolled environments.")}
        />
      ) : environments.length === 0 ? (
        <SettingsRow
          title={gt("No environments")}
          description={gt("Environments appear here once they enroll with this relay.")}
        />
      ) : (
        environments.map((enrolled) => {
          const key = enrolled.environmentId;
          return (
            <SettingsRow
              key={key}
              title={enrolled.name}
              description={
                problem?.key.endsWith(key) ? (
                  <Problem>{problems[problem.problem]}</Problem>
                ) : enrolled.forwardingDisabled ? (
                  gt("{id} · Forwarding off: clients cannot reach it through the relay.", {
                    id: key,
                  })
                ) : (
                  key
                )
              }
              control={
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={enrolled.forwardingDisabled !== true}
                      disabled={!canExpose || pending !== null}
                      onCheckedChange={(enabled) =>
                        void run(`forward:${key}`, (registry) =>
                          runAtomCommand(
                            registry,
                            relayAdmin.write,
                            {
                              environmentId,
                              input: { kind: "setForwarding", environmentId: key, enabled },
                            },
                            { reportFailure: false },
                          ),
                        )
                      }
                    />
                    {gt("Forwarding")}
                  </label>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={enrolled.guestAccessEnabled === true}
                      disabled={!canExpose || pending !== null}
                      onCheckedChange={(enabled) =>
                        void run(`guest:${key}`, (registry) =>
                          runAtomCommand(
                            registry,
                            relayAdmin.write,
                            {
                              environmentId,
                              input: { kind: "setGuestAccess", environmentId: key, enabled },
                            },
                            { reportFailure: false },
                          ),
                        )
                      }
                    />
                    {gt("Guest access")}
                  </label>
                  {canRevoke ? (
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={pending !== null}
                      onClick={() => {
                        if (armed !== key) return setArmed(key);
                        void run(`revoke:${key}`, (registry) =>
                          runAtomCommand(
                            registry,
                            relayAdmin.write,
                            {
                              environmentId,
                              input: { kind: "revokeEnvironment", environmentId: key },
                            },
                            { reportFailure: false },
                          ),
                        );
                      }}
                    >
                      {armed === key ? gt("Confirm revoke") : gt("Revoke")}
                    </Button>
                  ) : null}
                </div>
              }
            />
          );
        })
      )}
    </SettingsSection>
  );
}

const EXPIRY_MINUTES = [15, 60, 24 * 60, 7 * 24 * 60] as const;

function RelayAccessSection({ environmentId, grant, canAccess, environments }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canList =
    relayGrantAllows(grant, "access.manage") || relayGrantAllows(grant, "access.delegate");
  const canIssue = canAccess && relayGrantAllows(grant, "access.manage");
  const grants = useRelayRead(canList ? environmentId : null, { kind: "grants" });
  const { pending, problem, run } = useRelayCommand();
  const kindLabels: Record<RelayPairingKind, string> = {
    device: gt("Device (phone or browser)"),
    client: gt("Client"),
    administrator: gt("Administrator"),
    reader: gt("Read-only administrator"),
    environment: gt("Environment"),
  };
  const [kind, setKind] = useState<RelayPairingKind>("device");
  const [permissions, setPermissions] = useState<ReadonlyArray<SelfHostedRelayPermission>>(
    RELAY_PAIRING_PERMISSIONS.device,
  );
  const [label, setLabel] = useState("");
  // "all" or an enrolled environment's id.
  const [scope, setScope] = useState<string>("all");
  const [expires, setExpires] = useState<number>(60);
  const [issued, setIssued] = useState<SelfHostedRelayAdminIssuedPairing | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const expiryLabels: Record<number, string> = {
    15: gt("15 minutes"),
    60: gt("1 hour"),
    1440: gt("1 day"),
    10080: gt("7 days"),
  };
  const scopedEnvironment = environments.find((entry) => entry.environmentId === scope);
  const publisherEnvironment = scopedEnvironment?.environmentId ?? environmentId;

  const issue = async (event: FormEvent) => {
    event.preventDefault();
    const chosen: SelfHostedRelayEnvironmentScope =
      scopedEnvironment === undefined
        ? { kind: "all" }
        : { kind: "selected", environmentIds: [scopedEnvironment.environmentId] };
    const result = await run("issue", (registry) =>
      runAtomCommand(
        registry,
        relayAdmin.write,
        {
          environmentId,
          input: {
            kind: "issuePairing",
            subject: relayPairingSubject(kind, {
              deviceId: randomUUID(),
              environmentId: publisherEnvironment,
            }),
            permissions,
            environments: relayPairingEnvironments(kind, publisherEnvironment, chosen),
            ...(label.trim() === "" ? {} : { label: label.trim() }),
            expiresInMinutes: expires,
          },
        },
        { reportFailure: false },
      ),
    );
    if (result?.kind === "pairing") {
      setIssued(result.pairing);
      setLabel("");
    }
  };

  return (
    <SettingsSection id="relay-access" title={gt("Relay access")}>
      {canIssue ? (
        <SettingsRow
          title={gt("Issue a pairing")}
          description={
            problem?.key === "issue" ? (
              <Problem>{problems[problem.problem]}</Problem>
            ) : (
              gt("Pair a device, client, administrator or environment with this relay.")
            )
          }
        >
          <form className="grid gap-2 pb-3 @min-[32rem]/settings-row:grid-cols-2" onSubmit={issue}>
            <Select
              value={kind}
              onValueChange={(next) => {
                if (next === null) return;
                setKind(next);
                setPermissions(RELAY_PAIRING_PERMISSIONS[next]);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Pairing for")}>
                <SelectValue>{kindLabels[kind]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {(Object.keys(kindLabels) as RelayPairingKind[]).map((option) => (
                  <SelectItem key={option} value={option}>
                    {kindLabels[option]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Input
              size="sm"
              aria-label={gt("Label")}
              placeholder={gt("Label (optional)")}
              maxLength={120}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
            <Select
              value={scope}
              onValueChange={(next) => {
                if (next !== null) setScope(next);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Environments")}>
                <SelectValue>{scopedEnvironment?.name ?? gt("All environments")}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">{gt("All environments")}</SelectItem>
                {environments.map((entry) => (
                  <SelectItem key={entry.environmentId} value={entry.environmentId}>
                    {entry.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Select
              value={expires}
              onValueChange={(next) => {
                if (next !== null) setExpires(next);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Expires after")}>
                <SelectValue>{expiryLabels[expires]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {EXPIRY_MINUTES.map((minutes) => (
                  <SelectItem key={minutes} value={minutes}>
                    {expiryLabels[minutes]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Popover>
              <PopoverTrigger render={<Button size="sm" variant="outline" />}>
                {gt("Permissions ({count})", { count: permissions.length })}
                <ChevronDownIcon />
              </PopoverTrigger>
              <PopoverPopup width="sm" align="start" padding="compact">
                <PopoverTitle className="mb-1">{gt("Relay permissions")}</PopoverTitle>
                {SelfHostedRelayPermission.literals
                  .filter((permission) => relayGrantAllows(grant, permission))
                  .map((permission) => (
                    <label key={permission} className="flex min-h-8 items-center gap-2 text-sm">
                      <Checkbox
                        checked={permissions.includes(permission)}
                        onCheckedChange={(checked) =>
                          setPermissions(
                            checked
                              ? [...permissions, permission]
                              : permissions.filter((entry) => entry !== permission),
                          )
                        }
                      />
                      <code>{permission}</code>
                    </label>
                  ))}
              </PopoverPopup>
            </Popover>
            <Button type="submit" size="xs" disabled={pending !== null || permissions.length === 0}>
              {pending === "issue" ? gt("Issuing…") : gt("Issue pairing")}
            </Button>
          </form>
        </SettingsRow>
      ) : null}
      {issued !== null ? (
        <SettingsRow
          title={gt("New pairing")}
          description={
            issued.link === undefined
              ? gt(
                  "This relay has no https management address, so devices cannot use a pairing link yet. Add one to the relay's forwarding manifest. Shown once.",
                )
              : gt("Open or paste this link on the device before {time}. Shown once.", {
                  time: formatDayAwareTimestamp(issued.expiresAt, "locale"),
                })
          }
          control={
            <Button size="xs" variant="ghost" onClick={() => setIssued(null)}>
              {gt("Done")}
            </Button>
          }
        >
          <div className="flex gap-2 pb-3">
            <Input
              size="sm"
              readOnly
              aria-label={gt("Pairing link")}
              value={issued.link ?? issued.credential}
            />
            <Button
              size="xs"
              variant="outline"
              onClick={() => copyToClipboard(issued.link ?? issued.credential, undefined)}
            >
              <CopyIcon />
              {isCopied ? gt("Copied") : gt("Copy")}
            </Button>
          </div>
        </SettingsRow>
      ) : null}
      {!canList ? (
        <SettingsRow
          title={gt("Grants")}
          description={gt("This environment's relay grant cannot list access.")}
        />
      ) : grants.failure !== null ? (
        <SettingsRow
          title={gt("Grants")}
          description={<Problem>{problems[selfHostedRelayAdminProblem(grants.failure)]}</Problem>}
        />
      ) : (
        (grants.data?.grants ?? [])
          .filter((entry) => entry.state === "active" || entry.state === "pending")
          .map((entry) => (
            <SettingsRow
              key={entry.grantId}
              title={entry.label ?? `${entry.subject.kind} · ${entry.grantId.slice(0, 8)}`}
              description={
                problem?.key === entry.grantId ? (
                  <Problem>{problems[problem.problem]}</Problem>
                ) : (
                  gt("{state} · {subject} · {count} permissions · {scope}", {
                    state: entry.state === "pending" ? gt("Waiting to be redeemed") : gt("Active"),
                    subject: entry.subject.kind,
                    count: entry.scope.permissions.length,
                    scope: scopeLabel(gt, entry.scope.environments),
                  })
                )
              }
              control={
                entry.self ? (
                  <span className="text-xs text-muted-foreground">{gt("This environment")}</span>
                ) : canAccess ? (
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={pending !== null}
                    onClick={() =>
                      void run(entry.grantId, (registry) =>
                        runAtomCommand(
                          registry,
                          relayAdmin.write,
                          {
                            environmentId,
                            input: {
                              kind: "revokeGrant",
                              grantId: entry.grantId,
                              grant: entry.state === "pending" ? "pairing" : "session",
                            },
                          },
                          { reportFailure: false },
                        ),
                      )
                    }
                  >
                    {gt("Revoke")}
                  </Button>
                ) : null
              }
            />
          ))
      )}
    </SettingsSection>
  );
}

function RelayDevicesSection({ environmentId, grant, canWrite, environments }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canRead =
    relayGrantAllows(grant, "device.manageEntitlement") || relayGrantAllows(grant, "status.read");
  const canManage = canWrite && relayGrantAllows(grant, "device.manageEntitlement");
  const devices = useRelayRead(canRead ? environmentId : null, { kind: "devices" });
  const { pending, problem, run } = useRelayCommand();
  const entitlementValue = (scope: SelfHostedRelayEnvironmentScope | undefined) =>
    scope === undefined
      ? "none"
      : scope.kind === "all"
        ? "all"
        : (scope.environmentIds[0] ?? "none");
  return (
    <SettingsSection id="relay-devices" title={gt("Relay devices")}>
      {!canRead ? (
        <SettingsRow
          title={gt("Devices")}
          description={gt("This environment's relay grant cannot list devices.")}
        />
      ) : devices.failure !== null ? (
        <SettingsRow
          title={gt("Devices")}
          description={<Problem>{problems[selfHostedRelayAdminProblem(devices.failure)]}</Problem>}
        />
      ) : (devices.data?.devices ?? []).length === 0 ? (
        <SettingsRow
          title={gt("No devices")}
          description={gt("Devices appear here after they pair and register.")}
        />
      ) : (
        (devices.data?.devices ?? []).map((device) => {
          const registration = device.registration;
          const value = entitlementValue(device.entitlement);
          return (
            <SettingsRow
              key={device.deviceId}
              title={registration?.label ?? device.deviceId}
              description={
                problem?.key === device.deviceId ? (
                  <Problem>{problems[problem.problem]}</Problem>
                ) : (
                  gt("{platform} · {push} · Activity: {scope}", {
                    platform: registration?.push?.platform ?? gt("not registered"),
                    push: registration?.pushDeliverable ? gt("push ready") : gt("no push"),
                    scope:
                      device.entitlement === undefined
                        ? gt("no environments")
                        : scopeLabel(gt, device.entitlement),
                  })
                )
              }
              control={
                canManage ? (
                  <div className="flex items-center gap-2">
                    <Select
                      value={value}
                      onValueChange={(next) => {
                        if (next === null) return;
                        const chosen = environments.find((entry) => entry.environmentId === next);
                        const entitlement: SelfHostedRelayEnvironmentScope =
                          next === "all"
                            ? { kind: "all" }
                            : {
                                kind: "selected",
                                environmentIds: chosen === undefined ? [] : [chosen.environmentId],
                              };
                        void run(device.deviceId, (registry) =>
                          runAtomCommand(
                            registry,
                            relayAdmin.write,
                            {
                              environmentId,
                              input: {
                                kind: "setDeviceEntitlement",
                                deviceId: device.deviceId,
                                environments: entitlement,
                              },
                            },
                            { reportFailure: false },
                          ),
                        );
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt("Activity from")}>
                        <SelectValue>
                          {value === "all"
                            ? gt("All environments")
                            : value === "none"
                              ? gt("No environments")
                              : (environments.find((entry) => entry.environmentId === value)
                                  ?.name ?? value)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="all">{gt("All environments")}</SelectItem>
                        <SelectItem value="none">{gt("No environments")}</SelectItem>
                        {environments.map((entry) => (
                          <SelectItem key={entry.environmentId} value={entry.environmentId}>
                            {entry.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={pending !== null}
                      onClick={() =>
                        void run(device.deviceId, (registry) =>
                          runAtomCommand(
                            registry,
                            relayAdmin.write,
                            {
                              environmentId,
                              input: { kind: "revokeDevice", deviceId: device.deviceId },
                            },
                            { reportFailure: false },
                          ),
                        )
                      }
                    >
                      {gt("Revoke")}
                    </Button>
                  </div>
                ) : null
              }
            />
          );
        })
      )}
    </SettingsSection>
  );
}

function RelayDestinationsSection({ environmentId, grant, canWrite, environments }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canRead = relayGrantAllows(grant, "status.read");
  const canSave = canWrite && relayGrantAllows(grant, "settings.write");
  const destinations = useRelayRead(canRead ? environmentId : null, { kind: "destinations" });
  const registry = useContext(RegistryContext);
  const [saveProblem, setSaveProblem] = useState<SelfHostedRelayAdminProblem | null>(null);
  const stored = destinations.data?.destinations;
  const notifications: ExternalNotificationSettings | null =
    stored === undefined ? null : { destinations: stored };
  const sampleEnvironment =
    environments.find((entry) => entry.environmentId === environmentId)?.environmentId ??
    environments[0]?.environmentId;

  const save = async (current: ReadonlyArray<DestinationDraft>) => {
    const saved = stored ?? [];
    const patch = destinationsPatch(current, saved, true).map(
      (destination): SelfHostedRelayExternalDestination => ({
        ...destination,
        environments: saved.find((entry) => entry.id === destination.id)?.environments ?? {
          kind: "all",
        },
      }),
    );
    const result = await runAtomCommand(
      registry,
      relayAdmin.write,
      {
        environmentId,
        input: {
          kind: "saveDestinations",
          destinations: patch,
          // Only what this editor removed, so another administrator's additions stay.
          deleted: saved
            .filter((entry) => !current.some((draft) => draft.id === entry.id))
            .map((entry) => entry.id),
        },
      },
      { reportFailure: false },
    );
    setSaveProblem(null);
    if (result._tag === "Success") return "saved" as const;
    if (isAtomCommandInterrupted(result)) return null;
    setSaveProblem(selfHostedRelayAdminProblem(squashAtomCommandFailure(result)));
    return "command-failed" as const;
  };

  return (
    <SettingsSection id="relay-destinations" title={gt("Relay destinations")}>
      {!canRead ? (
        <SettingsRow
          title={gt("Destinations")}
          description={gt("This environment's relay grant cannot read destinations.")}
        />
      ) : destinations.failure !== null ? (
        <SettingsRow
          title={gt("Destinations")}
          description={
            <Problem>{problems[selfHostedRelayAdminProblem(destinations.failure)]}</Problem>
          }
        />
      ) : (
        <>
          {saveProblem !== null ? (
            <SettingsRow
              title={gt("Destinations")}
              description={<Problem>{problems[saveProblem]}</Problem>}
            />
          ) : null}
          <DestinationListEditor
            notifications={notifications}
            supportsWebhookOptions
            canSave={canSave}
            canTest={canSave && sampleEnvironment !== undefined}
            title={gt("Relay notifications")}
            description={gt(
              "Where the relay sends notifications from every enrolled environment while their clients are away.",
            )}
            onSave={save}
            onTest={async (destinationId) => {
              if (sampleEnvironment === undefined) return null;
              const result = await runAtomCommand(
                registry,
                relayAdmin.write,
                {
                  environmentId,
                  input: {
                    kind: "testDestination",
                    destinationId,
                    environmentId: sampleEnvironment,
                  },
                },
                { reportFailure: false },
              );
              if (result._tag === "Success") {
                const outcome = result.value.kind === "test" ? result.value.result : null;
                return outcome?.status === "delivered"
                  ? { text: "delivered", ok: true }
                  : { text: outcome?.reason ?? "failed", ok: false };
              }
              return isAtomCommandInterrupted(result)
                ? null
                : { text: "command-failed", ok: false };
            }}
          />
        </>
      )}
    </SettingsSection>
  );
}

function RelayIngressSection({ environmentId, grant, canWrite, environments }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const enrolled = environments.some((entry) => entry.environmentId === environmentId);
  const canRead =
    relayGrantAllows(grant, "status.read") || relayGrantAllows(grant, "exposure.write");
  const canExpose = canWrite && relayGrantAllows(grant, "exposure.write");
  // The task list needs this environment's own read grant, which also guards its webhook URLs.
  const tasks = useEnvironmentQuery(
    enrolled ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  const policies = useRelayRead(enrolled && canRead ? environmentId : null, {
    kind: "hookPolicies",
    environmentId,
  });
  const { pending, problem, run } = useRelayCommand();
  const relayTasks = (tasks.data?.tasks ?? []).filter(
    (task) => task.schedule.type === "webhook" && task.schedule.relayEnabled === true,
  );
  return (
    <SettingsSection id="relay-hooks" title={gt("Scheduled task public ingress")}>
      {!enrolled ? (
        <SettingsRow
          title={gt("Not enrolled")}
          description={gt("This environment is not enrolled with the relay.")}
        />
      ) : policies.failure !== null ? (
        <SettingsRow
          title={gt("Webhooks")}
          description={<Problem>{problems[selfHostedRelayAdminProblem(policies.failure)]}</Problem>}
        />
      ) : relayTasks.length === 0 ? (
        <SettingsRow
          title={gt("No relay webhooks")}
          description={gt("Webhook tasks with relay delivery turned on appear here.")}
        />
      ) : (
        relayTasks.map((task) => {
          const policy = policies.data?.policies.find((entry) => entry.hookId === task.id);
          const enabled = policy?.enabled === true;
          const holdEnabled = policy?.holdEnabled === true;
          const set = (next: { readonly enabled: boolean; readonly holdEnabled: boolean }) =>
            void run(task.id, (registry) =>
              runAtomCommand(
                registry,
                relayAdmin.write,
                {
                  environmentId,
                  input: { kind: "setHookPolicy", environmentId, hookId: task.id, ...next },
                },
                { reportFailure: false },
              ),
            );
          return (
            <SettingsRow
              key={task.id}
              title={task.title}
              description={
                problem?.key === task.id ? (
                  <Problem>{problems[problem.problem]}</Problem>
                ) : (
                  (task.webhook?.relayUrl ?? gt("Public URL hidden"))
                )
              }
              control={
                <div className="flex items-center gap-3">
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={enabled}
                      disabled={!canExpose || pending !== null}
                      onCheckedChange={(next) => set({ enabled: next, holdEnabled })}
                    />
                    {gt("Public")}
                  </label>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={holdEnabled}
                      disabled={!canExpose || !enabled || pending !== null}
                      onCheckedChange={(next) => set({ enabled, holdEnabled: next })}
                    />
                    {gt("Hold while offline")}
                  </label>
                </div>
              }
            />
          );
        })
      )}
    </SettingsSection>
  );
}

const HISTORY_PAGE = 50;

function RelayHistorySection({ environmentId, grant }: SectionProps) {
  const gt = useGT();
  const problems = useProblemMessages();
  const canRead = relayGrantAllows(grant, "status.read");
  const [before, setBefore] = useState<number | null>(null);
  const history = useRelayRead(canRead ? environmentId : null, {
    kind: "diagnostics",
    limit: HISTORY_PAGE,
    ...(before === null ? {} : { before }),
  });
  const entries = history.data?.entries ?? [];
  return (
    <SettingsSection id="relay-history" title={gt("Relay history")}>
      {!canRead ? (
        <SettingsRow
          title={gt("History")}
          description={gt("This environment's relay grant cannot read history.")}
        />
      ) : history.failure !== null ? (
        <SettingsRow
          title={gt("History")}
          description={<Problem>{problems[selfHostedRelayAdminProblem(history.failure)]}</Problem>}
        />
      ) : (
        <>
          {entries.length === 0 ? (
            <SettingsRow title={gt("No history")} description={gt("Nothing recorded yet.")} />
          ) : (
            entries.map((entry) => (
              <SettingsRow
                key={entry.id}
                title={<code>{entry.kind}</code>}
                description={[
                  formatDayAwareTimestamp(entry.at, "locale"),
                  entry.environmentId,
                  entry.destinationId,
                  entry.deviceId,
                  entry.pushEvent,
                  entry.reason,
                ]
                  .filter((part) => part !== undefined)
                  .join(" · ")}
              />
            ))
          )}
          <SettingsRow
            title={gt("Redacted history")}
            description={gt("Identifiers and reason codes only, kept for seven days.")}
            control={
              <div className="flex gap-2">
                {before !== null ? (
                  <Button size="xs" variant="ghost" onClick={() => setBefore(null)}>
                    {gt("Newest")}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={entries.length < HISTORY_PAGE}
                  onClick={() => setBefore(entries.at(-1)?.id ?? null)}
                >
                  {gt("Older")}
                </Button>
              </div>
            }
          />
        </>
      )}
    </SettingsSection>
  );
}

function RelayBackupSection({
  environmentId,
  grant,
  canAccess,
  link,
}: SectionProps & {
  readonly link: SelfHostedRelayAdminLink;
}) {
  const gt = useGT();
  const problems = useProblemMessages();
  const { pending, problem, run } = useRelayCommand();
  const [passphrase, setPassphrase] = useState("");
  const [started, setStarted] = useState(false);
  const canExport = canAccess && relayGrantAllows(grant, "backup.export");
  const lifecycle = link.status?.lifecycle;
  const lifecycleLabels = useLifecycleLabels();

  const exportBackup = async (event: FormEvent) => {
    event.preventDefault();
    const result = await run("export", (registry) =>
      runAtomCommand(
        registry,
        relayAdmin.exportBackup,
        {
          environmentId,
          input: { kind: "exportBackup", passphrase },
        },
        { reportFailure: false },
      ),
    );
    if (result?.kind !== "export") return;
    // The single-use URL streams the archive from the environment; nothing is held in memory.
    const anchor = document.createElement("a");
    anchor.href = result.relativeUrl;
    anchor.download = `relay-${link.relayId}.t3relay`;
    anchor.click();
    setPassphrase("");
    setStarted(true);
  };

  return (
    <SettingsSection id="relay-backup" title={gt("Relay backup")}>
      <SettingsRow
        title={gt("Move status")}
        description={
          lifecycle === undefined
            ? gt("No move or restore in progress.")
            : lifecycleLabels[lifecycle.state]
        }
      />
      {canExport ? (
        <SettingsRow
          title={gt("Export an encrypted backup")}
          description={
            problem !== null ? (
              <Problem>{problems[problem.problem]}</Problem>
            ) : started ? (
              gt(
                "Download started. Keep the passphrase with it; the archive is useless without it.",
              )
            ) : (
              gt(
                "Holds every grant, enrollment and destination credential. Restore it with `xcode-cli relay restore`; keep the passphrase safe.",
              )
            )
          }
        >
          <form className="flex gap-2 pb-3" onSubmit={exportBackup}>
            <Input
              size="sm"
              type="password"
              autoComplete="new-password"
              aria-label={gt("Backup passphrase")}
              placeholder={gt("Passphrase (12+ characters)")}
              value={passphrase}
              disabled={pending !== null}
              onChange={(event) => setPassphrase(event.target.value)}
            />
            <Button type="submit" size="xs" disabled={pending !== null || passphrase.length < 12}>
              {pending === "export" ? gt("Exporting…") : gt("Export")}
            </Button>
          </form>
        </SettingsRow>
      ) : (
        <SettingsRow
          title={gt("Export an encrypted backup")}
          description={gt("Needs a relay grant with backup export permission.")}
        />
      )}
    </SettingsSection>
  );
}
