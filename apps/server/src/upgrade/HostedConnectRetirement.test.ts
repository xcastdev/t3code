// @effect-diagnostics nodeBuiltinImport:off -- The fixture is a directory of files copied into a temporary X Code home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ServerSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as HostedConnectRetirement from "./HostedConnectRetirement.ts";

const FIXTURE = NodePath.join(import.meta.dirname, "fixtures/connect-upgrade");
const decodeSettings = Schema.decodeUnknownSync(Schema.fromJsonString(ServerSettings));
const RECORD = "hosted-connect-retirement";
/** Starts the service like a server would and reads its state once it has settled. */
const start = () =>
  Effect.gen(function* () {
    const retirement = yield* HostedConnectRetirement.HostedConnectRetirement;
    yield* retirement.settled;
    return yield* retirement.retiredHooks;
  }).pipe(Effect.provide(Layer.fresh(HostedConnectRetirement.layer)));

it.effect("a database from the last Connect build upgrades with its linked rows intact", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-connect-upgrade-"));
  const dbPath = NodePath.join(directory, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(NodeFS.readFileSync(NodePath.join(FIXTURE, "statev2.sql"), "utf8"));
  db.close();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const count = (table: string) =>
      sql<{ readonly n: number }>`SELECT count(*) AS n FROM ${sql(table)}`.pipe(
        Effect.map((rows) => rows[0]?.n),
      );
    assert.equal(yield* count("scheduled_tasks"), 3);
    assert.equal(yield* count("scheduled_task_webhook_relay_receipts"), 0);
    assert.equal(yield* count("scheduled_task_webhook_relay_deliveries"), 1);
    assert.equal(yield* count("scheduled_task_webhook_deliveries"), 1);
    assert.equal(yield* count("peer_environment_links"), 1);
  }).pipe(
    Effect.provide(Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath), NodeServices.layer)),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

const layerHome = Layer.mergeAll(SessionStore.layer, PairingGrantStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-connect-retirement-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const copyFixtureHome = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  NodeFS.cpSync(NodePath.join(FIXTURE, "secrets"), config.secretsDir, { recursive: true });
  NodeFS.cpSync(
    NodePath.join(FIXTURE, "relay-clients"),
    NodePath.join(config.stateDir, "relay-clients"),
    { recursive: true },
  );
  NodeFS.copyFileSync(NodePath.join(FIXTURE, "settings.json"), config.settingsPath);
  return config;
});

it.effect("drains hosted hooks for a day, then removes Connect leftovers once", () =>
  Effect.gen(function* () {
    const config = yield* copyFixtureHome;
    const settings = NodeFS.readFileSync(config.settingsPath, "utf8");
    const ledger = NodePath.join(config.stateDir, "relay-clients");
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const has = (name: string) => secrets.get(name).pipe(Effect.map(Option.isSome));
    const expected = Option.some({
      baseUrl: "https://relay.connect.invalid/v1/hooks/0123456789abcdef",
      closedAt: 0,
    });

    assert.deepEqual(yield* start(), expected);
    assert.isFalse(NodeFS.existsSync(ledger), "the fixture's client is long gone");
    yield* TestClock.adjust("24 hours");
    assert.deepEqual(yield* start(), expected);
    assert.isTrue(yield* has("cloud-relay-url"), "held deliveries still verify");

    yield* TestClock.adjust("1 hour");
    assert.deepEqual(yield* start(), expected);
    for (const name of [
      "cloud-relay-url",
      "cloud-endpoint-runtime-config",
      "cloud-linked-user-id",
      "cloud-mint-ed25519-public-key",
      "cloud-mint-nonce-fixture",
    ]) {
      assert.isFalse(yield* has(name), name);
    }
    assert.isTrue(yield* has("cloud-link-ed25519-key-pair"));
    assert.isTrue(yield* has("peer-link-00fixture"));
    assert.equal(NodeFS.readFileSync(config.settingsPath, "utf8"), settings);
    assert.equal(
      decodeSettings(settings).externalNotifications.destinations[0]?.kind,
      "home-assistant",
    );

    yield* secrets.set(
      "cloud-relay-url",
      new TextEncoder().encode("https://relay.connect.invalid"),
    );
    assert.deepEqual(yield* start(), expected);
    assert.isTrue(yield* has("cloud-relay-url"), "a later start does not purge again");
  }).pipe(Effect.provide(layerHome)),
);

