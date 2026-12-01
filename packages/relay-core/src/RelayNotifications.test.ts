// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  DEFAULT_EXTERNAL_NOTIFICATION_EVENTS,
  EnvironmentId,
  type ExternalNotificationDestination,
  type ExternalNotificationEvent,
  type ExternalNotificationTestEvent,
  SECRET_REDACTED,
} from "@t3tools/contracts";
import type { SelfHostedRelayPermission } from "@t3tools/contracts/selfHostedRelay";
import type { SelfHostedRelayExternalDestination } from "@t3tools/contracts/selfHostedRelayNotifications";
import { ExternalNotificationError } from "@t3tools/external-notifications/webhook";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { RelayActivity, type RelayActivityOccurrence } from "./RelayActivity.ts";
import * as RelayDiagnostics from "./RelayDiagnostics.ts";
import * as RelayMove from "./RelayMove.ts";
import * as RelayNotifications from "./RelayNotifications.ts";
import * as RelayRuntime from "./RelayRuntime.ts";
import * as RelayStore from "./RelayStore.ts";

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const environmentC = EnvironmentId.make("environment-c");
const day = 24 * 60 * 60 * 1_000;

interface Sent {
  readonly destination: ExternalNotificationDestination;
  readonly event: ExternalNotificationEvent | ExternalNotificationTestEvent;
}

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-notify-"))),
  (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
);

const harness = Effect.fn("RelayNotificationsTest.harness")(function* (home?: string) {
  const homeDirectory = home ?? (yield* temporaryDirectory);
  const occurrences = yield* Queue.unbounded<RelayActivityOccurrence>();
  const sends = yield* Queue.unbounded<Sent>();
  const failures = new Map<string, ExternalNotificationError>();
  const gates = new Map<string, Deferred.Deferred<void>>();
  const revoked = new Set<string>();
  const transport = RelayNotifications.RelayNotificationTransport.of({
    send: (destination, event) =>
      Queue.offer(sends, { destination, event }).pipe(
        Effect.andThen(() => {
          const gate = gates.get(destination.id);
          return gate ? Deferred.await(gate) : Effect.void;
        }),
        Effect.andThen(() => {
          const failure = failures.get(destination.id);
          return failure ? Effect.fail(failure) : Effect.void;
        }),
      ),
  });
  const activity = RelayActivity.of({
    authorizePublisher: () => Effect.die("unused"),
    openPublisher: () => Effect.die("unused"),
    view: () => Effect.die("unused"),
    changes: Stream.never,
    subscribeChanges: Effect.die("unused"),
    occurrences: Stream.fromQueue(occurrences),
    isCurrent: (environmentId, generation) => !revoked.has(`${environmentId}/${generation}`),
    rows: () => [],
    hasSnapshot: () => false,
  });
  const layer = RelayNotifications.layer.pipe(
    Layer.provideMerge(RelayDiagnostics.layer),
    Layer.provideMerge(Layer.succeed(RelayActivity, activity)),
    Layer.provideMerge(Layer.succeed(RelayNotifications.RelayNotificationTransport, transport)),
    Layer.provideMerge(RelayRuntime.relayRuntimeLayer({ homeDirectory })),
  );
  return { layer, occurrences, sends, failures, gates, revoked };
});

const drainSends = (sends: Queue.Queue<Sent>) =>
  Queue.clear(sends).pipe(
    Effect.map((sent) => sent.map(({ destination, event }) => [destination.id, event] as const)),
  );

const setupOwner = Effect.fn("RelayNotificationsTest.setupOwner")(function* (
  environments: ReadonlyArray<EnvironmentId>,
) {
  const relay = yield* RelayRuntime.RelayRuntime;
  const owner = yield* relay.bootstrapOwner();
  for (const environmentId of environments) {
    yield* relay.enrollEnvironment(owner.credential, {
      version: 1,
      environmentId,
      name: `Env ${environmentId.slice(-1).toUpperCase()}`,
    });
  }
  return owner;
});

