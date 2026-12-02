import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

// Self-hosted relay dev builds recorded WebhookRelayReceipts as 99, which main now owns.
const isBranchReceiptsRow = (row: MigrationRow) =>
  row.id === 99 && row.name === "WebhookRelayReceipts";

/** The history as startup's receipts reconciliation leaves it. */
export const reconciledWebhookRelayReceiptsHistory = (history: ReadonlyArray<MigrationRow>) =>
  history.filter((row) => !isBranchReceiptsRow(row));

/** Forgets the dev-build row so main's 99-122 run; 123 then finds its schema in place. */
export const reconcileWebhookRelayReceiptsMigration = Effect.fn(
  "reconcileWebhookRelayReceiptsMigration",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  yield* sql`
    DELETE FROM effect_sql_migrations WHERE migration_id = 99 AND name = 'WebhookRelayReceipts'
  `;
});
