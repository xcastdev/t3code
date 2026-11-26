// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type { SelfHostedRelayPermission } from "@t3tools/contracts/selfHostedRelay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDiagnostics from "./RelayDiagnostics.ts";
import * as RelayRuntime from "./RelayRuntime.ts";
import { RelayStore } from "./RelayStore.ts";

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const day = 24 * 60 * 60 * 1_000;

const layer = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-diagnostics-"))),
  (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
).pipe(
  Effect.map((homeDirectory) =>
    RelayDiagnostics.layer.pipe(
      Layer.provideMerge(RelayRuntime.relayRuntimeLayer({ homeDirectory })),
    ),
  ),
);

const pair = Effect.fn("RelayDiagnosticsTest.pair")(function* (
  ownerCredential: string,
  permissions: ReadonlyArray<SelfHostedRelayPermission>,
  environmentIds: ReadonlyArray<EnvironmentId>,
) {
  const relay = yield* RelayRuntime.RelayRuntime;
  const pairing = yield* relay.issuePairing(ownerCredential, {
    version: 1,
    subject: { kind: "operator" },
    scope: { permissions, environments: { kind: "selected", environmentIds } },
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
  return yield* relay.redeemPairing(pairing.credential);
});

it.effect("lists redacted history newest first within the reader's status scope", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const relay = yield* RelayRuntime.RelayRuntime;
      const diagnostics = yield* RelayDiagnostics.RelayDiagnostics;
      const owner = yield* relay.bootstrapOwner();
      yield* diagnostics.append({ kind: "publisher.accepted", environmentId: environmentA });
      yield* TestClock.adjust(1_000);
      yield* diagnostics.append({
        kind: "external.failed",
        environmentId: environmentB,
        destinationId: "hooks",
        reason: "http-status",
      });
      yield* diagnostics.append({ kind: "occurrence.dropped", reason: "overflow" });

      const all = yield* diagnostics.list(owner.credential);
      assert.deepEqual(
        all.entries.map(({ id: _id, ...entry }) => entry),
        [
          { at: "1970-01-01T00:00:01.000Z", kind: "occurrence.dropped", reason: "overflow" },
          {
            at: "1970-01-01T00:00:01.000Z",
            kind: "external.failed",
            environmentId: environmentB,
            destinationId: "hooks",
            reason: "http-status",
          },
          {
            at: "1970-01-01T00:00:00.000Z",
            kind: "publisher.accepted",
            environmentId: environmentA,
          },
        ],
      );
      const [newest, , oldest] = all.entries;
      assert.deepEqual(
        (yield* diagnostics.list(owner.credential, { before: newest!.id, limit: 1 })).entries.map(
          ({ kind }) => kind,
        ),
        ["external.failed"],
      );

      const readerA = yield* pair(owner.credential, ["status.read"], [environmentA]);
      assert.deepEqual(
        (yield* diagnostics.list(readerA.credential)).entries.map(({ id }) => id),
        [oldest!.id],
      );
      const writer = yield* pair(owner.credential, ["settings.write"], [environmentA]);
      assert.equal(
        (yield* Effect.flip(diagnostics.list(writer.credential)))._tag,
        "RelayAccessDeniedError",
      );
      assert.equal(
        (yield* Effect.flip(diagnostics.list("invalid")))._tag,
        "RelayAuthenticationError",
      );
    }).pipe(Effect.provide(yield* layer));
  }),
);

it.effect("prunes history to seven days and ten thousand rows on write", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const relay = yield* RelayRuntime.RelayRuntime;
      const diagnostics = yield* RelayDiagnostics.RelayDiagnostics;
      const { sql } = yield* RelayStore;
      const owner = yield* relay.bootstrapOwner();
      const count = sql<{ total: number }>`SELECT count(*) AS total FROM relay_diagnostics`.pipe(
        Effect.map(([row]) => row?.total),
      );

      yield* diagnostics.append({ kind: "publisher.accepted", environmentId: environmentA });
      yield* TestClock.adjust(7 * day - 1);
      yield* diagnostics.append({ kind: "publisher.superseded", environmentId: environmentA });
      assert.equal(yield* count, 2);
      yield* TestClock.adjust(1);
      yield* diagnostics.append({ kind: "publisher.lease_expired", environmentId: environmentA });
      assert.deepEqual(
        (yield* diagnostics.list(owner.credential)).entries.map(({ kind }) => kind),
        ["publisher.lease_expired", "publisher.superseded"],
      );

      yield* sql.withTransaction(
        sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
          INSERT INTO relay_diagnostics (at, kind) SELECT ${7 * day}, 'occurrence.dropped' FROM n`,
      );
      assert.equal(yield* count, 10_001);
      yield* diagnostics.append({ kind: "publisher.revoked", environmentId: environmentA });
      assert.equal(yield* count, 10_000);
      const [newest] = (yield* diagnostics.list(owner.credential, { limit: 1 })).entries;
      assert.equal(newest?.kind, "publisher.revoked");
      const kinds = yield* sql<{ kind: string }>`SELECT DISTINCT kind FROM relay_diagnostics`;
      assert.notInclude(
        kinds.map(({ kind }) => kind),
        "publisher.superseded",
      );
    }).pipe(Effect.provide(yield* layer));
  }),
);

it.effect("writes activity diagnostics through one bounded, coalescing writer", () =>
  Effect.gen(function* () {
    const written = yield* Queue.unbounded<RelayDiagnostics.RelayDiagnosticInput>();
    const started = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const sink = yield* RelayDiagnostics.makeActivitySink({ capacity: 2 }).pipe(
      Effect.provideService(
        RelayDiagnostics.RelayDiagnostics,
        RelayDiagnostics.RelayDiagnostics.of({
          append: (entry) =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.andThen(Queue.offer(written, entry)),
            ),
          list: () => Effect.die("unused"),
        }),
      ),
    );
    const accepted = (environmentId: EnvironmentId) =>
      sink({ kind: "publisher.accepted", environmentId, generation: 1 });
    const dropped = (reason: "stale" | "overflow") =>
      sink({ kind: "occurrence.dropped", reason, environmentId: environmentA, generation: 1 });

    // The writer holds one entry while the queue holds two; the rest are dropped, not buffered.
    accepted(environmentA);
    yield* Deferred.await(started);
    accepted(environmentB);
    sink({ kind: "publisher.expired", environmentId: environmentB, generation: 1 });
    accepted(environmentA);
    yield* Deferred.succeed(gate, undefined);
    const take = Queue.take(written).pipe(
      Effect.map(({ kind, environmentId, reason }) => [kind, environmentId, reason]),
    );
    assert.deepEqual(yield* Effect.forEach([1, 2, 3], () => take), [
      ["publisher.accepted", environmentA, undefined],
      ["publisher.accepted", environmentB, undefined],
      ["publisher.lease_expired", environmentB, undefined],
    ]);

    for (let index = 0; index < 5; index++) dropped("stale");
    dropped("overflow");
    assert.deepEqual(yield* Effect.forEach([1, 2], () => take), [
      ["occurrence.dropped", environmentA, "stale"],
      ["occurrence.dropped", environmentA, "overflow"],
    ]);
    yield* TestClock.adjust(10_000);
    dropped("stale");
    assert.deepEqual(yield* take, ["occurrence.dropped", environmentA, "stale"]);
  }),
);
