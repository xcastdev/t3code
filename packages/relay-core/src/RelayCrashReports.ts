import {
  SELF_HOSTED_RELAY_CRASH_REPORTS_MAX_ROWS,
  SELF_HOSTED_RELAY_CRASH_REPORTS_MAX_ROWS_PER_DEVICE,
  SELF_HOSTED_RELAY_CRASH_REPORTS_PER_HOUR,
  SELF_HOSTED_RELAY_CRASH_REPORTS_RETENTION_MS,
  SelfHostedRelayCrashReport,
  type SelfHostedRelayCrashReportBatch,
  type SelfHostedRelayCrashReportResult,
} from "@t3tools/contracts/selfHostedRelayCrashReports";
import type { SelfHostedRelayDeviceId } from "@t3tools/contracts/selfHostedRelay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { RelayDiagnostics } from "./RelayDiagnostics.ts";
import { RelayInputError, RelayRuntime } from "./RelayRuntime.ts";
import { RelayStore, storageError } from "./RelayStore.ts";

const hour = 60 * 60 * 1_000;
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(SelfHostedRelayCrashReport));

export class RelayCrashReportRateLimitedError extends Schema.TaggedError<RelayCrashReportRateLimitedError>()(
  "RelayCrashReportRateLimitedError",
  { retryAfterSeconds: Schema.Int },
) {}

type IngestError =
  | Effect.Error<ReturnType<RelayRuntime["Service"]["authorize"]>>
  | RelayInputError
  | RelayCrashReportRateLimitedError;

export class RelayCrashReports extends Context.Service<
  RelayCrashReports,
  {
    /**
     * Stores a device's reports under its own credential, reading `batch` only once the credential
     * may write for `deviceId`. Retried ids are not stored twice and do not count against the
     * device's hourly allowance; storage is pruned on every write.
     */
    readonly ingest: <E>(
      credential: string,
      deviceId: SelfHostedRelayDeviceId,
      batch: Effect.Effect<SelfHostedRelayCrashReportBatch, E>,
    ) => Effect.Effect<SelfHostedRelayCrashReportResult, IngestError | E>;
  }
>()("@t3tools/relay-core/RelayCrashReports") {}

const make = Effect.gen(function* () {
  const { sql } = yield* RelayStore;
  const runtime = yield* RelayRuntime;
  const diagnostics = yield* RelayDiagnostics;

  const ingest = Effect.fn("RelayCrashReports.ingest")(function* <E>(
    credential: string,
    deviceId: SelfHostedRelayDeviceId,
    read: Effect.Effect<SelfHostedRelayCrashReportBatch, E>,
  ) {
    yield* runtime.authorize(credential, [{ kind: "device.manageSelf", deviceId }]);
    const batch = yield* read;
    if (batch.deviceId !== deviceId) return yield* new RelayInputError();
    const accepted = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const ids = batch.reports.map((report) => report.id);
          const stored = new Set(
            (yield* sql<{ report_id: string }>`SELECT report_id FROM relay_crash_reports
              WHERE device_id = ${deviceId} AND report_id IN ${sql.in(ids)}`).map(
              (row) => row.report_id,
            ),
          );
          const fresh = batch.reports.filter(
            (report, index) => !stored.has(report.id) && ids.indexOf(report.id) === index,
          );
          if (fresh.length === 0) return 0;
          const [recent] = yield* sql<{ total: number }>`SELECT count(*) AS total
            FROM relay_crash_reports WHERE device_id = ${deviceId} AND received_at > ${now - hour}`;
          if ((recent?.total ?? 0) + fresh.length > SELF_HOSTED_RELAY_CRASH_REPORTS_PER_HOUR) {
            return yield* new RelayCrashReportRateLimitedError({ retryAfterSeconds: hour / 1_000 });
          }
          for (const report of fresh) {
            // Decoded on the way in, so encoding the same value back cannot fail.
            const json = yield* encodeReport(report).pipe(Effect.orDie);
            yield* sql`INSERT INTO relay_crash_reports (device_id, report_id, received_at, report_json)
              VALUES (${deviceId}, ${report.id}, ${now}, ${json})`;
          }
          yield* sql`DELETE FROM relay_crash_reports
            WHERE received_at <= ${now - SELF_HOSTED_RELAY_CRASH_REPORTS_RETENTION_MS}`;
          yield* sql`DELETE FROM relay_crash_reports WHERE device_id = ${deviceId} AND rowid NOT IN (
            SELECT rowid FROM relay_crash_reports WHERE device_id = ${deviceId}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${SELF_HOSTED_RELAY_CRASH_REPORTS_MAX_ROWS_PER_DEVICE})`;
          yield* sql`DELETE FROM relay_crash_reports WHERE rowid NOT IN (
            SELECT rowid FROM relay_crash_reports ORDER BY received_at DESC, rowid DESC
            LIMIT ${SELF_HOSTED_RELAY_CRASH_REPORTS_MAX_ROWS})`;
          return fresh.length;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
    if (accepted > 0) {
      yield* diagnostics.append({ kind: "crash_report.received", deviceId }).pipe(
        Effect.catchTags({
          RelayStorageError: ({ reason }) =>
            Effect.logWarning("Relay diagnostics unavailable", { reason }),
        }),
      );
    }
    return { version: 1, accepted } satisfies SelfHostedRelayCrashReportResult;
  });

  return RelayCrashReports.of({ ingest });
});

export const layer = Layer.effect(RelayCrashReports, make);
