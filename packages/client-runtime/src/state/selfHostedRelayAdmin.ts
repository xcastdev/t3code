import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import {
  SelfHostedRelayDeviceId,
  type SelfHostedRelayEnvironmentScope,
  type SelfHostedRelayPermission,
  type SelfHostedRelaySubject,
} from "@t3tools/contracts/selfHostedRelay";
import type {
  SelfHostedRelayAdminErrorReason,
  SelfHostedRelayAdminGrant,
  SelfHostedRelayAdminReadResult,
  SelfHostedRelayAdminWrite,
} from "@t3tools/contracts/selfHostedRelayAdmin";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestInSession, requestSignedTransferUrl } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * Settings → Relay administration, through an environment's stored relay link. Reads need the
 * environment's `relay:read`, writes `relay:write`; the relay then checks its own grant.
 */
export function createSelfHostedRelayAdminAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:relay-admin:read",
    tag: WS_METHODS.relayAdminRead,
    staleTimeMs: 10_000,
  });
  // Writes are few and small; refreshing every mounted read keeps the page honest.
  const refreshReads = (
    environmentId: EnvironmentId,
    registry: AtomRegistry.AtomRegistry,
    write: SelfHostedRelayAdminWrite,
  ) =>
    Effect.sync(() => {
      for (const kind of ["overview", "grants", "devices", "destinations"] as const) {
        registry.refresh(read({ environmentId, input: { kind } }));
      }
      if (write.kind === "setHookPolicy") {
        registry.refresh(
          read({
            environmentId,
            input: { kind: "hookPolicies", environmentId: write.environmentId },
          }),
        );
      }
    });
  return {
    read,
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:relay-admin:write",
      tag: WS_METHODS.relayAdminWrite,
      onSuccess: ({ environmentId, input }, registry) =>
        input.kind === "testDestination" || input.kind === "exportBackup"
          ? Effect.void
          : refreshReads(environmentId, registry, input),
    }),
    /** `relativeUrl` comes back absolute on this environment's HTTP origin, ready to download. */
    exportBackup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:relay-admin:export-backup",
      tag: WS_METHODS.relayAdminWrite,
      execute: (input) =>
        requestSignedTransferUrl((session) =>
          requestInSession(session, WS_METHODS.relayAdminWrite, input).pipe(
            Effect.filterOrElse(
              (result) => result.kind === "export",
              () => Effect.die("The environment did not mint a backup download."),
            ),
          ),
        ),
    }),
  };
}

/** The read's result when it answered `kind`, else null. */
export const relayReadResult = <K extends SelfHostedRelayAdminReadResult["kind"]>(
  result: SelfHostedRelayAdminReadResult | null,
  kind: K,
): Extract<SelfHostedRelayAdminReadResult, { readonly kind: K }> | null =>
  result?.kind === kind
    ? (result as Extract<SelfHostedRelayAdminReadResult, { readonly kind: K }>)
    : null;

/** Whether the link's relay grant carries a permission; the relay still checks scope. */
export const relayGrantAllows = (
  grant: SelfHostedRelayAdminGrant | null | undefined,
  permission: SelfHostedRelayPermission,
) => grant?.scope.permissions.includes(permission) === true;

export type SelfHostedRelayAdminProblem =
  | SelfHostedRelayAdminErrorReason
  | "unauthorized"
  | "offline"
  | "failed";

/** The coarse problem behind a failed relay administration read or command. */
export const selfHostedRelayAdminProblem = (failure: unknown): SelfHostedRelayAdminProblem => {
  if (failure !== null && typeof failure === "object" && "_tag" in failure) {
    if (failure._tag === "SelfHostedRelayAdminError" && "reason" in failure) {
      return failure.reason as SelfHostedRelayAdminErrorReason;
    }
    if (failure._tag === "EnvironmentAuthorizationError") return "unauthorized";
    if (failure._tag === "EnvironmentRpcUnavailableError") return "offline";
  }
  return "failed";
};

/** Who a pairing is for, and the permissions each kind starts with. */
export type RelayPairingKind = "device" | "client" | "administrator" | "reader" | "environment";

export const RELAY_PAIRING_PERMISSIONS: Readonly<
  Record<RelayPairingKind, ReadonlyArray<SelfHostedRelayPermission>>
> = {
  // A phone or browser that discovers environments and receives their activity and pushes.
  device: ["discovery.read", "activity.read", "device.manageSelf", "forward"],
  client: ["status.read", "discovery.read", "forward"],
  administrator: [
    "access.manage",
    "status.read",
    "discovery.read",
    "device.manageEntitlement",
    "environment.enroll",
    "environment.revoke",
    "settings.write",
    "exposure.write",
  ],
  reader: ["status.read", "discovery.read"],
  environment: ["environment.publish", "environment.tunnel"],
};

/** The subject a pairing of `kind` names; devices get a fresh id, environments their own. */
export const relayPairingSubject = (
  kind: RelayPairingKind,
  ids: { readonly deviceId: string; readonly environmentId: EnvironmentId },
): SelfHostedRelaySubject => {
  switch (kind) {
    case "device":
      return { kind: "device", deviceId: SelfHostedRelayDeviceId.make(ids.deviceId) };
    case "environment":
      return { kind: "publisher", environmentId: ids.environmentId };
    case "client":
      return { kind: "client" };
    case "administrator":
    case "reader":
      return { kind: "operator" };
  }
};

/** A publisher grant must name exactly its own environment. */
export const relayPairingEnvironments = (
  kind: RelayPairingKind,
  environmentId: EnvironmentId,
  chosen: SelfHostedRelayEnvironmentScope,
): SelfHostedRelayEnvironmentScope =>
  kind === "environment" ? { kind: "selected", environmentIds: [environmentId] } : chosen;
