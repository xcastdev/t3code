import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import { SelfHostedRelayAccountError } from "../selfHostedRelay/account.ts";
import {
  SelfHostedRelayDirectory,
  type SelfHostedRelayDirectoryState,
} from "../selfHostedRelay/discovery.ts";
import { connect, disconnect } from "../selfHostedRelay/pairing.ts";
import { createAtomCommandScheduler, createRuntimeCommand } from "./runtime.ts";

const isAccountError = Schema.is(SelfHostedRelayAccountError);

const EMPTY_STATE: SelfHostedRelayDirectoryState = {
  account: null,
  refreshedAt: null,
  error: null,
  environments: [],
};

/** Coarse, user-facing groups for every relay account failure. */
export type SelfHostedRelayAccountProblem =
  | "invalid-pairing"
  | "pairing-rejected"
  | "unreachable"
  | "storage"
  | "invalid-response";

export const selfHostedRelayAccountProblem = (
  reason: SelfHostedRelayAccountError["reason"],
): SelfHostedRelayAccountProblem => {
  switch (reason) {
    case "invalid-pairing":
    case "invalid-account":
      return "invalid-pairing";
    case "unauthorized":
    case "forbidden":
      return "pairing-rejected";
    case "directory-unavailable":
    case "relay-unavailable":
      return "unreachable";
    case "corrupt-storage":
    case "storage-unavailable":
    case "cache-unavailable":
      return "storage";
    case "invalid-directory":
      return "invalid-response";
  }
};

/** The problem behind a failed connect, disconnect or refresh command. */
export const selfHostedRelayCommandProblem = (failure: unknown): SelfHostedRelayAccountProblem =>
  isAccountError(failure) ? selfHostedRelayAccountProblem(failure.reason) : "unreachable";

/** This client's own relay account: connect with a pairing link, inspect it, disconnect. */
export function createSelfHostedRelayAccountAtoms<R, E>(
  runtime: Atom.AtomRuntime<SelfHostedRelayDirectory | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const serial = { mode: "serial" as const, key: () => "self-hosted-relay-account" };
  const stateAtom = runtime.atom(
    Stream.unwrap(SelfHostedRelayDirectory.use((directory) => Effect.succeed(directory.state))),
    { initialValue: EMPTY_STATE },
  );
  const stateValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(stateAtom), () => EMPTY_STATE),
  ).pipe(Atom.withLabel("self-hosted-relay-account-value"));

  const availableAtom = runtime.atom(
    SelfHostedRelayDirectory.use((directory) => directory.available),
  );
  /** False where this client cannot keep a relay account, so connecting would only fail. */
  const availableValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(availableAtom), () => true),
  ).pipe(Atom.withLabel("self-hosted-relay-account-available"));

  return {
    stateValueAtom,
    availableValueAtom,
    connect: createRuntimeCommand(runtime, {
      label: "self-hosted-relay-account:connect",
      scheduler,
      concurrency: serial,
      execute: (input: { readonly pairing: string; readonly label: string }) => connect(input),
    }),
    disconnect: createRuntimeCommand(runtime, {
      label: "self-hosted-relay-account:disconnect",
      scheduler,
      concurrency: serial,
      execute: (_input: void) => disconnect,
    }),
    refresh: createRuntimeCommand(runtime, {
      label: "self-hosted-relay-account:refresh",
      concurrency: { mode: "singleFlight", key: () => "refresh" },
      execute: (_input: void) => SelfHostedRelayDirectory.use((directory) => directory.refresh),
    }),
  };
}
