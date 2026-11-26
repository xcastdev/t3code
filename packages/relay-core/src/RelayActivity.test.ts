// @effect-diagnostics nodeBuiltinImport:off -- The test runtime uses a disposable SQLite directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import type {
  SelfHostedRelayEnvironmentScope,
  SelfHostedRelayIssuePairingInput,
} from "@t3tools/contracts/selfHostedRelay";
import {
  SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS,
  SelfHostedRelayActivityView,
} from "@t3tools/contracts/selfHostedRelayActivity";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as RelayActivity from "./RelayActivity.ts";
import * as RelayRuntime from "./RelayRuntime.ts";

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const environmentC = EnvironmentId.make("environment-c");
const epoch1 = "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a01";
const epoch2 = "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a02";
const isView = Schema.is(SelfHostedRelayActivityView);

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const row = (
  environmentId: EnvironmentId,
  thread: string,
  phase: RelayAgentActivityState["phase"] = "running",
  updatedAtMs = 0,
): RelayAgentActivityState => ({
  environmentId,
  threadId: ThreadId.make(thread),
  projectTitle: "Project",
  threadTitle: `Thread ${thread}`,
  phase,
  headline: "Working",
  modelTitle: "Model",
  updatedAt: iso(updatedAtMs),
  deepLink: `/threads/${thread}`,
});

const snapshot = (
  environmentId: EnvironmentId,
  activities: ReadonlyArray<RelayAgentActivityState>,
  epoch = epoch1,
) => ({
  version: 1,
  kind: "snapshot",
  environmentId,
  environmentName: `Name ${environmentId}`,
  epoch,
  sequence: 0,
  activities,
});

const change = (
  sequence: number,
  upserts: ReadonlyArray<RelayAgentActivityState>,
  removes: ReadonlyArray<string> = [],
  epoch = epoch1,
) => ({ version: 1, kind: "change", epoch, sequence, upserts, removes });

const renew = (sequence: number, epoch = epoch1) => ({
  version: 1,
  kind: "renew",
  epoch,
  sequence,
});

const occurrence = (
  sequence: number,
  occurrenceId: string,
  timestampMs: number,
  environmentId: EnvironmentId = environmentA,
) => ({
  version: 1,
  kind: "occurrence",
  epoch: epoch1,
  sequence,
  event: {
    environmentId,
    environmentName: "Name",
    occurrenceId,
    timestamp: iso(timestampMs),
    title: "Done",
    eventType: "completion",
  },
});

const testLayer = (options: RelayActivity.RelayActivityOptions = {}) =>
  Layer.unwrap(
    Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-activity-"))),
      (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
    ).pipe(
      Effect.map((homeDirectory) =>
        RelayActivity.layerWith(options).pipe(
          Layer.provideMerge(RelayRuntime.relayRuntimeLayer({ homeDirectory })),
        ),
      ),
    ),
  );

const setup = Effect.fn("RelayActivityTest.setup")(function* () {
  const relay = yield* RelayRuntime.RelayRuntime;
  const activity = yield* RelayActivity.RelayActivity;
  const owner = yield* relay.bootstrapOwner();
  for (const environmentId of [environmentA, environmentB, environmentC]) {
    yield* relay.enrollEnvironment(owner.credential, {
      version: 1,
      environmentId,
      name: environmentId,
    });
  }
  const pair = Effect.fn("RelayActivityTest.pair")(function* (
    subject: SelfHostedRelayIssuePairingInput["subject"],
    permissions: SelfHostedRelayIssuePairingInput["scope"]["permissions"],
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) {
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject,
      scope: { permissions, environments: { kind: "selected", environmentIds } },
      expiresAt: "2099-01-01T00:00:00Z",
    });
    return yield* relay.redeemPairing(pairing.credential);
  });
  const publisher = (environmentId: EnvironmentId) =>
    pair({ kind: "publisher", environmentId }, ["environment.publish"], [environmentId]);
  const device = Effect.fn("RelayActivityTest.device")(function* (
    name: string,
    scope: ReadonlyArray<EnvironmentId>,
    entitlement: SelfHostedRelayEnvironmentScope,
  ) {
    const deviceId = name as never;
    const session = yield* pair({ kind: "device", deviceId }, ["activity.read"], scope);
    yield* relay.setDeviceEntitlement(owner.credential, {
      version: 1,
      deviceId,
      environments: entitlement,
    });
    return session;
  });
  const reader = yield* device("device-reader", [environmentA, environmentB], { kind: "all" });
  const viewRows = (credential = reader.credential) =>
    activity
      .view(credential)
      .pipe(
        Effect.map((view) =>
          (view.aggregate?.activities ?? []).map((row) => `${row.environmentId}/${row.threadId}`),
        ),
      );
  return { relay, activity, owner, pair, publisher, device, reader, viewRows };
});