const pair = Effect.fn("RelayNotificationsTest.pair")(function* (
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

const destination = (
  id: string,
  overrides: Partial<SelfHostedRelayExternalDestination> = {},
): SelfHostedRelayExternalDestination => ({
  id,
  name: id,
  kind: "generic-webhook",
  enabled: true,
  webhookUrl: `https://hooks.example/${id}-secret`,
  environments: { kind: "all" },
  ...overrides,
});

const occurrence = (
  environmentId: EnvironmentId,
  occurrenceId: string,
  receivedAt: number,
  eventType: "completion" | "failure" = "completion",
  generation = 1,
): RelayActivityOccurrence => ({
  environmentId,
  generation,
  receivedAt,
  event: {
    // The relay trusts the publisher connection, not the claimed source.
    environmentId: "spoofed-environment",
    environmentName: "Env",
    occurrenceId,
    timestamp: "1970-01-01T00:00:00.000Z",
    title: "Private thread title",
    eventType,
  },
});

const storedSecrets = Effect.fn("RelayNotificationsTest.storedSecrets")(function* (id: string) {
  const { sql } = yield* RelayStore.RelayStore;
  const [row] = yield* sql<{ webhook_url: string; signing_key: string | null }>`
    SELECT webhook_url, signing_key FROM relay_external_destinations WHERE destination_id = ${id}`;
  return row;
});

it.effect("keeps destination secrets write-only and scopes management by grant", () =>
  Effect.gen(function* () {
    const { layer } = yield* harness();
    yield* Effect.gen(function* () {
      const notifications = yield* RelayNotifications.RelayNotifications;
      const owner = yield* setupOwner([environmentA, environmentB]);

      const ha = yield* notifications.putDestination(
        owner.credential,
        destination("ha", { kind: "home-assistant" }),
      );
      assert.deepEqual(ha, {
        ...destination("ha", { kind: "home-assistant" }),
        webhookUrl: SECRET_REDACTED,
        events: [...DEFAULT_EXTERNAL_NOTIFICATION_EVENTS],
      });
      yield* notifications.putDestination(
        owner.credential,
        destination("generic", {
          signingKey: "signing-secret",
          events: ["failure", "failure"],
          environments: { kind: "selected", environmentIds: [environmentA, environmentA] },
        }),
      );
      const listed = yield* notifications.listDestinations(owner.credential);
      assert.deepEqual(
        listed.destinations.map(({ id }) => id),
        ["ha", "generic"],
      );
      assert.deepEqual(listed.destinations[1], {
        ...destination("generic"),
        webhookUrl: SECRET_REDACTED,
        signingKey: SECRET_REDACTED,
        events: ["failure"],
        environments: { kind: "selected", environmentIds: [environmentA] },
      });
      assert.notMatch(JSON.stringify(listed), /secret/u);

      // The redaction marker and an omitted signing key keep stored secrets.
      yield* notifications.putDestination(
        owner.credential,
        destination("generic", {
          name: "Renamed",
          webhookUrl: SECRET_REDACTED,
          signingKey: SECRET_REDACTED,
          environments: { kind: "selected", environmentIds: [environmentA] },
        }),
      );
      yield* notifications.putDestination(
        owner.credential,
        destination("generic", {
          webhookUrl: SECRET_REDACTED,
          environments: { kind: "selected", environmentIds: [environmentA] },
        }),
      );
      assert.deepEqual(yield* storedSecrets("generic"), {
        webhook_url: "https://hooks.example/generic-secret",
        signing_key: "signing-secret",
      });
      const cleared = yield* notifications.putDestination(
        owner.credential,
        destination("generic", {
          webhookUrl: "https://hooks.example/rotated-secret",
          signingKey: "",
          environments: { kind: "selected", environmentIds: [environmentA] },
        }),
      );
      assert.isUndefined(cleared.signingKey);
      assert.deepEqual(yield* storedSecrets("generic"), {
        webhook_url: "https://hooks.example/rotated-secret",
        signing_key: null,
      });

      const scoped = yield* pair(
        owner.credential,
        ["status.read", "settings.write"],
        [environmentA],
      );
      assert.deepEqual(
        (yield* notifications.listDestinations(scoped.credential)).destinations.map(({ id }) => id),
        ["generic"],
      );
      for (const attempt of [
        notifications.putDestination(scoped.credential, destination("relay-wide")),
        notifications.putDestination(
          scoped.credential,
          destination("ha", { environments: { kind: "selected", environmentIds: [environmentA] } }),
        ),
        notifications.deleteDestination(scoped.credential, "ha"),
      ]) {
        assert.equal((yield* Effect.flip(attempt))._tag, "RelayAccessDeniedError");
      }
      yield* notifications.putDestination(
        scoped.credential,
        destination("scoped", {
          environments: { kind: "selected", environmentIds: [environmentA] },
        }),
      );
      const reader = yield* pair(owner.credential, ["status.read"], [environmentA]);
      assert.equal(
        (yield* Effect.flip(
          notifications.putDestination(
            reader.credential,
            destination("reader", {
              environments: { kind: "selected", environmentIds: [environmentA] },
            }),
          ),
        ))._tag,
        "RelayAccessDeniedError",
      );

      for (let index = 3; index < 16; index++) {
        yield* notifications.putDestination(owner.credential, destination(`extra-${index}`));
      }
      assert.equal(
        (yield* Effect.flip(notifications.putDestination(owner.credential, destination("17th"))))
          ._tag,
        "RelayInputError",
      );
      yield* notifications.putDestination(owner.credential, destination("ha"));

      yield* notifications.deleteDestination(scoped.credential, "scoped");
      assert.notInclude(
        (yield* notifications.listDestinations(owner.credential)).destinations.map(({ id }) => id),
        "scoped",
      );
      assert.equal(
        (yield* Effect.flip(notifications.deleteDestination(owner.credential, "scoped")))._tag,
        "RelayInputError",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "claims each live occurrence once per destination and never retries uncertain sends",
  () =>
    Effect.gen(function* () {
      const { layer, sends, failures } = yield* harness();
      yield* Effect.gen(function* () {
        const relay = yield* RelayRuntime.RelayRuntime;
        const notifications = yield* RelayNotifications.RelayNotifications;
        const diagnostics = yield* RelayDiagnostics.RelayDiagnostics;
        const { sql } = yield* RelayStore.RelayStore;
        const owner = yield* setupOwner([environmentA, environmentB]);
        const scope = (environmentId: EnvironmentId) =>
          ({ kind: "selected", environmentIds: [environmentId] }) as const;
        for (const entry of [
          destination("every"),
          destination("a-failures", { events: ["failure"], environments: scope(environmentA) }),
          destination("disabled", { enabled: false }),
          destination("b-only", { environments: scope(environmentB) }),
          destination("unconfigured", { webhookUrl: "" }),
        ]) {
          yield* notifications.putDestination(owner.credential, entry);
        }
        failures.set(
          "a-failures",
          new ExternalNotificationError({ reason: "http-status", knownFailure: true }),
        );
        failures.set("b-only", new ExternalNotificationError({ reason: "timeout" }));

        yield* notifications.deliver(occurrence(environmentA, "occ-1", 0));
        const first = yield* drainSends(sends);
        assert.deepEqual(
          first.map(([id, event]) => [id, event.environmentId]),
          [["every", environmentA]],
        );
        yield* notifications.deliver(occurrence(environmentA, "occ-1", 0));
        yield* notifications.deliver(occurrence(environmentA, "occ-2", 0, "failure"));
        yield* notifications.deliver(occurrence(environmentB, "occ-3", 0));
        yield* notifications.deliver(occurrence(environmentB, "occ-3", 0));
        // Equal occurrence ids from another environment are a different occurrence.
        yield* notifications.deliver(occurrence(environmentB, "occ-1", 0));
        assert.deepEqual(
          (yield* drainSends(sends)).map(([id, event]) => [id, event.occurrenceId]),
          [
            ["every", "occ-2"],
            ["a-failures", "occ-2"],
            ["every", "occ-3"],
            ["b-only", "occ-3"],
            ["every", "occ-1"],
            ["b-only", "occ-1"],
          ],
        );

        const receipts = sql<{
          environment_id: string;
          occurrence_id: string;
          destination_id: string;
          status: string;
        }>`SELECT environment_id, occurrence_id, destination_id, status
        FROM relay_notification_receipts ORDER BY rowid`;
        assert.deepEqual(
          (yield* receipts).map((row) => Object.values(row).join(" ")),
          [
            "environment-a occ-1 every delivered",
            "environment-a occ-2 every delivered",
            "environment-a occ-2 a-failures failed",
            "environment-b occ-3 every delivered",
            "environment-b occ-3 b-only uncertain",
            "environment-b occ-1 every delivered",
            "environment-b occ-1 b-only uncertain",
          ],
        );
        const history = yield* diagnostics.list(owner.credential);
        assert.deepEqual(
          history.entries
            .map(({ kind, environmentId, destinationId, reason }) => [
              kind,
              environmentId,
              destinationId,
              reason,
            ])
            .reverse(),
          [
            ["external.delivered", environmentA, "every", undefined],
            ["external.delivered", environmentA, "every", undefined],
            ["external.failed", environmentA, "a-failures", "http-status"],
            ["external.delivered", environmentB, "every", undefined],
            ["external.uncertain", environmentB, "b-only", "timeout"],
            ["external.delivered", environmentB, "every", undefined],
            ["external.uncertain", environmentB, "b-only", "timeout"],
          ],
        );
        assert.notMatch(JSON.stringify(history), /secret|Private thread title|hooks\.example/u);

        yield* TestClock.adjust(120_001);
        yield* notifications.deliver(occurrence(environmentA, "occ-stale", 0));
        assert.deepEqual(yield* drainSends(sends), []);
        const [dropped] = (yield* diagnostics.list(owner.credential, { limit: 1 })).entries;
        assert.deepEqual(
          { kind: dropped?.kind, reason: dropped?.reason },
          { kind: "occurrence.dropped", reason: "stale" },
        );

        yield* relay.revokeEnvironment(owner.credential, environmentB);
        yield* notifications.deliver(occurrence(environmentB, "occ-4", 120_001));
        assert.deepEqual(yield* drainSends(sends), []);

        // Receipts age out after the retry window and are pruned by the next claim.
        yield* TestClock.adjust(7 * day);
        yield* notifications.deliver(occurrence(environmentA, "occ-1", 7 * day + 120_001));
        assert.deepEqual(
          (yield* drainSends(sends)).map(([id]) => id),
          ["every"],
        );
        assert.deepEqual(
          (yield* receipts).map((row) => Object.values(row).join(" ")),
          ["environment-a occ-1 every delivered"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("delivers RelayActivity occurrences as they arrive", () =>
  Effect.gen(function* () {
    const { layer, occurrences, sends } = yield* harness();
    yield* Effect.gen(function* () {
      const notifications = yield* RelayNotifications.RelayNotifications;
      const owner = yield* setupOwner([environmentA]);
      yield* notifications.putDestination(owner.credential, destination("every"));

      yield* Queue.offer(occurrences, occurrence(environmentA, "occ-1", 0));
      assert.equal((yield* Queue.take(sends)).event.occurrenceId, "occ-1");
      // A destination's queue is sequential, so the next send proves the duplicate was claimed.
      yield* Queue.offerAll(occurrences, [
        occurrence(environmentA, "occ-1", 0),
        occurrence(environmentA, "occ-2", 0),
      ]);
      assert.equal((yield* Queue.take(sends)).event.occurrenceId, "occ-2");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("drops queued occurrences whose generation lost the environment before the claim", () =>
  Effect.gen(function* () {
    const { layer, occurrences, sends, gates, revoked } = yield* harness();
    yield* Effect.gen(function* () {
      const notifications = yield* RelayNotifications.RelayNotifications;
      const diagnostics = yield* RelayDiagnostics.RelayDiagnostics;
      const owner = yield* setupOwner([environmentA]);
      yield* notifications.putDestination(owner.credential, destination("every"));
      const gate = yield* Deferred.make<void>();
      gates.set("every", gate);

      yield* Queue.offerAll(occurrences, [
        occurrence(environmentA, "occ-1", 0),
        occurrence(environmentA, "occ-2", 0),
      ]);
      assert.equal((yield* Queue.take(sends)).event.occurrenceId, "occ-1");
      // Revocation, takeover and lease expiry all end generation 1 while occ-2 waits.
      revoked.add(`${environmentA}/1`);
      yield* Deferred.succeed(gate, undefined);
      yield* Queue.offer(occurrences, occurrence(environmentA, "occ-3", 0, "completion", 2));
      assert.equal((yield* Queue.take(sends)).event.occurrenceId, "occ-3");
      assert.deepInclude(
        (yield* diagnostics.list(owner.credential)).entries.map(({ kind, reason }) => ({
          kind,
          reason,
        })),
        { kind: "occurrence.dropped", reason: "generation" },
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps delivering to other destinations while one destination hangs", () =>
  Effect.gen(function* () {
    const { layer, occurrences, sends, gates } = yield* harness();
    yield* Effect.gen(function* () {
      const notifications = yield* RelayNotifications.RelayNotifications;
      const owner = yield* setupOwner([environmentA]);
      yield* notifications.putDestination(owner.credential, destination("blackhole"));
      yield* notifications.putDestination(owner.credential, destination("fast"));
      gates.set("blackhole", yield* Deferred.make<void>());

      yield* Queue.offerAll(occurrences, [
        occurrence(environmentA, "occ-1", 0),
        occurrence(environmentA, "occ-2", 0),
      ]);
      const sent = yield* Effect.forEach([1, 2, 3], () => Queue.take(sends));
      assert.sameDeepMembers(
        sent.map(({ destination, event }) => `${destination.id}/${event.occurrenceId}`),
        ["blackhole/occ-1", "fast/occ-1", "fast/occ-2"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("test-sends from an enrolled environment past filters but not past authority", () =>
  Effect.gen(function* () {
    const { layer, sends, failures } = yield* harness();
    yield* Effect.gen(function* () {
      const notifications = yield* RelayNotifications.RelayNotifications;
      const diagnostics = yield* RelayDiagnostics.RelayDiagnostics;
      const owner = yield* setupOwner([environmentA, environmentB]);
      yield* notifications.putDestination(
        owner.credential,
        destination("quiet", {
          enabled: false,
          events: ["failure"],
          environments: { kind: "selected", environmentIds: [environmentA, environmentC] },
        }),
      );

      assert.deepEqual(
        yield* notifications.testDestination(owner.credential, "quiet", environmentA),
        {
          status: "delivered",
        },
      );
      const sent = yield* drainSends(sends);
      assert.deepEqual(
        sent.map(([id]) => id),
        ["quiet"],
      );
      assert.include(sent[0]?.[1], {
        eventType: "test",
        environmentId: environmentA,
        environmentName: "Env A",
      });

      for (const [destinationId, environmentId] of [
        ["quiet", environmentB],
        ["quiet", environmentC],
        ["missing", environmentA],
      ] as const) {
        assert.equal(
          (yield* Effect.flip(
            notifications.testDestination(owner.credential, destinationId, environmentId),
          ))._tag,
          "RelayInputError",
        );
      }
      const reader = yield* pair(owner.credential, ["status.read"], [environmentA]);
      assert.equal(
        (yield* Effect.flip(
          notifications.testDestination(reader.credential, "quiet", environmentA),
        ))._tag,
        "RelayAccessDeniedError",
      );
      assert.deepEqual(yield* drainSends(sends), []);

      failures.set("quiet", new ExternalNotificationError({ reason: "malformed-url" }));
      assert.deepEqual(
        yield* notifications.testDestination(owner.credential, "quiet", environmentA),
        {
          status: "failed",
          reason: "malformed-url",
        },
      );
      assert.deepEqual(
        (yield* diagnostics.list(owner.credential)).entries.map(({ kind, reason }) => [
          kind,
          reason,
        ]),
        [
          ["external.test.failed", "malformed-url"],
          ["external.test.delivered", undefined],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("sends nothing while frozen and never repeats an uncertain send after a move", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const archive = NodePath.join(root, "move.t3relay");
    const passphrase = "correct horse battery staple";
    const source = yield* harness(NodePath.join(root, "source"));
    yield* Effect.gen(function* () {
      const notifications = yield* RelayNotifications.RelayNotifications;
      const owner = yield* setupOwner([environmentA]);
      yield* notifications.putDestination(owner.credential, destination("hook"));
      source.failures.set("hook", new ExternalNotificationError({ reason: "timeout" }));
      yield* notifications.deliver(occurrence(environmentA, "occ-1", 0));
      assert.deepEqual(
        (yield* drainSends(source.sends)).map(([id]) => id),
        ["hook"],
      );
      yield* RelayMove.beginMove({ out: archive, passphrase, logN: 14 });
      yield* Effect.exit(notifications.deliver(occurrence(environmentA, "occ-2", 0)));
      assert.deepEqual(yield* drainSends(source.sends), []);
    }).pipe(Effect.provide(source.layer));

    const destinationHome = NodePath.join(root, "destination");
    const request = yield* RelayMove.stageMove({
      archive,
      passphrase,
      homeDirectory: destinationHome,
    });
    const receipt = yield* RelayMove.finalizeMove(request).pipe(
      Effect.provide(RelayStore.layer(NodePath.join(root, "source"))),
    );
    yield* RelayMove.activateMove({ homeDirectory: destinationHome, receipt });
    const moved = yield* harness(destinationHome);
    yield* Effect.gen(function* () {
      const notifications = yield* RelayNotifications.RelayNotifications;
      yield* notifications.deliver(occurrence(environmentA, "occ-1", 0));
      assert.deepEqual(yield* drainSends(moved.sends), []);
    }).pipe(Effect.provide(moved.layer));
  }),
);