it.effect("revokes the retired T3 Connect's sessions and unused pairing links", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
    const phone = yield* sessions.issue({ subject: "one-time-token" });
    const connect = yield* sessions.issue({ subject: "cloud-connect" });
    const link = yield* pairingLinks.issueOneTimeToken({ subject: "one-time-token" });
    yield* pairingLinks.issueOneTimeToken({ subject: "cloud-connect" });

    yield* start();

    const remaining = (yield* sessions.listActive()).map((session) => session.sessionId);
    assert.include(remaining, phone.sessionId);
    assert.notInclude(remaining, connect.sessionId);
    assert.deepEqual(
      (yield* pairingLinks.listActive()).map((active) => active.id),
      [link.id],
    );
  }).pipe(Effect.provide(layerHome)),
);

it.effect("keeps Connect secrets when the retirement time is implausibly old", () =>
  Effect.gen(function* () {
    yield* copyFixtureHome;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* TestClock.adjust("400 days");
    yield* secrets.set(
      RECORD,
      new TextEncoder().encode('{"version":1,"closedAt":0,"hookBaseUrl":null}'),
    );
    assert.deepEqual(yield* start(), Option.some({ baseUrl: null, closedAt: 0 }));
    assert.isTrue(Option.isSome(yield* secrets.get("cloud-relay-url")));
  }).pipe(Effect.provide(layerHome)),
);

const hostPlatform = HostProcess.Platform.defaultValue();

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const spawnSleep = Effect.acquireRelease(
  Effect.gen(function* () {
    const child = NodeChildProcess.spawn("sleep", ["600"], { stdio: "ignore" });
    const pid = child.pid;
    if (pid === undefined) return yield* Effect.die("spawn failed");
    const exited = yield* Deferred.make<void>();
    child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
    return {
      pid,
      kill: Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
    };
  }),
  ({ kill }) => kill,
);

/** The identity the Connect build recorded: /proc start ticks on Linux, `ps` lstart on macOS. */
const identity = (pid: number) => {
  if (hostPlatform === "linux") {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const startTime = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/)[19]!;
    return { pid, startTime, command: "sleep 600" };
  }
  const startTime = NodeChildProcess.execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    encoding: "utf8",
  }).trim();
  return { pid, startTime, command: "sleep 600" };
};

it.live.skipIf(hostPlatform !== "linux" && hostPlatform !== "darwin")(
  "stops tunnel clients a crashed Connect server left running, and only those",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const ledger = NodePath.join(config.stateDir, "relay-clients");
      NodeFS.mkdirSync(ledger, { recursive: true });
      const record = (client: ReturnType<typeof identity>, owner: ReturnType<typeof identity>) =>
        NodeFS.writeFileSync(
          NodePath.join(ledger, `${client.pid}.json`),
          JSON.stringify({ version: 1, client, owner }),
        );
      const deadOwner = yield* spawnSleep;
      const liveOwner = yield* spawnSleep;
      const orphan = yield* spawnSleep;
      const adopted = yield* spawnSleep;
      const unrelated = yield* spawnSleep;
      record(identity(orphan.pid), identity(deadOwner.pid));
      record(identity(adopted.pid), identity(liveOwner.pid));
      // The recorded client exited and its pid now belongs to another process.
      record({ ...identity(unrelated.pid), startTime: "0" }, identity(deadOwner.pid));
      yield* deadOwner.kill;

      yield* start();
      assert.isFalse(isAlive(orphan.pid));
      assert.isTrue(isAlive(adopted.pid), "its server still runs");
      assert.isTrue(isAlive(unrelated.pid), "a recycled pid is never signalled");
      assert.deepEqual(NodeFS.readdirSync(ledger), [`${adopted.pid}.json`]);

      yield* liveOwner.kill;
      yield* start();
      assert.isFalse(isAlive(adopted.pid));
      assert.isFalse(NodeFS.existsSync(ledger));
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
);