const collect = <A>(stream: Stream.Stream<A>) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<A>();
    yield* Stream.runForEach(stream, (value) => Queue.offer(queue, value)).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    return queue;
  });

it.effect("replaces rows on snapshot and clears them with an empty snapshot", () =>
  Effect.gen(function* () {
    const { activity, publisher, viewRows } = yield* setup();
    const session = yield* publisher(environmentA);
    const changes = yield* collect(activity.changes);

    const first = yield* activity.openPublisher(
      session.credential,
      snapshot(environmentA, [row(environmentA, "t1"), row(environmentA, "t2")]),
    );
    assert.equal(first.generation, 1);
    assert.deepEqual((yield* Queue.take(changes)).cause, "snapshot");
    assert.deepEqual(yield* viewRows(), ["environment-a/t1", "environment-a/t2"]);

    const second = yield* activity.openPublisher(
      session.credential,
      snapshot(environmentA, [row(environmentA, "t2", "waiting_for_input")], epoch2),
    );
    assert.equal(second.generation, 2);
    const replaced = yield* Queue.take(changes);
    assert.deepEqual(
      [replaced.cause, replaced.generation, replaced.removes],
      ["snapshot", 2, [ThreadId.make("t1")]],
    );
    assert.deepEqual(
      replaced.previous.map((previous) => [previous.threadId, previous.phase]),
      [
        ["t1", "running"],
        ["t2", "running"],
      ],
    );
    assert.deepEqual(yield* viewRows(), ["environment-a/t2"]);
    assert.deepEqual(
      activity.rows([environmentA, environmentB]).map((current) => current.phase),
      ["waiting_for_input"],
    );

    yield* activity.openPublisher(session.credential, snapshot(environmentA, []));
    const cleared = yield* Queue.take(changes);
    assert.deepEqual([cleared.upserts, cleared.removes], [[], [ThreadId.make("t2")]]);
    assert.deepEqual(yield* viewRows(), []);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("requires the same epoch and the next sequence, else closes out of order", () =>
  Effect.gen(function* () {
    const { activity, publisher, viewRows } = yield* setup();
    const session = yield* publisher(environmentA);
    for (const [frame, expected] of [
      [change(2, [row(environmentA, "late")]), "skipped sequence"],
      [change(1, [row(environmentA, "late")], [], epoch2), "old epoch"],
      [renew(0), "replayed sequence"],
    ] as const) {
      const lease = yield* activity.openPublisher(session.credential, snapshot(environmentA, []));
      yield* lease.apply(frame);
      assert.isTrue(lease.signal.aborted, expected);
      assert.equal(lease.closeReason(), "out_of_order", expected);
      assert.equal(
        (yield* Effect.flip(lease.apply(change(1, [row(environmentA, "late")]))))._tag,
        "RelayAccessDeniedError",
      );
    }
    assert.deepEqual(yield* viewRows(), []);

    const lease = yield* activity.openPublisher(session.credential, snapshot(environmentA, []));
    yield* lease.apply(change(1, [row(environmentA, "t1")]));
    yield* lease.apply(renew(2));
    yield* lease.apply(change(3, [row(environmentA, "t2")], ["t1"]));
    assert.isFalse(lease.signal.aborted);
    assert.deepEqual(yield* viewRows(), ["environment-a/t2"]);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("supersedes the old publisher on takeover and rejects its later frames", () =>
  Effect.gen(function* () {
    const { activity, publisher, viewRows } = yield* setup();
    const session = yield* publisher(environmentA);
    const old = yield* activity.openPublisher(
      session.credential,
      snapshot(environmentA, [row(environmentA, "old")]),
    );
    const next = yield* activity.openPublisher(
      session.credential,
      snapshot(environmentA, [row(environmentA, "new")], epoch2),
    );
    assert.isTrue(old.signal.aborted);
    assert.equal(old.closeReason(), "superseded");
    assert.isFalse(next.signal.aborted);
    assert.deepEqual(
      [activity.isCurrent(environmentA, 1), activity.isCurrent(environmentA, 2)],
      [false, true],
    );
    assert.equal(
      (yield* Effect.flip(old.apply(change(1, [row(environmentA, "stale")]))))._tag,
      "RelayAccessDeniedError",
    );
    yield* next.apply(change(1, [row(environmentA, "fresh")], [], epoch2));
    assert.deepEqual(yield* viewRows(), ["environment-a/new", "environment-a/fresh"]);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("expires rows 60 seconds after the last accepted frame, across disconnects", () => {
  const diagnostics: RelayActivity.RelayActivityDiagnostic[] = [];
  return Effect.gen(function* () {
    const { activity, publisher, reader, viewRows } = yield* setup();
    const session = yield* publisher(environmentA);
    const changes = yield* collect(activity.changes);
    const scope = yield* Scope.make();
    const lease = yield* activity
      .openPublisher(session.credential, snapshot(environmentA, [row(environmentA, "t1")]))
      .pipe(Scope.provide(scope));
    yield* Queue.take(changes);

    yield* TestClock.adjust("59 seconds");
    yield* lease.apply(renew(1));
    yield* TestClock.adjust("59 seconds");
    assert.isFalse(lease.signal.aborted);
    yield* Scope.close(scope, Exit.void);
    const disconnected = yield* activity.view(reader.credential);
    assert.deepEqual(disconnected.environments[0], {
      environmentId: environmentA,
      environmentName: "Name environment-a",
      connected: false,
    });
    assert.deepEqual(yield* viewRows(), ["environment-a/t1"]);
    // A clean disconnect keeps the generation until its lease runs out.
    assert.isTrue(activity.isCurrent(environmentA, 1));

    yield* TestClock.adjust("1 second");
    const expired = yield* Queue.take(changes);
    assert.deepEqual(
      [expired.cause, expired.generation, expired.removes],
      ["expired", 1, [ThreadId.make("t1")]],
    );
    assert.equal(lease.closeReason(), undefined);
    assert.deepEqual(yield* viewRows(), []);
    assert.isFalse(activity.isCurrent(environmentA, 1));

    const live = yield* activity.openPublisher(
      session.credential,
      snapshot(environmentA, [row(environmentA, "t2")]),
    );
    yield* Queue.take(changes);
    yield* TestClock.adjust("60 seconds");
    assert.equal((yield* Queue.take(changes)).cause, "expired");
    assert.equal(live.closeReason(), "lease_expired");
    assert.isTrue(live.signal.aborted);
    assert.deepEqual(
      diagnostics.filter((diagnostic) => diagnostic.kind === "publisher.expired"),
      [1, 2].map((generation) => ({
        kind: "publisher.expired",
        environmentId: environmentA,
        generation,
      })),
    );
  }).pipe(
    Effect.provide(testLayer({ onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) })),
  );
});

it.effect("closes and removes rows when the publisher grant is revoked", () =>
  Effect.gen(function* () {
    const { relay, activity, owner, publisher, viewRows } = yield* setup();
    const session = yield* publisher(environmentA);
    const changes = yield* collect(activity.changes);
    const lease = yield* activity.openPublisher(
      session.credential,
      snapshot(environmentA, [row(environmentA, "t1")]),
    );
    yield* Queue.take(changes);
    yield* relay.revokeSession(owner.credential, session.sessionId);
    assert.isTrue(lease.signal.aborted);
    assert.equal(lease.closeReason(), "revoked");
    assert.isFalse(activity.isCurrent(environmentA, 1));
    const removed = yield* Queue.take(changes);
    assert.deepEqual([removed.cause, removed.removes], ["expired", [ThreadId.make("t1")]]);
    assert.deepEqual(yield* viewRows(), []);
    assert.equal(
      (yield* Effect.flip(activity.openPublisher(session.credential, snapshot(environmentA, []))))
        ._tag,
      "RelayAuthenticationError",
    );
  }).pipe(Effect.provide(testLayer())),
);

it.effect("treats a duplicate identical change as idempotent and bounds thread count", () =>
  Effect.gen(function* () {
    const { activity, publisher, viewRows } = yield* setup();
    const session = yield* publisher(environmentA);
    const lease = yield* activity.openPublisher(session.credential, snapshot(environmentA, []));
    const upsert = [row(environmentA, "t1", "waiting_for_approval")];
    yield* lease.apply(change(1, upsert));
    const once = yield* activity.view(session.credential).pipe(Effect.flip);
    assert.equal(once._tag, "RelayAccessDeniedError");
    const before = yield* viewRows();
    yield* lease.apply(change(2, upsert));
    assert.deepEqual(yield* viewRows(), before);

    const rows = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => row(environmentA, `${prefix}${index}`));
    assert.equal(
      (yield* Effect.flip(
        activity.openPublisher(
          session.credential,
          snapshot(environmentA, rows("s", SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS + 1)),
        ),
      ))._tag,
      "RelayInputError",
    );
    yield* lease.apply(change(3, rows("a", SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS - 1)));
    assert.equal(
      (yield* Effect.flip(lease.apply(change(4, rows("b", 1)))))._tag,
      "RelayInputError",
    );
    assert.equal(
      (yield* Effect.flip(lease.apply(change(4, [row(environmentB, "foreign")]))))._tag,
      "RelayAccessDeniedError",
    );
    yield* lease.apply(change(4, rows("b", 1), ["t1"]));
    assert.isFalse(lease.signal.aborted);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("delivers only fresh live occurrences from the current generation", () =>
  Effect.gen(function* () {
    const diagnostics: RelayActivity.RelayActivityDiagnostic[] = [];
    yield* Effect.gen(function* () {
      const { activity, publisher } = yield* setup();
      const session = yield* publisher(environmentA);
      yield* TestClock.adjust("10 minutes");
      const now = yield* Clock.currentTimeMillis;

      // Published before anyone subscribed: never replayed.
      const old = yield* activity.openPublisher(session.credential, snapshot(environmentA, []));
      yield* old.apply(occurrence(1, "before-subscribe", now));
      const occurrences = yield* collect(activity.occurrences);

      yield* old.apply(occurrence(2, "stale", now - 120_001));
      yield* old.apply(occurrence(3, "fresh", now - 120_000));
      const fresh = yield* Queue.take(occurrences);
      assert.deepEqual(
        [fresh.event.occurrenceId, fresh.generation, fresh.receivedAt],
        ["fresh", 1, now],
      );
      assert.equal(
        (yield* Effect.flip(old.apply(occurrence(4, "foreign", now, environmentB))))._tag,
        "RelayAccessDeniedError",
      );

      const current = yield* activity.openPublisher(
        session.credential,
        snapshot(environmentA, [row(environmentA, "t1", "completed", now)]),
      );
      assert.equal(
        (yield* Effect.flip(old.apply(occurrence(4, "old-generation", now))))._tag,
        "RelayAccessDeniedError",
      );
      yield* current.apply(occurrence(1, "current", now));
      const next = yield* Queue.take(occurrences);
      assert.deepEqual([next.event.occurrenceId, next.generation], ["current", 2]);
    }).pipe(
      Effect.provide(testLayer({ onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) })),
    );
    assert.deepEqual(
      diagnostics.filter((diagnostic) => diagnostic.kind === "occurrence.dropped"),
      [
        {
          kind: "occurrence.dropped",
          reason: "stale",
          environmentId: environmentA,
          generation: 1,
        },
        {
          kind: "occurrence.dropped",
          reason: "generation",
          environmentId: environmentA,
          generation: 1,
        },
      ],
    );
    assert.deepEqual(
      diagnostics.filter((diagnostic) => diagnostic.kind.startsWith("publisher.")),
      [
        { kind: "publisher.accepted", environmentId: environmentA, generation: 1 },
        { kind: "publisher.superseded", environmentId: environmentA, generation: 1 },
        { kind: "publisher.accepted", environmentId: environmentA, generation: 2 },
      ],
    );
  }),
);

it.effect("drops the newest occurrence when a slow consumer's buffer is full", () =>
  Effect.gen(function* () {
    const diagnostics: RelayActivity.RelayActivityDiagnostic[] = [];
    yield* Effect.gen(function* () {
      const { activity, publisher } = yield* setup();
      const session = yield* publisher(environmentA);
      const lease = yield* activity.openPublisher(session.credential, snapshot(environmentA, []));
      const received = yield* Queue.unbounded<string>();
      yield* Stream.runForEach(activity.occurrences, (value) =>
        Queue.offer(received, value.event.occurrenceId).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      for (let sequence = 1; sequence <= 5; sequence++) {
        yield* lease.apply(occurrence(sequence, `o${sequence}`, 0));
      }
      assert.equal(yield* Queue.take(received), "o1");
    }).pipe(
      Effect.provide(
        testLayer({
          streamCapacity: 2,
          onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        }),
      ),
    );
    assert.equal(
      diagnostics.filter(
        (diagnostic) =>
          diagnostic.kind === "occurrence.dropped" && diagnostic.reason === "overflow",
      ).length,
      2,
    );
  }),
);

it.effect("filters the view by entitlement and grant scope before combining environments", () =>
  Effect.gen(function* () {
    const { activity, publisher, device, pair, reader, viewRows } = yield* setup();
    const now = 20 * 60 * 1_000;
    yield* TestClock.adjust(now);
    for (const environmentId of [environmentA, environmentB, environmentC]) {
      const session = yield* publisher(environmentId);
      yield* activity.openPublisher(
        session.credential,
        snapshot(environmentId, [
          row(environmentId, "running", "running", now - 1_000),
          row(environmentId, "done", "completed", now - 15 * 60 * 1_000),
          row(environmentId, "old", "failed", now - 15 * 60 * 1_000 - 1),
        ]),
      );
    }

    const combined = yield* activity.view(reader.credential);
    assert.isTrue(isView(combined));
    assert.deepEqual(
      combined.environments.map((environment) => [
        environment.environmentId,
        environment.connected,
      ]),
      [
        [environmentA, true],
        [environmentB, true],
      ],
    );
    assert.equal(combined.generatedAt, "1970-01-01T00:20:00.000Z");
    assert.equal(combined.aggregate?.activeCount, 2);
    assert.deepEqual(yield* viewRows(), [
      "environment-a/running",
      "environment-b/running",
      "environment-a/done",
      "environment-b/done",
    ]);

    const selected = yield* device("device-selected", [environmentA, environmentB], {
      kind: "selected",
      environmentIds: [environmentB, environmentC],
    });
    assert.deepEqual(yield* viewRows(selected.credential), [
      "environment-b/running",
      "environment-b/done",
    ]);
    const unentitled = yield* device("device-none", [environmentA], {
      kind: "selected",
      environmentIds: [environmentC],
    });
    assert.deepEqual(yield* activity.view(unentitled.credential), {
      version: 1,
      generatedAt: "1970-01-01T00:20:00.000Z",
      environments: [],
      aggregate: null,
    });
    const client = yield* pair({ kind: "client" }, ["activity.read"], [environmentA]);
    assert.equal(
      (yield* Effect.flip(activity.view(client.credential)))._tag,
      "RelayAccessDeniedError",
    );
  }).pipe(Effect.provide(testLayer())),
);
