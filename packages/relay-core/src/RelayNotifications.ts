// @effect-diagnostics-next-line nodeBuiltinImport:off -- Sample test occurrences take a CSPRNG id like other relay identifiers.
import * as NodeCrypto from "node:crypto";

import {
  DEFAULT_EXTERNAL_NOTIFICATION_EVENTS,
  type EnvironmentId,
  type ExternalNotificationDestination,
  type ExternalNotificationEvent,
  ExternalNotificationEventType,
  type ExternalNotificationTestEvent,
  type ExternalNotificationTestResult,
  SECRET_REDACTED,
} from "@t3tools/contracts";
import { ExternalNotificationDestination as DestinationFields } from "@t3tools/contracts/settings";
import {
  SelfHostedRelayEnrolledEnvironment,
  type SelfHostedRelayPrincipal,
} from "@t3tools/contracts/selfHostedRelay";
import { SELF_HOSTED_RELAY_ACTIVITY_OCCURRENCE_FRESHNESS_MS } from "@t3tools/contracts/selfHostedRelayActivity";
import {
  SELF_HOSTED_RELAY_MAX_EXTERNAL_DESTINATIONS,
  SelfHostedRelayDestinationEnvironments,
  SelfHostedRelayExternalDestination,
  type SelfHostedRelayDiagnosticReason,
  type SelfHostedRelayExternalDestinationList,
} from "@t3tools/contracts/selfHostedRelayNotifications";
import {
  type ExternalNotificationClaim,
  type ExternalNotificationDeliveryStatus,
  makeExternalNotificationDispatcher,
} from "@t3tools/external-notifications/dispatcher";
import type { ExternalNotificationError } from "@t3tools/external-notifications/webhook";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { allowsRelayAccess, type RelayAccessOperation } from "./RelayAccess.ts";
import { RelayActivity, type RelayActivityOccurrence } from "./RelayActivity.ts";
import { RelayDiagnostics, type RelayDiagnosticInput } from "./RelayDiagnostics.ts";
import {
  RelayAccessDeniedError,
  RelayInputError,
  RelayRuntime,
  RelayStorageError,
} from "./RelayRuntime.ts";
import { RelayStore, storageError } from "./RelayStore.ts";

/** Receipts outlive every occurrence's freshness window, so a duplicate publication never resends. */
const receiptWindowMs = 7 * 24 * 60 * 60 * 1_000;
/** Occurrences waiting on one destination; a slow destination drops its newest beyond this. */
const destinationQueueCapacity = 64;

/**
 * Sends one webhook with the host's egress policy (private-address rules, no redirects, no
 * credential telemetry). The server supplies its environment transport so both hosts share it.
 */
export class RelayNotificationTransport extends Context.Service<
  RelayNotificationTransport,
  {
    readonly send: (
      destination: ExternalNotificationDestination,
      event: ExternalNotificationEvent | ExternalNotificationTestEvent,
    ) => Effect.Effect<void, ExternalNotificationError>;
  }
>()("@t3tools/relay-core/RelayNotifications/RelayNotificationTransport") {}

type OperationError = Effect.Error<ReturnType<RelayRuntime["Service"]["authorize"]>>;

export class RelayNotifications extends Context.Service<
  RelayNotifications,
  {
    /** Destinations whose environment scope the caller may read status for, with secrets redacted. */
    readonly listDestinations: (
      credential: string,
    ) => Effect.Effect<SelfHostedRelayExternalDestinationList, OperationError>;
    /** Creates or replaces one destination; redaction markers keep stored secrets. */
    readonly putDestination: (
      credential: string,
      destination: SelfHostedRelayExternalDestination,
    ) => Effect.Effect<SelfHostedRelayExternalDestination, OperationError>;
    readonly deleteDestination: (
      credential: string,
      destinationId: string,
    ) => Effect.Effect<void, OperationError>;
    /** Sends a sample event from an enrolled environment, ignoring enabled and event filters. */
    readonly testDestination: (
      credential: string,
      destinationId: string,
      environmentId: EnvironmentId,
    ) => Effect.Effect<ExternalNotificationTestResult, OperationError>;
    /**
     * Claims and sends one live occurrence to every matching destination in turn. The layer instead
     * queues each `RelayActivity` occurrence per destination so a slow destination delays only itself.
     */
    readonly deliver: (
      occurrence: RelayActivityOccurrence,
    ) => Effect.Effect<void, RelayStorageError>;
  }
