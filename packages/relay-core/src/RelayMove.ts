// @effect-diagnostics nodeBuiltinImport:off -- Move keys are Node Ed25519 keys kept in owner-only files.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { SelfHostedRelayId } from "@t3tools/contracts/selfHostedRelay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  activateStaged,
  collectOperatorFiles,
  exportArchive,
  RelayArchiveError,
  stageArchive,
  withStagedStore,
} from "./RelayArchive.ts";
import { completeActivation, RelayStore, storageError } from "./RelayStore.ts";

export class RelayMoveError extends Schema.TaggedError<RelayMoveError>()("RelayMoveError", {
  reason: Schema.Literals([
    // The source is not frozen for a move (none began, or it was aborted).
    "not-frozen",
    // The source already finalized; it cannot abort or move again.
    "finalized",
    // Request or receipt does not match the move, archive or installation.
    "mismatch",
    // The move was finalized for a different destination installation.
    "other-destination",
    // The destination has no staged move archive.
    "not-staged",
  ]),
}) {
  override get message() {
    return `Relay move refused (${this.reason}).`;
  }
}

const base64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u));
const hexDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

/** What `move stage` prints and `move finalize` consumes. */
export const RelayMoveRequest = Schema.Struct({
  version: Schema.Literal(1),
  relayId: SelfHostedRelayId,
  nonce: Schema.String,
  archiveDigest: hexDigest,
  activationPublicKey: base64Url,
});
export type RelayMoveRequest = typeof RelayMoveRequest.Type;

/** Signed by the source's move key once the source durably fenced itself for one destination. */
export const RelayMoveReceipt = Schema.Struct({
  ...RelayMoveRequest.fields,
  signature: base64Url,
});
export type RelayMoveReceipt = typeof RelayMoveReceipt.Type;
export const decodeMoveRequestJson = Schema.decodeEffect(Schema.fromJsonString(RelayMoveRequest));
export const decodeMoveReceiptJson = Schema.decodeEffect(Schema.fromJsonString(RelayMoveReceipt));

const StageRecord = Schema.Struct({
  version: Schema.Literal(1),
  staging: Schema.String,
  relayId: SelfHostedRelayId,
  nonce: Schema.String,
  archiveDigest: hexDigest,
  movePublicKey: base64Url,
  activationPublicKey: base64Url,
});
const decodeStageRecord = Schema.decodeUnknownSync(Schema.fromJsonString(StageRecord));
const encodeStageRecord = Schema.encodeSync(Schema.fromJsonString(StageRecord));

const receiptPayload = (request: Omit<RelayMoveRequest, "version">) =>
  Buffer.from(
    [
      "t3-relay-move-receipt-1",
      request.relayId,
      request.nonce,
      request.archiveDigest,
      request.activationPublicKey,
    ].join("\n"),
    "utf8",
  );

const publicKeyText = (key: NodeCrypto.KeyObject) =>
  key.export({ type: "spki", format: "der" }).toString("base64url");

const importPublicKey = (text: string) =>
  NodeCrypto.createPublicKey({ key: Buffer.from(text, "base64url"), format: "der", type: "spki" });

const writePrivateFile = async (path: string, contents: string) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  const handle = await NodeFSP.open(path, "wx", 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const ioError = (cause: unknown) => new RelayArchiveError({ reason: "io", cause });
const moveDirectory = (home: string) => NodePath.join(home, "move");
const moveKeyPath = (home: string, nonce: string) =>
  NodePath.join(moveDirectory(home), `${nonce}.key`);
const activationKeyPath = (home: string) => NodePath.join(home, "activation.key");
const stageRecordPath = (home: string) => NodePath.join(home, "move-stage.json");

/**
 * Commits the durable move marker, freezes every writer, then writes the move archive. The move
 * private key stays in `<home>/move`, outside the snapshot. Operator files are read and checked
 * before the freeze; a failure after it leaves the relay frozen until `move abort`.
 */
export const beginMove = Effect.fn("RelayMove.begin")(function* (input: {
  /** Defaults to `<home>/move/<nonce>.t3relay`. */
  readonly out?: string;
  readonly passphrase: string;
  readonly forwardingConfigPath?: string;
  readonly pushConfigPath?: string;
  readonly logN?: number;
}) {
  const store = yield* RelayStore;
  const operatorFiles = yield* collectOperatorFiles(input);
  const nonce = NodeCrypto.randomUUID();
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  yield* Effect.tryPromise({
    try: () =>
      writePrivateFile(
        moveKeyPath(store.homeDirectory, nonce),
        privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      ),
    catch: ioError,
  });
  yield* store
    .freeze(nonce)
    .pipe(
      Effect.tapError(() =>
        Effect.promise(() => NodeFSP.rm(moveKeyPath(store.homeDirectory, nonce), { force: true })),
      ),
    );
  const { digest, path } = yield* exportArchive({
    passphrase: input.passphrase,
    operatorFiles,
    ...(input.logN === undefined ? {} : { logN: input.logN }),
    out: input.out ?? NodePath.join(moveDirectory(store.homeDirectory), `${nonce}.t3relay`),
    kind: "move",
    move: { nonce, publicKey: publicKeyText(publicKey) },
  });
  yield* store.sql`UPDATE relay_lifecycle SET archive_digest = ${digest}
    WHERE state = 'frozen' AND move_nonce = ${nonce}`.pipe(
    Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }),
  );
  return { relayId: store.relayId, nonce, archiveDigest: digest, path };
});

