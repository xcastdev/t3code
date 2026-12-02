// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate the local SQLite identity with the Node CSPRNG.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Check file links and sync opened directory descriptors.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path handling stays within the Node SQLite filesystem boundary.
import * as NodePath from "node:path";

import { SelfHostedRelayId } from "@t3tools/contracts/selfHostedRelay";
import type { SelfHostedRelayLifecycleState } from "@t3tools/contracts/selfHostedRelayBackup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { AuthorizationError, isSqlError, SqlError } from "effect/sql/SqlError";

export class RelayStorageError extends Schema.TaggedError<RelayStorageError>()(
  "RelayStorageError",
  {
    reason: Schema.Literals([
      "ownership-conflict",
      "invalid-state",
      "unsupported-version",
      "io",
      // A move froze this relay: reads work, writes wait for the destination or an abort.
      "moving",
      // A finalized move handed this identity to another installation.
      "moved",
      // A disaster recovery restore waits for `t3 relay recovery activate`.
      "recovery-pending",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Relay storage is unavailable (${this.reason}).`;
  }
}

const isStorageError = Schema.is(RelayStorageError);

const applicationId = 0x5433524c;
const schemaVersion = 8;

const identityRow = Schema.Struct({
  relayId: SelfHostedRelayId,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const decodeIdentity = Schema.decodeUnknownEffect(identityRow);

const migration = [
  `CREATE TABLE relay_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    relay_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 0)
  ) STRICT`,
  `CREATE TABLE relay_grants (
    grant_id TEXT PRIMARY KEY NOT NULL,
    parent_grant_id TEXT REFERENCES relay_grants (grant_id),
    generation INTEGER NOT NULL CHECK (generation > 0),
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('operator', 'client', 'device', 'publisher')),
    subject_id TEXT,
    grant_json TEXT NOT NULL,
    pairing_hash TEXT UNIQUE,
    expires_at INTEGER,
    session_hash TEXT UNIQUE,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
    CHECK ((pairing_hash IS NULL) = (expires_at IS NULL)),
    CHECK ((subject_kind IN ('publisher', 'device')) = (subject_id IS NOT NULL)),
    CHECK (session_hash IS NOT NULL OR pairing_hash IS NOT NULL OR revoked = 1),
    CHECK (parent_grant_id IS NOT NULL OR (subject_kind = 'operator' AND pairing_hash IS NULL))
  ) STRICT`,
  "CREATE INDEX relay_grants_by_parent ON relay_grants (parent_grant_id)",
  "CREATE INDEX relay_grants_by_subject ON relay_grants (subject_kind, subject_id, generation)",
  `CREATE TABLE relay_environments (
    environment_id TEXT PRIMARY KEY NOT NULL,
    record_json TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE relay_devices (
    device_id TEXT PRIMARY KEY NOT NULL,
    registration_json TEXT,
    entitlement_json TEXT
  ) STRICT`,
] as const;

const deviceBindingMigration = [
  "ALTER TABLE relay_devices ADD COLUMN binding_grant_id TEXT REFERENCES relay_grants (grant_id)",
  `INSERT INTO relay_devices (device_id, binding_grant_id)
    SELECT child.subject_id, MIN(child.grant_id)
    FROM relay_grants child JOIN relay_grants issuer ON child.parent_grant_id = issuer.grant_id
    WHERE child.subject_kind = 'device' AND child.revoked = 0 AND child.session_hash IS NOT NULL
      AND issuer.subject_kind = 'operator'
    GROUP BY child.subject_id HAVING COUNT(DISTINCT issuer.grant_id) = 1
    ON CONFLICT(device_id) DO UPDATE SET binding_grant_id = excluded.binding_grant_id`,
  `INSERT INTO relay_devices (device_id, binding_grant_id)
    SELECT child.subject_id, owner.grant_id
    FROM relay_grants child JOIN relay_grants issuer ON child.parent_grant_id = issuer.grant_id
    JOIN relay_grants owner ON owner.parent_grant_id IS NULL AND owner.generation = child.generation
    WHERE child.subject_kind = 'device' AND child.revoked = 0 AND child.session_hash IS NOT NULL
      AND issuer.subject_kind = 'operator'
    GROUP BY child.subject_id HAVING COUNT(DISTINCT issuer.grant_id) > 1
    ON CONFLICT(device_id) DO UPDATE SET binding_grant_id = excluded.binding_grant_id`,
  `WITH RECURSIVE ambiguous(grant_id) AS (
    SELECT child.grant_id FROM relay_grants child
    JOIN relay_devices device ON child.subject_kind = 'device' AND child.subject_id = device.device_id
    JOIN relay_grants binding ON binding.grant_id = device.binding_grant_id
    WHERE binding.subject_kind = 'operator' AND binding.parent_grant_id IS NULL
    UNION
    SELECT child.grant_id FROM relay_grants child JOIN ambiguous parent ON child.parent_grant_id = parent.grant_id
  ) UPDATE relay_grants SET revoked = 1, pairing_hash = NULL, expires_at = NULL, session_hash = NULL
    WHERE grant_id IN (SELECT grant_id FROM ambiguous)`,
] as const;

const hookPolicyMigration = [
  `CREATE TABLE relay_hook_policies (
    environment_id TEXT NOT NULL REFERENCES relay_environments(environment_id) ON DELETE CASCADE,
    hook_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    revision TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    hold_enabled INTEGER NOT NULL CHECK (hold_enabled IN (0, 1)),
    PRIMARY KEY (environment_id, hook_id)
  ) STRICT`,
] as const;

const notificationMigration = [
  `CREATE TABLE relay_external_destinations (
    destination_id TEXT PRIMARY KEY NOT NULL,
    record_json TEXT NOT NULL,
    webhook_url TEXT NOT NULL,
    signing_key TEXT
  ) STRICT`,
  `CREATE TABLE relay_notification_receipts (
    environment_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL,
    destination_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('delivered', 'failed', 'uncertain')),
    claimed_at INTEGER NOT NULL,
    PRIMARY KEY (environment_id, occurrence_id, destination_id)
  ) STRICT`,
  "CREATE INDEX relay_notification_receipts_by_age ON relay_notification_receipts (claimed_at)",
  // Kinds are validated on read so new diagnostics kinds need no migration.
  `CREATE TABLE relay_diagnostics (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    environment_id TEXT,
    destination_id TEXT,
    reason TEXT
  ) STRICT`,
  "CREATE INDEX relay_diagnostics_by_age ON relay_diagnostics (at)",
  "CREATE INDEX relay_diagnostics_by_environment ON relay_diagnostics (environment_id, id)",
] as const;

const pushMigration = [
  // Tokens stay out of registration JSON so reads can expose presence only.
  `CREATE TABLE relay_device_push (
    device_id TEXT PRIMARY KEY NOT NULL REFERENCES relay_devices (device_id) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
    bundle_id TEXT,
    aps_environment TEXT CHECK (aps_environment IN ('sandbox', 'production')),
    app_id TEXT,
    details_json TEXT NOT NULL,
    alert_token TEXT,
    push_to_start_token TEXT,
    fcm_token TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  "CREATE UNIQUE INDEX relay_device_push_alert_token ON relay_device_push (alert_token) WHERE alert_token IS NOT NULL",
  "CREATE UNIQUE INDEX relay_device_push_start_token ON relay_device_push (push_to_start_token) WHERE push_to_start_token IS NOT NULL",
  "CREATE UNIQUE INDEX relay_device_push_fcm_token ON relay_device_push (fcm_token) WHERE fcm_token IS NOT NULL",
  // No foreign key: a revoked device's activity still needs its contentless end.
  `CREATE TABLE relay_push_activities (
    generation_id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    aps_environment TEXT NOT NULL CHECK (aps_environment IN ('sandbox', 'production')),
    status TEXT NOT NULL CHECK (status IN ('starting', 'active', 'retiring')),
    activity_id TEXT,
    update_token TEXT,
    started_at INTEGER NOT NULL,
    retire_until INTEGER,
    CHECK ((status = 'retiring') = (retire_until IS NOT NULL))
  ) STRICT`,
  "CREATE INDEX relay_push_activities_by_device ON relay_push_activities (device_id)",
  // An Android ongoing card the relay showed; kept past revocation so it can be cleared.
  `CREATE TABLE relay_push_android_cards (
    device_id TEXT PRIMARY KEY NOT NULL,
    app_id TEXT NOT NULL,
    fcm_token TEXT NOT NULL,
    shown_at INTEGER NOT NULL
  ) STRICT`,
  "ALTER TABLE relay_diagnostics ADD COLUMN device_id TEXT",
  "ALTER TABLE relay_diagnostics ADD COLUMN push_event TEXT",
] as const;

const lifecycleMigration = [
  `CREATE TABLE relay_lifecycle (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    state TEXT NOT NULL CHECK (state IN ('frozen', 'finalized', 'aborted', 'arrived', 'inactive')),
    move_nonce TEXT,
    archive_digest TEXT,
    destination_key TEXT,
    CHECK ((state = 'finalized') = (destination_key IS NOT NULL)),
    CHECK (state <> 'finalized' OR archive_digest IS NOT NULL),
    CHECK (state NOT IN ('frozen', 'finalized', 'aborted', 'arrived') OR move_nonce IS NOT NULL)
  ) STRICT`,
] as const;

// No foreign key: a report outlives its device until pruned, and arrives before registration.
const crashReportMigration = [
  `CREATE TABLE relay_crash_reports (
    device_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    report_json TEXT NOT NULL,
    PRIMARY KEY (device_id, report_id)
  ) STRICT`,
  "CREATE INDEX relay_crash_reports_by_age ON relay_crash_reports (received_at)",
  "CREATE INDEX relay_crash_reports_by_device ON relay_crash_reports (device_id, received_at)",
] as const;

interface RelayLifecycle {
  readonly state: SelfHostedRelayLifecycleState;
  readonly moveNonce: string | null;
  readonly archiveDigest: string | null;
  readonly destinationKey: string | null;
}

const freezeMessage = "relay-moving";

const dropFreeze = Effect.fn("RelayStore.dropFreeze")(function* (sql: SqlClient.SqlClient) {
  const triggers = yield* sql<{ name: string }>`
    SELECT name FROM sqlite_temp_schema WHERE type = 'trigger' AND name LIKE 'relay_freeze_%'
  `;
  for (const { name } of triggers) {
    if (!/^[a-z_]+$/u.test(name)) return yield* new RelayStorageError({ reason: "invalid-state" });
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS temp.${name}`);
  }
});

// Temp triggers live on this connection only, so snapshots and other processes never see them.
const installFreeze = Effect.fn("RelayStore.installFreeze")(function* (sql: SqlClient.SqlClient) {
  const tables = yield* sql<{ name: string }>`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'relay_lifecycle'
  `;
  for (const { name } of tables) {
    if (!/^[a-z_]+$/u.test(name)) return yield* new RelayStorageError({ reason: "invalid-state" });
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      yield* sql.unsafe(
        `CREATE TEMP TRIGGER IF NOT EXISTS relay_freeze_${name}_${operation.toLowerCase()}
          BEFORE ${operation} ON main.${name}
          BEGIN SELECT RAISE(ABORT, '${freezeMessage}'); END`,
      );
    }
  }
});

const writerSettings = {
  journalMode: "wal",
  synchronous: 2,
  fullfsync: true,
  checkpointFullfsync: true,
} as const;

export class RelayStore extends Context.Service<
  RelayStore,
  {
    readonly sql: SqlClient.SqlClient;
    readonly relayId: SelfHostedRelayId;
    readonly schemaVersion: typeof schemaVersion;
    readonly writerSettings: typeof writerSettings;
    /** The resolved relay home. */
    readonly homeDirectory: string;
    readonly lifecycle: Effect.Effect<RelayLifecycle | null, RelayStorageError>;
    /** True once a move froze this relay; every write to the relay database then fails. */
    readonly isFrozen: Effect.Effect<boolean>;
    /** Durably records the move marker and freezes every writer in one transaction. */
    readonly freeze: (moveNonce: string) => Effect.Effect<void, RelayStorageError>;
    /** Re-covers tables created after the freeze; writers that create tables call it. */
    readonly ensureFrozen: Effect.Effect<void, RelayStorageError>;
    /** Runs `body` and lifts the freeze in one transaction. */
    readonly thaw: <A, E, R>(
      body: Effect.Effect<A, E | SqlError, R>,
    ) => Effect.Effect<A, E | RelayStorageError, R>;
  }
>()("@t3tools/relay-core/RelayStore") {}

const isMissing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

export const syncDirectory = async (directory: string) => {
  // Windows does not expose directory descriptors through Node's filesystem API.
  if (HostProcess.Platform.defaultValue() === "win32") return;
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/** Creates an owner-only directory and syncs every directory entry it added, parents included. */
export const makeDirectorySynced = async (directory: string) => {
  const target = NodePath.resolve(directory);
  const first = await NodeFSP.mkdir(target, { recursive: true, mode: 0o700 });
  if (first === undefined) return;
  let current = target;
  const created = [current];
  while (current !== first) {
    current = NodePath.dirname(current);
    created.push(current);
  }
  for (const path of created) await syncDirectory(NodePath.dirname(path));
  await syncDirectory(target);
};

const activationJournal = (home: string) => NodePath.join(home, ".activating");
const stagingPrefix = ".staging-";

/**
 * Completes the renames of a journaled restore or move activation. Every staged file was
 * authenticated, schema-checked and synced before the journal was written, so finishing is safe.
 */
export const completeActivation = async (home: string, afterRename?: () => void) => {
  const journal = activationJournal(home);
  const text = await NodeFSP.readFile(journal, "utf8").catch((cause: unknown) => {
    if (isMissing(cause)) return undefined;
    throw cause;
  });
  if (text === undefined) return false;
  const parsed: unknown = JSON.parse(text);
  if (
    !Predicate.isObject(parsed) ||
    !("renames" in parsed) ||
    !("cleanup" in parsed) ||
    !Array.isArray(parsed.renames) ||
    !Array.isArray(parsed.cleanup)
  ) {
    throw new RelayStorageError({ reason: "invalid-state" });
  }
  for (const entry of parsed.renames as ReadonlyArray<unknown>) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
      throw new RelayStorageError({ reason: "invalid-state" });
    }
    const [from, to] = entry as [string, string];
    const source = await NodeFSP.lstat(from).catch((cause: unknown) => {
      if (isMissing(cause)) return undefined;
      throw cause;
    });
    if (source === undefined) continue;
    await makeDirectorySynced(NodePath.dirname(to));
    await NodeFSP.rename(from, to);
    await syncDirectory(NodePath.dirname(to));
    await syncDirectory(NodePath.dirname(from));
    afterRename?.();
  }
  for (const path of parsed.cleanup as ReadonlyArray<unknown>) {
    if (typeof path !== "string") throw new RelayStorageError({ reason: "invalid-state" });
    await NodeFSP.rm(path, { recursive: true, force: true });
  }
  await NodeFSP.rm(journal);
  await syncDirectory(home);
  return true;
};

/** Journals then performs the renames that make a staged restore the live relay home. */
export const activateHome = async (
  home: string,
  renames: ReadonlyArray<readonly [string, string]>,
  cleanup: ReadonlyArray<string>,
  afterRename?: () => void,
) => {
  const journal = activationJournal(home);
  const pending = `${journal}.tmp`;
  const handle = await NodeFSP.open(pending, "w", 0o600);
  try {
    await handle.writeFile(JSON.stringify({ version: 1, renames, cleanup }));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await NodeFSP.rename(pending, journal);
  await syncDirectory(home);
  await completeActivation(home, afterRename);
};

const prepareHome = Effect.fn("RelayStore.prepareHome")(function* (directory: string) {
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: async () => {
      const firstCreated = await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
      const home = await NodeFSP.realpath(directory);
      const { mode } = await NodeFSP.stat(home);
      const enforceUnixModes = platform !== "win32";
      if (enforceUnixModes && (mode & 0o077) !== 0) {
        throw new RelayStorageError({ reason: "invalid-state" });
      }

      await completeActivation(home);
      // An export interrupted by a crash leaves a plaintext snapshot behind.
      for (const name of await NodeFSP.readdir(home)) {
        if (name.startsWith(".export-")) {
          await NodeFSP.rm(NodePath.join(home, name), { recursive: true, force: true });
        }
      }
      const filename = NodePath.join(home, "relay.sqlite");
      // A staged restore or move must activate before this home can start a new relay.
      if (
        !(await NodeFSP.lstat(filename).catch(() => undefined)) &&
        (await NodeFSP.readdir(home)).some((name) => name.startsWith(stagingPrefix))
      ) {
        throw new RelayStorageError({ reason: "invalid-state" });
      }
      let created = false;
      try {
        const handle = await NodeFSP.open(filename, "wx", 0o600);
        await handle.close();
        created = true;
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
      }
      for (const path of [filename, `${filename}-wal`, `${filename}-shm`, `${filename}-journal`]) {
        const stat = await NodeFSP.lstat(path).catch((cause: unknown) => {
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
            return undefined;
          throw cause;
        });
        if (
          stat &&
          (!stat.isFile() || stat.nlink !== 1 || (enforceUnixModes && (stat.mode & 0o077) !== 0))
        ) {
          throw new RelayStorageError({ reason: "invalid-state" });
        }
      }
      return { filename, home, firstCreated, created };
    },
    catch: (cause) =>
      isStorageError(cause) ? cause : new RelayStorageError({ reason: "io", cause }),
  });
});

const flushHome = Effect.fn("RelayStore.flushHome")(function* (
  home: string,
  firstCreated: string | undefined,
) {
  if ((yield* HostProcess.Platform) === "win32") return;
  yield* Effect.tryPromise({
    try: async () => {
      const last = firstCreated
        ? await NodeFSP.realpath(NodePath.dirname(NodePath.resolve(firstCreated)))
        : home;
      let directory = home;
      while (true) {
        const handle = await NodeFSP.open(directory, "r");
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        const parent = NodePath.dirname(directory);
        if (directory === last || parent === directory) return;
        directory = parent;
      }
    },
    catch: (cause) => new RelayStorageError({ reason: "io", cause }),
  });
});

export const storageError = (cause: SqlError) => {
  const underlying = cause.reason.cause;
  if (Predicate.hasProperty(underlying, "message") && underlying.message === freezeMessage) {
    return new RelayStorageError({ reason: "moving" });
  }
  switch (cause.reason._tag) {
    case "LockTimeoutError":
      return new RelayStorageError({ reason: "ownership-conflict", cause });
    default:
      return new RelayStorageError({ reason: "io", cause });
  }
};

const initialize = Effect.fn("RelayStore.initialize")(function* (created: boolean, home: string) {
  const sql = yield* SqlClient.SqlClient;

  // Exclusive WAL mode holds SQLite's OS lock on the database until this connection closes.
  const [locking] = yield* sql<{ locking_mode: string }>`PRAGMA locking_mode = EXCLUSIVE`;
  const [id] = yield* sql<{ application_id: number }>`PRAGMA application_id`;
  const [version] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
  if (locking?.locking_mode !== "exclusive") {
    return yield* new RelayStorageError({ reason: "io" });
  }
  if (version && version.user_version > schemaVersion && id?.application_id === applicationId) {
    return yield* new RelayStorageError({ reason: "unsupported-version" });
  }
  if (
    created
      ? id?.application_id !== 0 || version?.user_version !== 0
      : id?.application_id !== applicationId ||
        (version?.user_version !== 1 &&
          version?.user_version !== 2 &&
          version?.user_version !== 3 &&
          version?.user_version !== 4 &&
          version?.user_version !== 5 &&
          version?.user_version !== 6 &&
          version?.user_version !== 7 &&
          version?.user_version !== schemaVersion)
  ) {
    return yield* new RelayStorageError({ reason: "invalid-state" });
  }

  const [journal] = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = FULL`;
  yield* sql`PRAGMA fullfsync = ON`;
  yield* sql`PRAGMA checkpoint_fullfsync = ON`;
  yield* sql`PRAGMA foreign_keys = ON`;
  const [sync] = yield* sql<{ synchronous: number }>`PRAGMA synchronous`;
  const [flush] = yield* sql<{ fullfsync: number }>`PRAGMA fullfsync`;
  const [checkpoint] = yield* sql<{ checkpoint_fullfsync: number }>`PRAGMA checkpoint_fullfsync`;
  const [foreignKeys] = yield* sql<{ foreign_keys: number }>`PRAGMA foreign_keys`;
  if (
    journal?.journal_mode !== writerSettings.journalMode ||
    sync?.synchronous !== writerSettings.synchronous ||
    flush?.fullfsync !== 1 ||
    checkpoint?.checkpoint_fullfsync !== 1 ||
    foreignKeys?.foreign_keys !== 1
  ) {
    return yield* new RelayStorageError({ reason: "io" });
  }

  const identity = yield* sql.withTransaction(
    Effect.gen(function* () {
      if (created) {
        for (const statement of migration) yield* sql.unsafe(statement);
        yield* sql.unsafe(`PRAGMA application_id = ${applicationId}`);
        const relayId = SelfHostedRelayId.make(NodeCrypto.randomUUID());
        yield* sql`INSERT INTO relay_identity (singleton, relay_id, generation) VALUES (1, ${relayId}, 0)`;
      }
      if (created || version?.user_version === 1) {
        for (const statement of deviceBindingMigration) yield* sql.unsafe(statement);
      }
      if (created || version!.user_version < 3) {
        for (const statement of hookPolicyMigration) yield* sql.unsafe(statement);
      }
      if (!created && version?.user_version === 3) {
        const columns = yield* sql<{ name: string }>`PRAGMA table_info(relay_hook_policies)`;
        if (!columns.some((column) => column.name === "revision")) {
          yield* sql`ALTER TABLE relay_hook_policies ADD COLUMN revision TEXT NOT NULL DEFAULT ''`;
          const targets = yield* sql<{
            environment_id: string;
            hook_id: string;
          }>`SELECT environment_id, hook_id FROM relay_hook_policies`;
          for (const target of targets) {
            yield* sql`UPDATE relay_hook_policies SET revision = ${NodeCrypto.randomUUID()}
              WHERE environment_id = ${target.environment_id} AND hook_id = ${target.hook_id}`;
          }
        }
      }
      if (created || version!.user_version < 5) {
        for (const statement of notificationMigration) yield* sql.unsafe(statement);
      }
      if (created || version!.user_version < 6) {
        for (const statement of pushMigration) yield* sql.unsafe(statement);
      }
      if (created || version!.user_version < 7) {
        for (const statement of lifecycleMigration) yield* sql.unsafe(statement);
        const [parked] = yield* sql`
          SELECT 1 FROM pragma_table_info('relay_hook_policies') WHERE name = 'parked'
        `;
        // Parked: a recovery re-bound the policy disabled; its held deliveries wait for it.
        if (!parked) {
          yield* sql`ALTER TABLE relay_hook_policies
            ADD COLUMN parked INTEGER NOT NULL DEFAULT 0 CHECK (parked IN (0, 1))`;
        }
      }
      if (created || version!.user_version < 8) {
        for (const statement of crashReportMigration) yield* sql.unsafe(statement);
      }
      if (created || version!.user_version < schemaVersion) {
        yield* sql.unsafe(`PRAGMA user_version = ${schemaVersion}`);
      }
      const [checked] = yield* sql<{ quick_check: string }>`PRAGMA quick_check`;
      const invalidReferences = yield* sql`PRAGMA foreign_key_check`;
      const rows = yield* sql`SELECT relay_id AS relayId, generation FROM relay_identity`;
      if (checked?.quick_check !== "ok" || invalidReferences.length > 0 || rows.length !== 1) {
        return yield* new RelayStorageError({ reason: "invalid-state" });
      }
      return yield* decodeIdentity(rows[0]).pipe(
        Effect.mapError((cause) => new RelayStorageError({ reason: "invalid-state", cause })),
      );
    }),
  );
  const readLifecycle = sql<{
    state: SelfHostedRelayLifecycleState;
    move_nonce: string | null;
    archive_digest: string | null;
    destination_key: string | null;
  }>`SELECT state, move_nonce, archive_digest, destination_key FROM relay_lifecycle`.pipe(
    Effect.map(([row]): RelayLifecycle | null =>
      row
        ? {
            state: row.state,
            moveNonce: row.move_nonce,
            archiveDigest: row.archive_digest,
            destinationKey: row.destination_key,
          }
        : null,
    ),
  );
  const initial = yield* readLifecycle;
  let frozen = initial?.state === "frozen" || initial?.state === "finalized";
  if (frozen) yield* sql.withTransaction(installFreeze(sql));
  const freeze = Effect.fn("RelayStore.freeze")(function* (moveNonce: string) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readLifecycle;
          if (current?.state === "frozen" || current?.state === "finalized") {
            return yield* new RelayStorageError({ reason: "moving" });
          }
          if (current?.state === "inactive") {
            return yield* new RelayStorageError({ reason: "recovery-pending" });
          }
          yield* sql`INSERT INTO relay_lifecycle (singleton, state, move_nonce)
            VALUES (1, 'frozen', ${moveNonce})
            ON CONFLICT(singleton) DO UPDATE SET state = 'frozen', move_nonce = excluded.move_nonce,
              archive_digest = NULL, destination_key = NULL`;
          yield* installFreeze(sql);
        }),
      )
      .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
    frozen = true;
  });
  // Raw reservations cannot share the runtime's lock order; consumers use scoped transactions.
  const sharedSql = Object.assign(sql, {
    reserve: Effect.fail(
      new SqlError({
        reason: new AuthorizationError({
          cause: undefined,
          message: "Relay storage requires scoped transactions.",
        }),
      }),
    ),
  });
  return RelayStore.of({
    sql: sharedSql,
    relayId: identity.relayId,
    schemaVersion,
    writerSettings,
    homeDirectory: home,
    lifecycle: readLifecycle.pipe(
      Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }),
    ),
    isFrozen: Effect.sync(() => frozen),
    freeze,
    ensureFrozen: Effect.suspend(() =>
      frozen ? sql.withTransaction(installFreeze(sql)) : Effect.void,
    ).pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) })),
    thaw: Effect.fn("RelayStore.thaw")(function* <A, E, R>(
      body: Effect.Effect<A, E | SqlError, R>,
    ) {
      const result = yield* sql
        .withTransaction(Effect.tap(body, () => dropFreeze(sql)))
        .pipe(Effect.mapError((error) => (isSqlError(error) ? storageError(error) : error)));
      frozen = false;
      return result;
    }),
  });
});

export const layer = (directory: string) =>
  Layer.effect(
    RelayStore,
    Effect.gen(function* () {
      const { filename, home, firstCreated, created } = yield* prepareHome(directory);
      const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
      const store = yield* initialize(created, home).pipe(Effect.provideContext(context));
      yield* flushHome(home, firstCreated);
      return store;
    }).pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) })),
  );