>()("@t3tools/relay-core/RelayNotifications") {}

const fields = DestinationFields.fields;
const StoredDestination = Schema.Struct({
  id: fields.id,
  name: fields.name,
  kind: fields.kind,
  enabled: Schema.Boolean,
  events: Schema.Array(ExternalNotificationEventType),
  environments: SelfHostedRelayDestinationEnvironments,
});
type StoredDestination = typeof StoredDestination.Type;
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(StoredDestination));
const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredDestination));
const decodeEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SelfHostedRelayEnrolledEnvironment),
);
const isDestinationInput = Schema.is(SelfHostedRelayExternalDestination);

interface DestinationRow {
  readonly destination_id: string;
  readonly record_json: string;
  readonly webhook_url: string;
  readonly signing_key: string | null;
}

interface Destination {
  readonly record: StoredDestination;
  readonly webhookUrl: string;
  readonly signingKey: string | null;
}

const invalidState = (cause?: unknown) => new RelayStorageError({ reason: "invalid-state", cause });
const anyStatusRead = {
  kind: "status.read",
  environments: { kind: "selected", environmentIds: [] },
} as const;

const scopeOperations = (
  kind: "status.read" | "settings.write",
  environments: StoredDestination["environments"],
): ReadonlyArray<RelayAccessOperation> =>
  environments.kind === "all"
    ? [{ kind }]
    : environments.environmentIds.map((environmentId) => ({ kind, environmentId }));

const includes = (environments: StoredDestination["environments"], environmentId: string) =>
  environments.kind === "all" || environments.environmentIds.some((id) => id === environmentId);

const redact = ({ record, webhookUrl, signingKey }: Destination) =>
  ({
    ...record,
    webhookUrl: webhookUrl ? SECRET_REDACTED : "",
    ...(signingKey ? { signingKey: SECRET_REDACTED } : {}),
  }) satisfies SelfHostedRelayExternalDestination;

const toDispatchDestination = ({
  record,
  webhookUrl,
  signingKey,
}: Destination): ExternalNotificationDestination => ({
  id: record.id,
  name: record.name,
  kind: record.kind,
  enabled: record.enabled,
  events: record.events,
  webhookUrl,
  ...(signingKey ? { signingKey } : {}),
});