/**
 * Offline, under the home lock: fences the source for exactly one destination and signs the
 * receipt. Re-running for the same destination reissues the same receipt.
 */
export const finalizeMove = Effect.fn("RelayMove.finalize")(function* (
  request: RelayMoveRequest,
  options: {
    /** Runs inside the fencing transaction, before it commits. */
    readonly beforeCommit?: Effect.Effect<void>;
    readonly afterCommit?: Effect.Effect<void>;
  } = {},
) {
  const store = yield* RelayStore;
  const { sql } = store;
  const check = Effect.gen(function* () {
    const lifecycle = yield* store.lifecycle;
    if (request.relayId !== store.relayId) return yield* new RelayMoveError({ reason: "mismatch" });
    if (lifecycle?.state === "finalized") {
      if (
        lifecycle.moveNonce !== request.nonce ||
        lifecycle.archiveDigest !== request.archiveDigest
      ) {
        return yield* new RelayMoveError({ reason: "mismatch" });
      }
      if (lifecycle.destinationKey !== request.activationPublicKey) {
        return yield* new RelayMoveError({ reason: "other-destination" });
      }
      return "finalized" as const;
    }
    if (lifecycle?.state !== "frozen") return yield* new RelayMoveError({ reason: "not-frozen" });
    if (
      lifecycle.moveNonce !== request.nonce ||
      lifecycle.archiveDigest !== request.archiveDigest
    ) {
      return yield* new RelayMoveError({ reason: "mismatch" });
    }
    return "frozen" as const;
  });
  yield* check;
  // Sign before fencing: a missing or damaged move key must fail while the source can still abort.
  const signature = yield* Effect.tryPromise({
    try: async () => {
      const key = NodeCrypto.createPrivateKey(
        await NodeFSP.readFile(moveKeyPath(store.homeDirectory, request.nonce), "utf8"),
      );
      if (key.asymmetricKeyType !== "ed25519") throw new Error("Unexpected move key type");
      return NodeCrypto.sign(null, receiptPayload(request), key).toString("base64url");
    },
    catch: ioError,
  });
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        if ((yield* check) === "finalized") return;
        yield* sql`UPDATE relay_lifecycle SET state = 'finalized',
          destination_key = ${request.activationPublicKey} WHERE singleton = 1`;
        yield* options.beforeCommit ?? Effect.void;
      }),
    )
    .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
  yield* options.afterCommit ?? Effect.void;
  return { ...request, signature } satisfies RelayMoveReceipt;
}, Effect.withTracerEnabled(false));

/** Cancels a frozen move and lifts the freeze; the archive can then never activate. */
export const abortMove = Effect.fn("RelayMove.abort")(function* () {
  const store = yield* RelayStore;
  const nonce = yield* store.thaw(
    Effect.gen(function* () {
      const lifecycle = yield* store.lifecycle;
      if (lifecycle?.state === "finalized")
        return yield* new RelayMoveError({ reason: "finalized" });
      if (lifecycle?.state !== "frozen" || lifecycle.moveNonce === null) {
        return yield* new RelayMoveError({ reason: "not-frozen" });
      }
      yield* store.sql`UPDATE relay_lifecycle SET state = 'aborted' WHERE singleton = 1`;
      return lifecycle.moveNonce;
    }),
  );
  yield* Effect.tryPromise({
    try: () => NodeFSP.rm(moveKeyPath(store.homeDirectory, nonce), { force: true }),
    catch: ioError,
  });
});

/**
 * On the destination: stages and checks the move archive, then creates this installation's
 * activation key outside the archive. The returned request goes to `move finalize`.
 */
