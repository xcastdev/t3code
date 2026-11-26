import type { EnvironmentId } from "@t3tools/contracts";
import type { SelfHostedRelayDeviceId } from "@t3tools/contracts/selfHostedRelay";
import {
  SELF_HOSTED_RELAY_DIAGNOSTICS_MAX_ROWS,
  SELF_HOSTED_RELAY_DIAGNOSTICS_RETENTION_MS,
  SelfHostedRelayDiagnosticEntry,
  type SelfHostedRelayDiagnosticKind,
  type SelfHostedRelayDiagnosticReason,
  type SelfHostedRelayDiagnostics,
  type SelfHostedRelayDiagnosticsQuery,
} from "@t3tools/contracts/selfHostedRelayNotifications";
import type { SelfHostedRelayPushEvent } from "@t3tools/contracts/selfHostedRelayPush";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { allowsRelayAccess } from "./RelayAccess.ts";
import type { RelayActivityDiagnostic } from "./RelayActivity.ts";
import { RelayRuntime } from "./RelayRuntime.ts";
import { type RelayStorageError, RelayStore, storageError } from "./RelayStore.ts";

/** Redacted by construction: only identifiers and reason codes are accepted. */
export interface RelayDiagnosticInput {
  readonly kind: SelfHostedRelayDiagnosticKind;
  readonly environmentId?: EnvironmentId;
  readonly destinationId?: string;
  readonly reason?: SelfHostedRelayDiagnosticReason;
  readonly deviceId?: SelfHostedRelayDeviceId;
  readonly pushEvent?: SelfHostedRelayPushEvent;
}

type ListError = Effect.Error<ReturnType<RelayRuntime["Service"]["authorize"]>>;

export class RelayDiagnostics extends Context.Service<
  RelayDiagnostics,
  {
    /** Appends one row and prunes history to the retention window and row cap. */
    readonly append: (entry: RelayDiagnosticInput) => Effect.Effect<void, RelayStorageError>;
    /** Newest first, limited to the environments the caller may read status for. */
    readonly list: (
      credential: string,
      query?: SelfHostedRelayDiagnosticsQuery,
    ) => Effect.Effect<SelfHostedRelayDiagnostics, ListError>;
  }
>()("@t3tools/relay-core/RelayDiagnostics") {}

interface DiagnosticRow {
  readonly id: number;
  readonly at: number;
  readonly kind: string;
  readonly environment_id: string | null;
  readonly destination_id: string | null;
  readonly reason: string | null;
  readonly device_id: string | null;
  readonly push_event: string | null;
}

const isEntry = Schema.is(SelfHostedRelayDiagnosticEntry);
const defaultLimit = 200;
// Holding status.read at all; per-row environment checks follow.
const anyStatusRead = {
  kind: "status.read",
  environments: { kind: "selected", environmentIds: [] },
} as const;

