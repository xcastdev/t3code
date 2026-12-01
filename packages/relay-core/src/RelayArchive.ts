// @effect-diagnostics nodeBuiltinImport:off -- The archive codec streams files through Node's cipher, file and SQLite APIs.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { SelfHostedRelayId } from "@t3tools/contracts/selfHostedRelay";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  activateHome,
  completeActivation,
  makeDirectorySynced,
  RelayStorageError,
  RelayStore,
  layer as storeLayer,
  storageError,
} from "./RelayStore.ts";

export class RelayArchiveError extends Schema.TaggedError<RelayArchiveError>()(
  "RelayArchiveError",
  {
    reason: Schema.Literals([
      // Not a relay archive, truncated, or structurally damaged.
      "invalid",
      // A format or schema version newer than this build understands.
      "unsupported",
      // Wrong passphrase or modified ciphertext; the two are deliberately indistinguishable.
      "authentication",
      "limit",
      // The restore target already holds a relay or its origin authority.
      "target-in-use",
      // The restore target is readable or writable by other users.
      "permissions",
      // A move archive restores only through `move stage` and `move activate`.
      "move-archive",
      "io",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Relay archive operation failed (${this.reason}).`;
  }
}

const magic = Buffer.from("T3RELAYA", "ascii");
const formatVersion = 1;
const chunkBytes = 1 << 20;
const tagBytes = 16;
const maxHeaderBytes = 16 * 1024;
// Writer and reader share these: an export must never produce what restore refuses.
const maxEntries = 64;
// relay.sqlite, authority.sqlite and two manifests leave the rest for operator files.
const maxConfigFiles = maxEntries - 4;
const maxNameBytes = 128;
const maxTotalBytes = 4 * 1024 ** 3;
const maxConfigFileBytes = 1024 * 1024;
const defaultLogN = 17;
const entryName =
  /^(?:relay\.sqlite|authority\.sqlite|config\/(?:forwarding|push)\.json|config\/files\/\d{1,2}-[A-Za-z0-9._-]{1,64})$/u;
const maxConfigTotalBytes = 16 * 1024 * 1024;

const base64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u));
const RelayArchiveHeader = Schema.Struct({
  format: Schema.Literal("t3-relay-archive"),
  kind: Schema.Literals(["backup", "move"]),
  relayId: SelfHostedRelayId,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  schemaVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdAt: Schema.String,
  kdf: Schema.Struct({
    name: Schema.Literal("scrypt"),
    logN: Schema.Int.check(Schema.isGreaterThanOrEqualTo(14), Schema.isLessThanOrEqualTo(18)),
    r: Schema.Literal(8),
    p: Schema.Literal(1),
    salt: base64Url,
  }),
  noncePrefix: base64Url,
  move: Schema.optionalKey(Schema.Struct({ nonce: Schema.String, publicKey: base64Url })),
});
type RelayArchiveHeader = typeof RelayArchiveHeader.Type;
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(RelayArchiveHeader));

type HeaderInput = Pick<
  RelayArchiveHeader,
  "kind" | "relayId" | "generation" | "schemaVersion" | "createdAt"
> & {
  readonly move?: RelayArchiveHeader["move"];
};

interface ArchiveEntry {
  readonly name: string;
  readonly path?: string;
  readonly bytes?: Uint8Array;
}

const scrypt = NodeUtil.promisify(NodeCrypto.scrypt) as (
  password: NodeCrypto.BinaryLike,
  salt: NodeCrypto.BinaryLike,
  keylen: number,
  options: NodeCrypto.ScryptOptions,
) => Promise<Buffer>;

const deriveKey = (passphrase: string, salt: Buffer, logN: number) =>
  scrypt(Buffer.from(passphrase.normalize("NFKC"), "utf8"), salt, 32, {
    N: 2 ** logN,
    r: 8,
    p: 1,
    maxmem: 256 * 2 ** logN * 8,
  });

const u32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};

const chunkNonce = (prefix: Buffer, index: number) => Buffer.concat([prefix, u32(index)]);
const chunkAad = (base: Buffer, index: number, final: boolean) =>
  Buffer.concat([base, u32(index), Buffer.of(final ? 1 : 0)]);

const fail = (reason: RelayArchiveError["reason"]) => new RelayArchiveError({ reason });

const isNodeCode = (cause: unknown, code: string) =>
  cause instanceof Error && "code" in cause && cause.code === code;

const syncDirectory = async (directory: string) => {
  // Windows does not expose directory descriptors through Node's filesystem API.
  if (HostProcess.Platform.defaultValue() === "win32") return;
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const writeAll = async (handle: NodeFSP.FileHandle, data: Uint8Array) => {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset);
    offset += bytesWritten;
  }
};

async function writeArchiveFile(
  out: string,
  input: HeaderInput,
  entries: ReadonlyArray<ArchiveEntry>,
  passphrase: string,
  logN: number,
) {
  const names = new Set(entries.map((entry) => entry.name));
  if (entries.length > maxEntries) throw fail("limit");
  if (names.size !== entries.length || !names.has("relay.sqlite")) throw fail("invalid");
  for (const name of names) {
    if (!entryName.test(name) || Buffer.byteLength(name) > maxNameBytes) throw fail("invalid");
  }
  const salt = NodeCrypto.randomBytes(16);
  const noncePrefix = NodeCrypto.randomBytes(8);
  const header: RelayArchiveHeader = {
    format: "t3-relay-archive",
    kind: input.kind,
    relayId: input.relayId,
    generation: input.generation,
    schemaVersion: input.schemaVersion,
    createdAt: input.createdAt,
    kdf: { name: "scrypt", logN, r: 8, p: 1, salt: salt.toString("base64url") },
    noncePrefix: noncePrefix.toString("base64url"),
    ...(input.move ? { move: input.move } : {}),
  };
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.concat([
    magic,
    Buffer.of(formatVersion),
    u32(headerBytes.length),
    headerBytes,
  ]);
  const aadBase = NodeCrypto.createHash("sha256").update(prefix).digest();
  const key = await deriveKey(passphrase, salt, logN);
  const digest = NodeCrypto.createHash("sha256");
  const handle = await NodeFSP.open(out, "wx", 0o600);
  let complete = false;
  try {
    const emit = async (data: Buffer) => {
      digest.update(data);
      await writeAll(handle, data);
    };
    await emit(prefix);
    const pending = Buffer.alloc(chunkBytes);
    let fill = 0;
    let index = 0;
    let total = 0;
    const flush = async (final: boolean) => {
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, chunkNonce(noncePrefix, index));
      cipher.setAAD(chunkAad(aadBase, index, final));
      const sealed = Buffer.concat([cipher.update(pending.subarray(0, fill)), cipher.final()]);
      await emit(Buffer.concat([u32(fill), Buffer.of(final ? 1 : 0), sealed, cipher.getAuthTag()]));
      index += 1;
      fill = 0;
    };
    const push = async (data: Uint8Array) => {
      total += data.length;
      if (total > maxTotalBytes) throw fail("limit");
      let offset = 0;
      while (offset < data.length) {
        const count = Math.min(chunkBytes - fill, data.length - offset);
        pending.set(data.subarray(offset, offset + count), fill);
        fill += count;
        offset += count;
        if (fill === chunkBytes) await flush(false);
      }
    };
    for (const entry of entries) {
      const name = Buffer.from(entry.name, "utf8");
      const source = entry.path === undefined ? undefined : await NodeFSP.open(entry.path, "r");
      try {
        const size = source ? (await source.stat()).size : (entry.bytes?.length ?? 0);
        const frame = Buffer.alloc(2 + name.length + 8);
        frame.writeUInt16BE(name.length);
        name.copy(frame, 2);
        frame.writeBigUInt64BE(BigInt(size), 2 + name.length);
        await push(frame);
        if (!source) {
          await push(entry.bytes ?? new Uint8Array());
          continue;
        }
        const buffer = Buffer.alloc(64 * 1024);
        let remaining = size;
        while (remaining > 0) {
          const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, remaining));
          if (bytesRead === 0) throw fail("io");
          await push(buffer.subarray(0, bytesRead));
          remaining -= bytesRead;
        }
      } finally {
        await source?.close();
      }
    }
    await flush(true);
    await handle.sync();
    complete = true;
  } finally {
    key.fill(0);
    await handle.close();
    if (!complete) await NodeFSP.rm(out, { force: true });
  }
  await syncDirectory(NodePath.dirname(out));
  return { header, digest: digest.digest("hex") };
}

async function readArchiveFile(file: string, passphrase: string, outDirectory: string) {
  const handle = await NodeFSP.open(file, "r");
  const digest = NodeCrypto.createHash("sha256");
  let position = 0;
  const readExact = async (length: number) => {
    const buffer = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(buffer, got, length - got, position);
      if (bytesRead === 0) break;
      got += bytesRead;
      position += bytesRead;
    }
    digest.update(buffer.subarray(0, got));
    return got === length ? buffer : undefined;
  };
  let key: Buffer | undefined;
  let current: { handle: NodeFSP.FileHandle; remaining: number; target: string } | undefined;
  try {
    const lead = await readExact(magic.length + 1 + 4);
    if (!lead || !lead.subarray(0, magic.length).equals(magic)) throw fail("invalid");
    if (lead[magic.length] !== formatVersion) throw fail("unsupported");
    const headerLength = lead.readUInt32BE(magic.length + 1);
    if (headerLength > maxHeaderBytes) throw fail("invalid");
    const headerBytes = await readExact(headerLength);
    if (!headerBytes) throw fail("invalid");
    let header: RelayArchiveHeader;
    try {
      header = decodeHeader(headerBytes.toString("utf8"));
    } catch {
      // A newer writer may add fields this build cannot read.
      throw fail("invalid");
    }
    const aadBase = NodeCrypto.createHash("sha256")
      .update(Buffer.concat([lead, headerBytes]))
      .digest();
    const noncePrefix = Buffer.from(header.noncePrefix, "base64url");
    const salt = Buffer.from(header.kdf.salt, "base64url");
    if (noncePrefix.length !== 8 || salt.length < 16) throw fail("invalid");
    key = await deriveKey(passphrase, salt, header.kdf.logN);

    const names = new Set<string>();
    let total = 0;
    let carry = Buffer.alloc(0);
    const finishEntry = async () => {
      if (!current) return;
      const { handle: file, target } = current;
      current = undefined;
      await file.sync();
      await file.close();
      await syncDirectory(NodePath.dirname(target));
    };
    const consume = async (plain: Buffer) => {
      let data = plain;
      while (data.length > 0 || (current?.remaining === 0 && current !== undefined)) {
        if (current) {
          const count = Math.min(current.remaining, data.length);
          await writeAll(current.handle, data.subarray(0, count));
          current.remaining -= count;
          data = data.subarray(count);
          if (current.remaining === 0) await finishEntry();
          continue;
        }
        carry = Buffer.concat([carry, data]);
        data = Buffer.alloc(0);
        if (carry.length < 2) return;
        const nameLength = carry.readUInt16BE(0);
        if (nameLength === 0 || nameLength > maxNameBytes) throw fail("invalid");
        const frameLength = 2 + nameLength + 8;
        if (carry.length < frameLength) return;
        const name = new TextDecoder("utf-8", { fatal: true }).decode(
          carry.subarray(2, 2 + nameLength),
        );
        if (!entryName.test(name) || names.has(name)) throw fail("invalid");
        names.add(name);
        if (names.size > maxEntries) throw fail("limit");
        const size = carry.readBigUInt64BE(2 + nameLength);
        if (size > BigInt(maxTotalBytes - total)) throw fail("limit");
        total += Number(size);
        const target = NodePath.join(outDirectory, name);
        await makeDirectorySynced(NodePath.dirname(target));
        current = {
          handle: await NodeFSP.open(target, "wx", 0o600),
          remaining: Number(size),
          target,
        };
        data = carry.subarray(frameLength);
        carry = Buffer.alloc(0);
      }
    };

    for (let index = 0; ; index++) {
      const frame = await readExact(5);
      if (!frame) throw fail("invalid");
      const length = frame.readUInt32BE(0);
      const flag = frame[4];
      if (length > chunkBytes || (flag !== 0 && flag !== 1)) throw fail("invalid");
      const final = flag === 1;
      const sealed = await readExact(length + tagBytes);
      if (!sealed) throw fail("invalid");
      const decipher = NodeCrypto.createDecipheriv(
        "aes-256-gcm",
        key,
        chunkNonce(noncePrefix, index),
      );
      decipher.setAAD(chunkAad(aadBase, index, final));
      decipher.setAuthTag(sealed.subarray(length));
      let plain: Buffer;
      try {
        plain = Buffer.concat([decipher.update(sealed.subarray(0, length)), decipher.final()]);
      } catch {
        throw fail("authentication");
      }
      await consume(plain);
      if (final) break;
    }
    if (current || carry.length > 0 || (await readExact(1))) throw fail("invalid");
    if (!names.has("relay.sqlite")) throw fail("invalid");
    return { header, digest: digest.digest("hex"), names: [...names] };
  } finally {
    key?.fill(0);
    await current?.handle.close();
    await handle.close();
  }
}

const isArchiveError = Schema.is(RelayArchiveError);
const isStorageError = Schema.is(RelayStorageError);
const archiveError = (cause: unknown) =>
  isArchiveError(cause) || isStorageError(cause)
    ? cause
    : new RelayArchiveError({ reason: "io", cause });

// Keeps manifest-relative file references working once the files sit in `<home>/config/files`.
const collectConfig = async (
  manifestPath: string,
  role: "forwarding" | "push",
  entries: Array<ArchiveEntry>,
  files: Map<string, string>,
  budget: { bytes: number },
) => {
  const manifest = NodePath.resolve(manifestPath);
  const directory = NodePath.dirname(manifest);
  const document: unknown = JSON.parse(await NodeFSP.readFile(manifest, "utf8"));
  const rewrite = async (value: unknown): Promise<unknown> => {
    if (Array.isArray(value)) return Promise.all(value.map(rewrite));
    if (value === null || typeof value !== "object") return value;
    const result: Record<string, unknown> = {};
    for (const [field, inner] of Object.entries(value)) {
      if (!field.endsWith("Path") || typeof inner !== "string") {
        result[field] = await rewrite(inner);
        continue;
      }
      const source = await NodeFSP.realpath(NodePath.resolve(directory, inner));
      let name = files.get(source);
      if (name === undefined) {
        if (files.size >= maxConfigFiles) throw fail("limit");
        const stat = await NodeFSP.stat(source);
        if (!stat.isFile() || stat.size > maxConfigFileBytes) throw fail("limit");
        const bytes = await NodeFSP.readFile(source);
        budget.bytes += bytes.length;
        if (budget.bytes > maxConfigTotalBytes) throw fail("limit");
        const base = NodePath.basename(source)
          .replace(/[^A-Za-z0-9._-]/gu, "_")
          .slice(0, 64);
        name = `files/${files.size}-${base || "file"}`;
        files.set(source, name);
        entries.push({ name: `config/${name}`, bytes });
      }
      result[field] = name;
    }
    return result;
  };
  const rewritten = await rewrite(document);
  entries.push({
    name: `config/${role}.json`,
    bytes: Buffer.from(`${JSON.stringify(rewritten, null, 2)}\n`, "utf8"),
  });
};

interface RelayOperatorFiles {
  readonly entries: ReadonlyArray<ArchiveEntry>;
}

/**
 * Reads and checks the operator files the manifests name. A move does this before it freezes,
 * so a bad manifest never leaves the relay frozen.
 */
export const collectOperatorFiles = Effect.fn("RelayArchive.collectOperatorFiles")(
  function* (input: { readonly forwardingConfigPath?: string; readonly pushConfigPath?: string }) {
    return yield* Effect.tryPromise({
      try: async (): Promise<RelayOperatorFiles> => {
        const entries: Array<ArchiveEntry> = [];
        const files = new Map<string, string>();
        const budget = { bytes: 0 };
        if (input.forwardingConfigPath !== undefined) {
          await collectConfig(input.forwardingConfigPath, "forwarding", entries, files, budget);
        }
        if (input.pushConfigPath !== undefined) {
          await collectConfig(input.pushConfigPath, "push", entries, files, budget);
        }
        return { entries };
      },
      catch: archiveError,
    });
  },
);

const originsDirectory = (home: string) => `${home}.origins`;

/**
 * Writes an encrypted archive of the relay database, its origin authority and the operator files
 * the forwarding and push manifests name. The relay snapshot comes from the runtime's own
 * connection, so it is consistent with held hook deliveries and receipts.
 */
export const exportArchive = Effect.fn("RelayArchive.export")(function* (input: {
  /** Defaults to a fresh `<home>/.export-<id>.t3relay` the caller removes after use. */
  readonly out?: string;
  readonly passphrase: string;
  readonly kind: "backup" | "move";
  readonly move?: RelayArchiveHeader["move"];
  readonly forwardingConfigPath?: string;
  readonly pushConfigPath?: string;
  /** Already collected operator files; otherwise collected from the manifest paths. */
  readonly operatorFiles?: RelayOperatorFiles;
  /** scrypt cost; tests lower it. */
  readonly logN?: number;
}) {
  const store = yield* RelayStore;
  const operatorFiles = input.operatorFiles ?? (yield* collectOperatorFiles(input));
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const temporary = NodePath.join(store.homeDirectory, `.export-${NodeCrypto.randomUUID()}`);
  const out = input.out ?? `${temporary}.t3relay`;
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => makeDirectorySynced(temporary),
      catch: archiveError,
    }),
    () =>
      Effect.gen(function* () {
        const snapshot = NodePath.join(temporary, "relay.sqlite");
        yield* store.sql
          .unsafe("VACUUM INTO ?", [snapshot])
          .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
        const [identity] = yield* store.sql<{ generation: number }>`
          SELECT generation FROM relay_identity WHERE singleton = 1
        `.pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
        if (!identity) return yield* new RelayStorageError({ reason: "invalid-state" });
        // Relay first: a revocation racing the export leaves the copy failing closed.
        return yield* Effect.tryPromise({
          try: async () => {
            const entries: Array<ArchiveEntry> = [{ name: "relay.sqlite", path: snapshot }];
            const authority = NodePath.join(
              originsDirectory(store.homeDirectory),
              "authority.sqlite",
            );
            if (await NodeFSP.lstat(authority).catch(() => undefined)) {
              const authoritySnapshot = NodePath.join(temporary, "authority.sqlite");
              const database = new NodeSqlite.DatabaseSync(authority, { readOnly: true });
              try {
                database.prepare("VACUUM INTO ?").run(authoritySnapshot);
              } finally {
                database.close();
              }
              entries.push({ name: "authority.sqlite", path: authoritySnapshot });
            }
            entries.push(...operatorFiles.entries);
            const written = await writeArchiveFile(
              out,
              {
                kind: input.kind,
                relayId: store.relayId,
                generation: identity.generation,
                schemaVersion: store.schemaVersion,
                createdAt,
                ...(input.move ? { move: input.move } : {}),
              },
              entries,
              input.passphrase,
              input.logN ?? defaultLogN,
            );
            return { ...written, path: out };
          },
          catch: archiveError,
        });
      }),
    () => Effect.promise(() => NodeFSP.rm(temporary, { recursive: true, force: true })),
  );
  // The passphrase and derived key must not reach a span or its attributes.
}, Effect.withTracerEnabled(false));

const homeEntries = (home: string) => ({
  relay: NodePath.join(home, "relay.sqlite"),
  config: NodePath.join(home, "config"),
  authority: NodePath.join(originsDirectory(home), "authority.sqlite"),
});

const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    (cause: unknown) => {
      if (isNodeCode(cause, "ENOENT")) return false;
      throw cause;
    },
  );

/** Opens a staged copy with the normal store checks and migrations, then runs `use` on it. */
export const withStagedStore = <A, E, R>(
  staging: string,
  use: Effect.Effect<A, E, R | RelayStore>,
) =>
  Effect.scoped(
    Effect.flatMap(
      Layer.build(storeLayer(staging)).pipe(
        Effect.catchTags({
          RelayStorageError: (cause) =>
            Effect.fail(
              cause.reason === "unsupported-version"
                ? new RelayArchiveError({ reason: "unsupported" })
                : new RelayArchiveError({ reason: "invalid", cause }),
            ),
        }),
      ),
      (context) => Effect.provideContext(use, context),
    ),
  );

interface RelayStagedArchive {
  readonly home: string;
  readonly staging: string;
  readonly header: RelayArchiveHeader;
  readonly digest: string;
}

/**
 * Decrypts an archive into `<home>/.staging-<id>` and checks it as a relay home would on start.
 * The staged relay is marked inactive; only a verified move receipt makes it active.
 */
export const stageArchive = Effect.fn("RelayArchive.stage")(function* (input: {
  readonly archive: string;
  readonly passphrase: string;
  readonly homeDirectory: string;
}) {
  const home = yield* Effect.tryPromise({
    try: async () => {
      await makeDirectorySynced(input.homeDirectory);
      const home = await NodeFSP.realpath(input.homeDirectory);
      const { mode } = await NodeFSP.stat(home);
      if (HostProcess.Platform.defaultValue() !== "win32" && (mode & 0o077) !== 0) {
        throw fail("permissions");
      }
      await completeActivation(home);
      const targets = homeEntries(home);
      for (const path of [targets.relay, targets.config, originsDirectory(home)]) {
        if (await exists(path)) throw fail("target-in-use");
      }
      for (const name of await NodeFSP.readdir(home)) {
        if (name.startsWith(".staging-")) {
          await NodeFSP.rm(NodePath.join(home, name), { recursive: true, force: true });
        }
      }
      return home;
    },
    catch: archiveError,
  });
  const staging = NodePath.join(home, `.staging-${NodeCrypto.randomUUID()}`);
  return yield* Effect.gen(function* () {
    const { header, digest } = yield* Effect.tryPromise({
      try: async () => {
        await makeDirectorySynced(staging);
        return readArchiveFile(input.archive, input.passphrase, staging);
      },
      catch: archiveError,
    }).pipe(Effect.withTracerEnabled(false));
    yield* withStagedStore(
      staging,
      Effect.gen(function* () {
        const store = yield* RelayStore;
        if (store.relayId !== header.relayId) {
          return yield* new RelayArchiveError({ reason: "invalid" });
        }
        yield* store.sql`INSERT INTO relay_lifecycle (singleton, state, move_nonce)
          VALUES (1, 'inactive', ${header.move?.nonce ?? null})
          ON CONFLICT(singleton) DO UPDATE SET state = 'inactive',
            move_nonce = excluded.move_nonce, archive_digest = NULL, destination_key = NULL`.pipe(
          Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }),
        );
      }),
    );
    yield* Effect.tryPromise({
      try: async () => {
        const authority = NodePath.join(staging, "authority.sqlite");
        if (await exists(authority)) {
          const database = new NodeSqlite.DatabaseSync(authority, { readOnly: true });
          try {
            const check = database.prepare("PRAGMA quick_check").get();
            const table = database
              .prepare(
                "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'relay_origins'",
              )
              .get();
            if (check?.quick_check !== "ok" || table === undefined) throw fail("invalid");
          } finally {
            database.close();
          }
        }
        await syncDirectory(staging);
      },
      catch: archiveError,
    });
    return { home, staging, header, digest } satisfies RelayStagedArchive;
  }).pipe(
    Effect.tapError(() =>
      Effect.promise(() => NodeFSP.rm(staging, { recursive: true, force: true })),
    ),
  );
});

/** Atomically turns a staged archive into the relay home through the activation journal. */
export const activateStaged = Effect.fn("RelayArchive.activate")(function* (
  staged: Pick<RelayStagedArchive, "home" | "staging">,
  cleanup: ReadonlyArray<string> = [],
  /** Called after each committed rename; crash tests stop the process here. */
  afterRename?: () => void,
) {
  yield* Effect.tryPromise({
    try: async () => {
      const targets = homeEntries(staged.home);
      const renames: Array<readonly [string, string]> = [];
      const add = async (name: string, target: string) => {
        const source = NodePath.join(staged.staging, name);
        if (await exists(source)) renames.push([source, target]);
      };
      await add("config", targets.config);
      await add("authority.sqlite", targets.authority);
      await add("relay.sqlite-wal", `${targets.relay}-wal`);
      // The relay database lands last: its presence is the commit point.
      await add("relay.sqlite", targets.relay);
      await activateHome(staged.home, renames, [staged.staging, ...cleanup], afterRename);
    },
    catch: archiveError,
  });
});

/** Disaster recovery: restores any archive inactive until the owner activates it. */
export const restoreArchive = Effect.fn("RelayArchive.restore")(function* (input: {
  readonly archive: string;
  readonly passphrase: string;
  readonly homeDirectory: string;
}) {
  const staged = yield* stageArchive(input);
  // Restoring a move archive could bring up a second live copy of a moved identity.
  if (staged.header.kind === "move") {
    yield* Effect.promise(() => NodeFSP.rm(staged.staging, { recursive: true, force: true }));
    return yield* new RelayArchiveError({ reason: "move-archive" });
  }
  yield* activateStaged(staged);
  return staged.header;
});