export const stageMove = Effect.fn("RelayMove.stage")(function* (input: {
  readonly archive: string;
  readonly passphrase: string;
  readonly homeDirectory: string;
}) {
  const staged = yield* stageArchive(input);
  const move = staged.header.move;
  if (staged.header.kind !== "move" || move === undefined) {
    yield* Effect.promise(() => NodeFSP.rm(staged.staging, { recursive: true, force: true }));
    return yield* new RelayMoveError({ reason: "mismatch" });
  }
  const activationPublicKey = yield* Effect.tryPromise({
    try: async () => {
      const keyPath = activationKeyPath(staged.home);
      const existing = await NodeFSP.readFile(keyPath, "utf8").catch(() => undefined);
      let key: NodeCrypto.KeyObject;
      if (existing === undefined) {
        key = NodeCrypto.generateKeyPairSync("ed25519").privateKey;
        await writePrivateFile(keyPath, key.export({ type: "pkcs8", format: "pem" }).toString());
      } else {
        key = NodeCrypto.createPrivateKey(existing);
      }
      const activationPublicKey = publicKeyText(NodeCrypto.createPublicKey(key));
      await NodeFSP.rm(stageRecordPath(staged.home), { force: true });
      await writePrivateFile(
        stageRecordPath(staged.home),
        encodeStageRecord({
          version: 1,
          staging: NodePath.basename(staged.staging),
          relayId: staged.header.relayId,
          nonce: move.nonce,
          archiveDigest: staged.digest,
          movePublicKey: move.publicKey,
          activationPublicKey,
        }),
      );
      return activationPublicKey;
    },
    catch: ioError,
  });
  return {
    version: 1,
    relayId: staged.header.relayId,
    nonce: move.nonce,
    archiveDigest: staged.digest,
    activationPublicKey,
  } satisfies RelayMoveRequest;
});

/**
 * On the destination: verifies the receipt against the staged archive's move key and this
 * installation's activation key, then activates with the same identity and generation.
 */
export const activateMove = Effect.fn("RelayMove.activate")(function* (input: {
  readonly homeDirectory: string;
  readonly receipt: RelayMoveReceipt;
  /** Crash-test hooks: before the activation journal is written, and after each rename. */
  readonly beforeJournal?: () => void;
  readonly afterRename?: () => void;
}) {
  const { home, resumed } = yield* Effect.tryPromise({
    try: async () => {
      const home = await NodeFSP.realpath(input.homeDirectory);
      return { home, resumed: await completeActivation(home) };
    },
    catch: ioError,
  });
  // An interrupted activation already verified its receipt; finishing it is the retry.
  if (resumed) {
    return yield* withStagedStore(
      home,
      Effect.gen(function* () {
        const store = yield* RelayStore;
        const lifecycle = yield* store.lifecycle;
        return { relayId: store.relayId, moveNonce: lifecycle?.moveNonce ?? null };
      }),
    );
  }
  const record = yield* Effect.tryPromise({
    try: async () => {
      const text = await NodeFSP.readFile(stageRecordPath(home), "utf8").catch(() => undefined);
      return text === undefined ? undefined : decodeStageRecord(text);
    },
    catch: ioError,
  });
  if (record === undefined) return yield* new RelayMoveError({ reason: "not-staged" });
  const { receipt } = input;
  const verified = yield* Effect.tryPromise({
    try: async () => {
      const key = NodeCrypto.createPrivateKey(
        await NodeFSP.readFile(activationKeyPath(home), "utf8"),
      );
      const ownKey = publicKeyText(NodeCrypto.createPublicKey(key));
      return (
        ownKey === record.activationPublicKey &&
        receipt.activationPublicKey === ownKey &&
        receipt.relayId === record.relayId &&
        receipt.nonce === record.nonce &&
        receipt.archiveDigest === record.archiveDigest &&
        NodeCrypto.verify(
          null,
          receiptPayload(receipt),
          importPublicKey(record.movePublicKey),
          Buffer.from(receipt.signature, "base64url"),
        )
      );
    },
    catch: ioError,
  });
  if (!verified) return yield* new RelayMoveError({ reason: "mismatch" });
  const staging = NodePath.join(home, record.staging);
  yield* withStagedStore(
    staging,
    Effect.gen(function* () {
      const store = yield* RelayStore;
      if (store.relayId !== record.relayId)
        return yield* new RelayMoveError({ reason: "mismatch" });
      yield* store.sql`UPDATE relay_lifecycle SET state = 'arrived', move_nonce = ${record.nonce},
        archive_digest = ${record.archiveDigest} WHERE singleton = 1`.pipe(
        Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }),
      );
    }),
  );
  input.beforeJournal?.();
  yield* activateStaged(
    { home, staging },
    [stageRecordPath(home), activationKeyPath(home)],
    input.afterRename,
  );
  return { relayId: record.relayId, moveNonce: record.nonce };
});
