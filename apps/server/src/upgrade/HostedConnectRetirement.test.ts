// @effect-diagnostics nodeBuiltinImport:off -- The fixture is a directory of files copied into a temporary T3 home.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as HostedConnectRetirement from "./HostedConnectRetirement.ts";

const FIXTURE = NodePath.join(import.meta.dirname, "fixtures/connect-upgrade");
const decodeSettings = Schema.decodeUnknownSync(Schema.fromJsonString(ServerSettings));
const RECORD = "hosted-connect-retirement";
/** Starts the service like a server would and reads its state once it has settled. */
const start = (hostedConnectRemoved: boolean) =>
  Effect.gen(function* () {
    const retirement = yield* HostedConnectRetirement.HostedConnectRetirement;
    yield* retirement.settled;
    return yield* retirement.retiredHooks;
  }).pipe(Effect.provide(Layer.fresh(HostedConnectRetirement.layer({ hostedConnectRemoved }))));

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
    assert.equal(yield* count("scheduled_task_webhook_relay_receipts"), 1);
    assert.equal(yield* count("scheduled_task_webhook_relay_deliveries"), 1);
    assert.equal(yield* count("scheduled_task_webhook_deliveries"), 1);
    assert.equal(yield* count("peer_environment_links"), 1);
  }).pipe(
    Effect.provide(Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath), NodeServices.layer)),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

const layerHome = ServerSecretStore.layer.pipe(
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

it.effect("drains hosted hooks for a day, then removes Connect secrets once", () =>
  Effect.gen(function* () {
    const config = yield* copyFixtureHome;
    const settings = NodeFS.readFileSync(config.settingsPath, "utf8");
    const ledger = NodeFS.readdirSync(NodePath.join(config.stateDir, "relay-clients"));
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const has = (name: string) => secrets.get(name).pipe(Effect.map(Option.isSome));
    const expected = Option.some({
      baseUrl: "https://relay.connect.invalid/v1/hooks/0123456789abcdef",
      closedAt: 0,
    });

    assert.deepEqual(yield* start(true), expected);
    yield* TestClock.adjust("24 hours");
    assert.deepEqual(yield* start(true), expected);
    assert.isTrue(yield* has("cloud-relay-url"), "held deliveries still verify");

    yield* TestClock.adjust("1 hour");
    assert.deepEqual(yield* start(true), expected);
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
    assert.deepEqual(NodeFS.readdirSync(NodePath.join(config.stateDir, "relay-clients")), ledger);
    assert.equal(NodeFS.readFileSync(config.settingsPath, "utf8"), settings);
    assert.equal(
      decodeSettings(settings).externalNotifications.destinations[0]?.kind,
      "home-assistant",
    );

    yield* secrets.set(
      "cloud-relay-url",
      new TextEncoder().encode("https://relay.connect.invalid"),
    );
    assert.deepEqual(yield* start(true), expected);
    assert.isTrue(yield* has("cloud-relay-url"), "a later start does not purge again");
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
    assert.deepEqual(yield* start(true), Option.some({ baseUrl: null, closedAt: 0 }));
    assert.isTrue(Option.isSome(yield* secrets.get("cloud-relay-url")));
  }).pipe(Effect.provide(layerHome)),
);

it.effect("a build with Connect stamps nothing and drops an unused retirement record", () =>
  Effect.gen(function* () {
    yield* copyFixtureHome;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    assert.deepEqual(yield* start(false), Option.none());
    assert.isTrue(Option.isNone(yield* secrets.get(RECORD)));

    const unused = new TextEncoder().encode('{"version":1,"closedAt":0,"hookBaseUrl":null}');
    yield* secrets.set(RECORD, unused);
    assert.deepEqual(yield* start(false), Option.none());
    assert.isTrue(Option.isNone(yield* secrets.get(RECORD)));
    assert.isTrue(Option.isSome(yield* secrets.get("cloud-relay-url")));

    const purged = new TextEncoder().encode(
      '{"version":1,"closedAt":0,"hookBaseUrl":null,"purgedAt":1}',
    );
    yield* secrets.set(RECORD, purged);
    yield* start(false);
    assert.isTrue(Option.isSome(yield* secrets.get(RECORD)), "a finished purge stays recorded");
  }).pipe(Effect.provide(layerHome)),
);