const make = Effect.gen(function* () {
  const { sql, relayId } = yield* RelayStore;
  const runtime = yield* RelayRuntime;
  const diagnostics = yield* RelayDiagnostics;
  const transport = yield* RelayNotificationTransport;
  const activity = yield* RelayActivity;

  const allows = (
    principal: SelfHostedRelayPrincipal,
    kind: "status.read" | "settings.write",
    environments: StoredDestination["environments"],
  ) =>
    scopeOperations(kind, environments).every((operation) =>
      allowsRelayAccess(relayId, principal, operation),
    );

  // Diagnostics are best effort: losing a history row must not change a delivery outcome.
  const diagnose = (entry: RelayDiagnosticInput) =>
    diagnostics.append(entry).pipe(
      Effect.catchTags({
        RelayStorageError: ({ reason }) =>
          Effect.logWarning("Relay diagnostics unavailable", { reason }),
      }),
    );

  const readRow = Effect.fn("RelayNotifications.readRow")(function* (row: DestinationRow) {
    const record = yield* decodeStored(row.record_json).pipe(Effect.mapError(invalidState));
    if (record.id !== row.destination_id) return yield* invalidState();
    return {
      record,
      webhookUrl: row.webhook_url,
      signingKey: row.signing_key,
    } satisfies Destination;
  });

  const readAll =
    sql<DestinationRow>`SELECT * FROM relay_external_destinations ORDER BY rowid`.pipe(
      Effect.mapError(storageError),
      Effect.flatMap((rows) => Effect.forEach(rows, readRow)),
    );

  const readOne = (destinationId: string) =>
    sql<DestinationRow>`SELECT * FROM relay_external_destinations
      WHERE destination_id = ${destinationId}`.pipe(
      Effect.mapError(storageError),
      Effect.flatMap(([row]) => (row ? readRow(row) : Effect.undefined)),
    );

  const listDestinations = Effect.fn("RelayNotifications.listDestinations")(function* (
    credential: string,
  ) {
    const principal = yield* runtime.authorize(credential, [anyStatusRead]);
    const destinations = (yield* readAll)
      .filter(({ record }) => allows(principal, "status.read", record.environments))
      .map(redact);
    return { version: 1, destinations } satisfies SelfHostedRelayExternalDestinationList;
  });

  const putDestination = Effect.fn("RelayNotifications.putDestination")(function* (
    credential: string,
    input: SelfHostedRelayExternalDestination,
  ) {
    if (!isDestinationInput(input)) return yield* new RelayInputError();
    const environments: StoredDestination["environments"] =
      input.environments.kind === "all"
        ? { kind: "all" }
        : { kind: "selected", environmentIds: [...new Set(input.environments.environmentIds)] };
    const principal = yield* runtime.authorize(
      credential,
      scopeOperations("settings.write", environments),
    );
    const record: StoredDestination = {
      id: input.id,
      name: input.name,
      kind: input.kind,
      enabled: input.enabled,
      // An explicit list keeps later default additions from widening an existing destination.
      events: [...new Set(input.events ?? DEFAULT_EXTERNAL_NOTIFICATION_EVENTS)],
      environments,
    };
    const recordJson = yield* encodeStored(record).pipe(
      Effect.mapError(() => new RelayInputError()),
    );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const previous = yield* readOne(record.id);
          if (previous) {
            if (!allows(principal, "settings.write", previous.record.environments)) {
              return yield* new RelayAccessDeniedError();
            }
          } else {
            const [count] = yield* sql<{
              total: number;
            }>`SELECT count(*) AS total FROM relay_external_destinations`;
            if ((count?.total ?? 0) >= SELF_HOSTED_RELAY_MAX_EXTERNAL_DESTINATIONS) {
              return yield* new RelayInputError();
            }
          }
          const webhookUrl =
            input.webhookUrl === SECRET_REDACTED ? (previous?.webhookUrl ?? "") : input.webhookUrl;
          // Like environment settings: an absent key or the marker keeps it, empty clears it.
          const signingKey =
            input.signingKey === undefined || input.signingKey === SECRET_REDACTED
              ? (previous?.signingKey ?? null)
              : input.signingKey || null;
          yield* sql`INSERT INTO relay_external_destinations
              (destination_id, record_json, webhook_url, signing_key)
            VALUES (${record.id}, ${recordJson}, ${webhookUrl}, ${signingKey})
            ON CONFLICT(destination_id) DO UPDATE SET record_json = excluded.record_json,
              webhook_url = excluded.webhook_url, signing_key = excluded.signing_key`;
          return redact({ record, webhookUrl, signingKey });
        }),
      )
      .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
  });

  const deleteDestination = Effect.fn("RelayNotifications.deleteDestination")(function* (
    credential: string,
    destinationId: string,
  ) {
    const principal = yield* runtime.authorize(credential, []);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const previous = yield* readOne(destinationId);
          if (!previous) return yield* new RelayInputError();
          if (!allows(principal, "settings.write", previous.record.environments)) {
            return yield* new RelayAccessDeniedError();
          }
          yield* sql`DELETE FROM relay_external_destinations WHERE destination_id = ${destinationId}`;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(storageError(cause)) }));
  });

  const claim = Effect.fn("RelayNotifications.claim")(function* (
    key: ExternalNotificationClaim,
    { environmentId, generation }: RelayActivityOccurrence,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Revocation commits before it ends the generation, so this sees any committed revocation.
          if (!activity.isCurrent(environmentId, generation)) return false;
          const now = yield* Clock.currentTimeMillis;
          yield* sql`DELETE FROM relay_notification_receipts
            WHERE claimed_at <= ${now - receiptWindowMs}`;
          // An unenrolled environment or removed destination loses its sends at the claim.
          const rows = yield* sql`INSERT INTO relay_notification_receipts
              (environment_id, occurrence_id, destination_id, status, claimed_at)
            SELECT ${key.environmentId}, ${key.occurrenceId}, ${key.destinationId}, 'uncertain', ${now}
            WHERE EXISTS (SELECT 1 FROM relay_environments WHERE environment_id = ${key.environmentId})
              AND EXISTS (
                SELECT 1 FROM relay_external_destinations WHERE destination_id = ${key.destinationId}
              )
            ON CONFLICT DO NOTHING RETURNING occurrence_id`;
          return rows.length > 0;
        }),
      )
      .pipe(Effect.mapError(storageError));
  });

  /** Whether an occurrence may still be sent; records why it may not. */
  const admit = Effect.fn("RelayNotifications.admit")(function* (
    occurrence: RelayActivityOccurrence,
  ) {
    const { environmentId, generation } = occurrence;
    if (
      (yield* Clock.currentTimeMillis) - occurrence.receivedAt >
      SELF_HOSTED_RELAY_ACTIVITY_OCCURRENCE_FRESHNESS_MS
    ) {
      yield* diagnose({ kind: "occurrence.dropped", environmentId, reason: "stale" });
      return false;
    }
    if (!activity.isCurrent(environmentId, generation)) {
      yield* diagnose({ kind: "occurrence.dropped", environmentId, reason: "generation" });
      return false;
    }
    return true;
  });

  const send = Effect.fn("RelayNotifications.send")(function* (
    occurrence: RelayActivityOccurrence,
    destinations: ReadonlyArray<Destination>,
  ) {
    const { environmentId } = occurrence;
    const reasons = new Map<string, SelfHostedRelayDiagnosticReason>();
    const dispatcher = makeExternalNotificationDispatcher({
      readDestinations: (source) =>
        Effect.succeed(
          destinations
            .filter(({ record }) => includes(record.environments, source))
            .map(toDispatchDestination),
        ),
      claim: (key) => claim(key, occurrence),
      record: Effect.fn("RelayNotifications.record")(function* (
        key: ExternalNotificationClaim,
        status: ExternalNotificationDeliveryStatus,
      ) {
        yield* sql`UPDATE relay_notification_receipts SET status = ${status}
          WHERE environment_id = ${key.environmentId} AND occurrence_id = ${key.occurrenceId}
            AND destination_id = ${key.destinationId}`.pipe(Effect.mapError(storageError));
        const reason = status === "delivered" ? undefined : reasons.get(key.destinationId);
        yield* diagnose({
          kind: `external.${status}`,
          environmentId,
          destinationId: key.destinationId,
          ...(reason === undefined ? {} : { reason }),
        });
      }),
      send: (destination, event) =>
        transport.send(destination, event).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              reasons.set(destination.id, error.reason);
            }),
          ),
        ),
    });
    yield* dispatcher.dispatch({ ...occurrence.event, environmentId });
  });

  const deliver = Effect.fn("RelayNotifications.deliver")(function* (
    occurrence: RelayActivityOccurrence,
  ) {
    if (!(yield* admit(occurrence))) return;
    yield* send(occurrence, yield* readAll);
  });

  const testDestination = Effect.fn("RelayNotifications.testDestination")(function* (
    credential: string,
    destinationId: string,
    environmentId: EnvironmentId,
  ) {
    const principal = yield* runtime.authorize(credential, [
      { kind: "settings.write", environmentId },
    ]);
    const destination = yield* readOne(destinationId);
    if (!destination) return yield* new RelayInputError();
    if (!allows(principal, "settings.write", destination.record.environments)) {
      return yield* new RelayAccessDeniedError();
    }
    if (!includes(destination.record.environments, environmentId)) {
      return yield* new RelayInputError();
    }
    const [row] = yield* sql<{ record_json: string }>`
      SELECT record_json FROM relay_environments WHERE environment_id = ${environmentId}
    `.pipe(Effect.mapError(storageError));
    if (!row) return yield* new RelayInputError();
    const environment = yield* decodeEnvironment(row.record_json).pipe(
      Effect.mapError(invalidState),
    );
    if (environment.relayId !== relayId || environment.environmentId !== environmentId) {
      return yield* invalidState();
    }
    const dispatcher = makeExternalNotificationDispatcher({
      readDestinations: () => Effect.succeed([toDispatchDestination(destination)]),
      claim: () => Effect.succeed(false),
      record: () => Effect.void,
      send: transport.send,
    });
    const result = yield* dispatcher.test(destinationId, {
      environmentId,
      environmentName: environment.name.trim() || environmentId,
      eventType: "test",
      occurrenceId: NodeCrypto.randomUUID(),
      timestamp: DateTime.formatIso(yield* DateTime.now),
      title: "T3 Code test notification",
    });
    yield* diagnose({
      kind: `external.test.${result.status}`,
      environmentId,
      destinationId,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    });
    return result;
  });

  const logUnavailable = <A, R>(effect: Effect.Effect<A, RelayStorageError, R>) =>
    effect.pipe(
      Effect.catchTags({
        RelayStorageError: ({ reason }) =>
          Effect.logWarning("Relay external notifications unavailable", { reason }),
      }),
    );

  // Each destination drains its own queue, so one blackholed webhook cannot starve the others.
  const layerScope = yield* Effect.scope;
  const workers = new Map<
    string,
    { readonly queue: Queue.Queue<RelayActivityOccurrence>; readonly fiber: Fiber.Fiber<never> }
  >();
  const startWorker = Effect.fnUntraced(function* (destinationId: string) {
    const queue = yield* Queue.dropping<RelayActivityOccurrence>(destinationQueueCapacity);
    const fiber = yield* Queue.take(queue).pipe(
      Effect.flatMap((occurrence) =>
        Effect.gen(function* () {
          if (!(yield* admit(occurrence))) return;
          // Re-read so edits and deletions made while it waited apply to this send.
          const destination = yield* readOne(destinationId);
          if (destination) yield* send(occurrence, [destination]);
        }).pipe(logUnavailable),
      ),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
    const worker = { queue, fiber };
    workers.set(destinationId, worker);
    return worker;
  });

  const route = Effect.fn("RelayNotifications.route")(function* (
    occurrence: RelayActivityOccurrence,
  ) {
    const { environmentId } = occurrence;
    const destinations = yield* readAll;
    const live = new Set(destinations.map(({ record }) => record.id));
    for (const [destinationId, worker] of workers) {
      if (live.has(destinationId)) continue;
      workers.delete(destinationId);
      // Not awaited: a send that is still stuck must not stall routing for everyone else.
      yield* Effect.forkIn(Fiber.interrupt(worker.fiber), layerScope);
    }
    for (const { record } of destinations) {
      if (!includes(record.environments, environmentId)) continue;
      const { queue } = workers.get(record.id) ?? (yield* startWorker(record.id));
      if (!Queue.offerUnsafe(queue, occurrence)) {
        yield* diagnose({
          kind: "occurrence.dropped",
          environmentId,
          destinationId: record.id,
          reason: "overflow",
        });
      }
    }
  });

  yield* activity.occurrences.pipe(
    Stream.runForEach((occurrence) => route(occurrence).pipe(logUnavailable)),
    Effect.forkScoped,
  );

  return RelayNotifications.of({
    listDestinations,
    putDestination,
    deleteDestination,
    testDestination,
    deliver,
  });
});

export const layer = Layer.effect(RelayNotifications, make);
