import * as Schema from "effect/Schema";

/** Response headers carrying the SHA-256 of the archive bytes and, for a move, its nonce. */
export const SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER = "x-t3-relay-archive-digest";
export const SELF_HOSTED_RELAY_MOVE_NONCE_HEADER = "x-t3-relay-move-nonce";

export const SelfHostedRelayArchivePassphrase = Schema.String.check(
  Schema.isMinLength(12),
  Schema.isMaxLength(1024),
);

/** Body of both export and move begin; the passphrase encrypts the returned archive. */
export const SelfHostedRelayArchiveRequest = Schema.Struct({
  version: Schema.Literal(1),
  passphrase: SelfHostedRelayArchivePassphrase,
});
export type SelfHostedRelayArchiveRequest = typeof SelfHostedRelayArchiveRequest.Type;

/**
 * `frozen`: a move began and every write is refused. `finalized`: the relay moved away and stays
 * stopped. `aborted`: a move was cancelled. `arrived`: this relay was activated by a move.
 * `inactive`: restored from a backup and waiting for `t3 relay recovery activate`.
 */
export const SelfHostedRelayLifecycleState = Schema.Literals([
  "frozen",
  "finalized",
  "aborted",
  "arrived",
  "inactive",
]);
export type SelfHostedRelayLifecycleState = typeof SelfHostedRelayLifecycleState.Type;

export const SelfHostedRelayLifecycle = Schema.Struct({
  state: SelfHostedRelayLifecycleState,
  moveNonce: Schema.optionalKey(Schema.String),
});
export type SelfHostedRelayLifecycle = typeof SelfHostedRelayLifecycle.Type;
