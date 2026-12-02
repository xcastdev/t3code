import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import WebhookRelayReceipts from "./Migrations/123_WebhookRelayReceipts.ts";

it.effect("a relay dev database that ran WebhookRelayReceipts as 99 gets main's 99-122", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 98 });
    yield* Migrator.make({})({
      loader: Migrator.fromRecord({ "99_WebhookRelayReceipts": WebhookRelayReceipts }),
    });
    yield* sql`INSERT INTO scheduled_task_webhook_relay_receipts
      (relay_issuer, relay_delivery_id, hook_id, expires_at, result_json)
      VALUES ('self-hosted:relay', 'delivery-1', 'hook', 1, '{"_tag":"not_found"}')`;

    const executed = yield* runMigrations();
    assert.deepStrictEqual(executed[0], [99, "BackgroundRecoveryIndexes"]);
    assert.deepStrictEqual(executed.at(-1), [123, "WebhookRelayReceipts"]);
    const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
    assert.deepStrictEqual(
      history.map((row) => [row.migration_id, row.name]),
      migrationManifest.map(([id, name]) => [id, name]),
    );
    assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_relay_receipts`, 1);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