const make = Effect.gen(function* () {
  const { sql, relayId } = yield* RelayStore;
  const runtime = yield* RelayRuntime;

  const append = Effect.fn("RelayDiagnostics.append")(function* (entry: RelayDiagnosticInput) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO relay_diagnostics
              (at, kind, environment_id, destination_id, reason, device_id, push_event)
            VALUES (${now}, ${entry.kind}, ${entry.environmentId ?? null},
              ${entry.destinationId ?? null}, ${entry.reason ?? null}, ${entry.deviceId ?? null},
              ${entry.pushEvent ?? null})`;
          yield* sql`DELETE FROM relay_diagnostics
            WHERE at <= ${now - SELF_HOSTED_RELAY_DIAGNOSTICS_RETENTION_MS}`;
          // Row ids only grow, so the newest rows are the highest ids.
          yield* sql`DELETE FROM relay_diagnostics WHERE id <= (
            SELECT max(id) FROM relay_diagnostics) - ${SELF_HOSTED_RELAY_DIAGNOSTICS_MAX_ROWS}`;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
  });

  const list = Effect.fn("RelayDiagnostics.list")(function* (
    credential: string,
    query?: SelfHostedRelayDiagnosticsQuery,
  ) {
    const principal = yield* runtime.authorize(credential, [anyStatusRead]);
    const scope = principal.grant.scope.environments;
    const before = query?.before ?? Number.MAX_SAFE_INTEGER;
    const limit = query?.limit ?? defaultLimit;
    const rows =
      scope.kind === "selected" && scope.environmentIds.length === 0
        ? []
        : yield* (
            scope.kind === "all"
              ? sql<DiagnosticRow>`SELECT * FROM relay_diagnostics WHERE id < ${before}
                  ORDER BY id DESC LIMIT ${limit}`
              : sql<DiagnosticRow>`SELECT * FROM relay_diagnostics WHERE id < ${before}
                  AND environment_id IN ${sql.in(scope.environmentIds)}
                  ORDER BY id DESC LIMIT ${limit}`
          ).pipe(Effect.mapError(storageError));
    const entries = rows.flatMap((row) => {
      const entry = {
        id: row.id,
        at: DateTime.formatIso(DateTime.makeUnsafe(row.at)),
        kind: row.kind,
        ...(row.environment_id === null ? {} : { environmentId: row.environment_id }),
        ...(row.destination_id === null ? {} : { destinationId: row.destination_id }),
        ...(row.reason === null ? {} : { reason: row.reason }),
        ...(row.device_id === null ? {} : { deviceId: row.device_id }),
        ...(row.push_event === null ? {} : { pushEvent: row.push_event }),
      };
      if (!isEntry(entry)) return [];
      const { environmentId } = entry;
      return allowsRelayAccess(
        relayId,
        principal,
        environmentId === undefined
          ? { kind: "status.read" }
          : { kind: "status.read", environmentId },
      )
        ? [entry]
        : [];
    });
    return { version: 1, entries } satisfies SelfHostedRelayDiagnostics;
  });

  return RelayDiagnostics.of({ append, list });
});

export const layer = Layer.effect(RelayDiagnostics, make);

const activitySinkCapacity = 256;
const dropCoalesceMs = 10_000;

/**
 * Bridges `RelayActivity`'s synchronous diagnostics to storage through one writer fiber. A full
 * queue drops the newest fact; repeated drops per environment and reason write once per window.
 */
export const makeActivitySink = Effect.fn("RelayDiagnostics.makeActivitySink")(function* (
  options: { readonly capacity?: number } = {},
) {
  const diagnostics = yield* RelayDiagnostics;
  const clock = yield* Clock.Clock;
  const queue = yield* Queue.dropping<RelayDiagnosticInput>(
    options.capacity ?? activitySinkCapacity,
  );
  const lastDrop = new Map<string, number>();
  yield* Queue.take(queue).pipe(
    Effect.flatMap(diagnostics.append),
    Effect.catchTags({
      RelayStorageError: ({ reason }) =>
        Effect.logWarning("Relay diagnostics unavailable", { reason }),
    }),
    Effect.forever,
    Effect.forkScoped,
  );
  return (diagnostic: RelayActivityDiagnostic): void => {
    const { environmentId } = diagnostic;
    if (diagnostic.kind === "occurrence.dropped" || diagnostic.kind === "change.dropped") {
      const reason = diagnostic.kind === "occurrence.dropped" ? diagnostic.reason : "";
      const key = `${diagnostic.kind}\0${environmentId}\0${reason}`;
      const now = clock.currentTimeMillisUnsafe();
      const last = lastDrop.get(key);
      if (last !== undefined && now - last < dropCoalesceMs) return;
      lastDrop.set(key, now);
    }
    Queue.offerUnsafe(
      queue,
      diagnostic.kind === "occurrence.dropped"
        ? { kind: diagnostic.kind, environmentId, reason: diagnostic.reason }
        : {
            kind:
              diagnostic.kind === "publisher.expired" ? "publisher.lease_expired" : diagnostic.kind,
            environmentId,
          },
    );
  };
});
