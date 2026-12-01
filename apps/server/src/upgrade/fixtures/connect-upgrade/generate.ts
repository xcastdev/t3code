#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot fixture generator.
// Writes a T3 home as the last build with hosted T3 Connect left it. Synthetic values only.
// Run from apps/server: node src/upgrade/fixtures/connect-upgrade/generate.ts
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ScheduledTask, ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { CLOUD_CLI_DESIRED_LINK_SECRET } from "../../../cloud/CliState.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  encodeConfirmedOriginJson,
  encodeEndpointRuntimeConfigJson,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../../../cloud/config.ts";
import { encodeRelayClientEntry } from "../../../cloud/RelayClientLedger.ts";

import { runMigrations } from "../../../persistence/Migrations.ts";
import { runWorkflowFeatureMigrations } from "../../../persistence/WorkflowFeatureMigrations.ts";

const here = import.meta.dirname;
const at = "2026-11-30T12:00:00.000Z";

// Row JSON goes through the task schema, as the service writes it.
const scheduleJson = Schema.encodeUnknownSync(Schema.fromJsonString(ScheduledTask.fields.schedule));
const workspaceJson = Schema.encodeUnknownSync(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const modelJson = Schema.encodeUnknownSync(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTask.fields.schedule);
const decodeWorkspace = Schema.decodeUnknownSync(ScheduledTask.fields.workspaceStrategy);
const decodeModel = Schema.decodeUnknownSync(ScheduledTask.fields.modelSelection);

const seed = Effect.gen(function* () {
  yield* runMigrations();
  yield* runWorkflowFeatureMigrations();
  const sql = yield* SqlClient.SqlClient;
  const task = (id: string, schedule: object, token: string | null) => sql`
    INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
      last_run_status, last_run_error, run_count, webhook_token, webhook_secret
    ) VALUES (
      ${id}, ${id}, 'Review {{body.pull_request.url}}', 1, ${scheduleJson(decodeSchedule(schedule))},
      'project-fixture', NULL, ${workspaceJson(decodeWorkspace({ type: "root" }))},
      ${modelJson(decodeModel({ instanceId: "codex", model: "gpt-5.4" }))},
      'full-access', 'default', 'user', 'web', ${at}, ${at}, NULL, NULL, 'never', NULL, 0,
      ${token}, NULL
    )`;
  // Hosted Connect advertised these hooks at the relay URL in secrets/.
  yield* task(
    "scheduled-task:hosted-hook",
    { type: "webhook", signature: null },
    "hosted-token-0001",
  );
  yield* task(
    "scheduled-task:relay-hook",
    { type: "webhook", signature: null, relayEnabled: true },
    "relay-token-0002",
  );
  yield* task("scheduled-task:nightly", { type: "interval", everyMs: 3_600_000 }, null);
  // A hosted delivery admitted before relay receipts existed, and one with a receipt.
  yield* sql`INSERT INTO scheduled_task_webhook_relay_deliveries (relay_delivery_id, task_id, seen_at)
    VALUES ('hosted-legacy-1', 'scheduled-task:hosted-hook', ${at})`;
  yield* sql`INSERT INTO scheduled_task_webhook_deliveries (
      delivery_id, task_id, received_at, method, query, headers_json, body, body_bytes,
      body_truncated, outcome, signature_verified, missing_fields_json
    ) VALUES (
      'delivery:relay:hosted-legacy-1', 'scheduled-task:hosted-hook', ${at}, 'POST', '', '{}',
      '{}', 2, 0, 'filtered', 0, '[]'
    )`;
  yield* sql`INSERT INTO scheduled_task_webhook_relay_receipts (
      relay_issuer, relay_delivery_id, hook_id, expires_at, result_json, work_delivery_id
    ) VALUES (
      'hosted:https://relay.connect.invalid', 'hosted-receipt-1', 'scheduled-task:hosted-hook',
      4102444800000, '{"_tag":"not_found"}', NULL
    )`;
  yield* sql`INSERT INTO peer_environment_links (
      environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
    ) VALUES (
      'environment-peer-fixture', 'peer-link-00fixture', 'Fixture peer',
      '["https://peer.example.invalid"]', 'auto', ${at}, '2027-11-30T12:00:00.000Z', 0
    )`;
  yield* sql`UPDATE effect_sql_migrations SET created_at = ${at}`;
  yield* sql`UPDATE t3_workflow_v2_migrations SET created_at = ${at}`;
  yield* sql`UPDATE orchestration_v2_projection_metadata SET updated_at = ${at}`;
});

const quote = (value: unknown): string => {
  if (value === null) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
};

/** Schema then rows; FTS shadow tables come back from their CREATE VIRTUAL TABLE. */
function dump(dbPath: string): string {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const objects = db
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, name`,
      )
      .all() as Array<{ type: string; name: string; sql: string }>;
    const virtual = objects
      .filter((object) => /^CREATE VIRTUAL TABLE/i.test(object.sql))
      .map((object) => `${object.name}_`);
    const shadow = (name: string) => virtual.some((prefix) => name.startsWith(prefix));
    const lines = ["PRAGMA foreign_keys=OFF;", "BEGIN;"];
    const tables: Array<string> = [];
    for (const object of objects) {
      if (shadow(object.name)) continue;
      lines.push(`${object.sql};`);
      if (object.type === "table" && !/^CREATE VIRTUAL TABLE/i.test(object.sql)) {
        tables.push(object.name);
      }
    }
    for (const table of tables) {
      // Some tables are WITHOUT ROWID; sorted statements keep the dump stable instead.
      const inserts = db
        .prepare(`SELECT * FROM "${table}"`)
        .all()
        .map((row) => {
          const columns = Object.keys(row);
          return `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(",")}) VALUES (${columns
            .map((column) => quote((row as Record<string, unknown>)[column]))
            .join(",")});`;
        });
      lines.push(...inserts.sort());
    }
    lines.push("COMMIT;");
    return `${lines.join("\n")}\n`;
  } finally {
    db.close();
  }
}

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-connect-fixture-"));
try {
  const dbPath = NodePath.join(directory, "statev2.sqlite");
  await Effect.runPromise(seed.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))));
  NodeFS.writeFileSync(NodePath.join(here, "statev2.sql"), dump(dbPath));
} finally {
  NodeFS.rmSync(directory, { recursive: true, force: true });
}

// Deterministic ed25519 keys in the PEM form CloudLink stores them in.
const keyPair = (seedByte: number) => {
  const privateKey = NodeCrypto.createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.alloc(32, seedByte),
    ]),
    format: "der",
    type: "pkcs8",
  });
  return {
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: NodeCrypto.createPublicKey(privateKey)
      .export({ format: "pem", type: "spki" })
      .toString(),
  };
};
const tunnelConfig = {
  providerKind: "cloudflare_tunnel" as const,
  connectorToken: "fixture-connector-token",
  tunnelName: "t3coderelay-managedendpoint-fixture-0123456789abcdef",
};
const secrets: Record<string, string> = {
  [RELAY_URL_SECRET]: "https://relay.connect.invalid",
  [RELAY_ISSUER_SECRET]: "https://relay.connect.invalid",
  [CLOUD_ENDPOINT_RUNTIME_CONFIG]: await Effect.runPromise(
    encodeEndpointRuntimeConfigJson(tunnelConfig),
  ),
  [CLOUD_ENDPOINT_CONFIRMED_ORIGIN]: await Effect.runPromise(
    encodeConfirmedOriginJson({
      config: tunnelConfig,
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    }),
  ),
  [CLOUD_LINKED_USER_ID]: "user_fixture",
  [CLOUD_CLI_DESIRED_LINK_SECRET]: "managed",
  [CLOUD_MINT_PUBLIC_KEY]: keyPair(1).publicKey,
  [RELAY_ENVIRONMENT_CREDENTIAL_SECRET]: "fixture-credential",
  "cloud-mint-nonce-fixture": "1",
  // Not Connect's: the environment signing key (EnvironmentKeys' JSON pair) and a peer credential stay.
  "cloud-link-ed25519-key-pair": JSON.stringify(keyPair(2)),
  "peer-link-00fixture": "fixture-peer-token",
};
const secretsDir = NodePath.join(here, "secrets");
NodeFS.rmSync(secretsDir, { recursive: true, force: true });
NodeFS.mkdirSync(secretsDir, { recursive: true });
for (const [name, value] of Object.entries(secrets)) {
  NodeFS.writeFileSync(NodePath.join(secretsDir, `${name}.bin`), value);
}
const ledgerDir = NodePath.join(here, "relay-clients");
NodeFS.rmSync(ledgerDir, { recursive: true, force: true });
NodeFS.mkdirSync(ledgerDir, { recursive: true });
const identity = { pid: 4242, startTime: "Mon Nov 30 12:00:00 2026", command: "cloudflared" };
NodeFS.writeFileSync(
  NodePath.join(ledgerDir, "4242.json"),
  await Effect.runPromise(
    encodeRelayClientEntry({ version: 1, client: identity, owner: { ...identity, pid: 4141 } }),
  ),
);
// Settings files are sparse; the decode proves this one is the current format.
NodeFS.writeFileSync(
  NodePath.join(here, "settings.json"),
  `${JSON.stringify(
    {
      externalNotifications: {
        destinations: [
          {
            id: "home",
            name: "Home",
            kind: "home-assistant",
            enabled: true,
            webhookUrl: "https://homeassistant.example.invalid/api/webhook/fixture",
          },
        ],
      },
    },
    null,
    2,
  )}\n`,
);
Schema.decodeSync(Schema.fromJsonString(ServerSettings))(
  NodeFS.readFileSync(NodePath.join(here, "settings.json"), "utf8"),
);
console.log(`Wrote the Connect upgrade fixture to ${here}`);
