// @effect-diagnostics nodeBuiltinImport:off -- Moves operate on real relay homes and kill disposable fixture processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { EnvironmentId } from "@t3tools/contracts";
import {
  SelfHostedRelayDeviceId,
  type SelfHostedRelayId,
} from "@t3tools/contracts/selfHostedRelay";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as RelayArchive from "./RelayArchive.ts";
import * as RelayHookIngress from "./RelayHookIngress.ts";
import * as RelayHookStore from "./RelayHookStore.ts";
import * as RelayMove from "./RelayMove.ts";
import * as RelayRuntime from "./RelayRuntime.ts";
import * as RelayStore from "./RelayStore.ts";

const passphrase = "correct horse battery staple";
const logN = 14;
const environmentId = EnvironmentId.make("environment-a");
const deviceId = SelfHostedRelayDeviceId.make("device-a");
const hook = { environmentId, hookId: "task-1" };
const capacity = { perHook: 10, perEnvironment: 10, bytesPerEnvironment: 1e6, totalBytes: 1e7 };
const delivery = (relayId: SelfHostedRelayId, deliveryId: string, receivedAt: number) => ({
  ...hook,
  relayId,
  deliveryId,
  receivedAt: DateTime.formatIso(DateTime.makeUnsafe(receivedAt)),
  method: "POST" as const,
  rawTarget: "/hooks/task-1",
  headers: { "content-type": "application/json" },
  body: new TextEncoder().encode("{}"),
});

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RelayMove.RelayMoveRequest));
const decodeReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(RelayMove.RelayMoveReceipt));

const runFixture = (mode: string, home: string, payload: string) => {
  const kill = Effect.sync(() => process.kill(process.pid, "SIGKILL"));
  const store = RelayStore.layer(home);
  switch (mode) {
    case "finalize-before-commit":
      return RelayMove.finalizeMove(decodeRequest(payload), { beforeCommit: kill }).pipe(
        Effect.provide(store),
        Effect.asVoid,
      );
    case "finalize-after-commit":
      return RelayMove.finalizeMove(decodeRequest(payload), { afterCommit: kill }).pipe(
        Effect.provide(store),
        Effect.asVoid,
      );
    default: {
      // `activate:N` dies after the Nth rename: 1 moves the operator files, 2 lands the database
      // before cleanup. `activate:0` dies before the journal is written.
      const boundary = Number(mode.split(":")[1]);
      let renamed = 0;
      const die = () => process.kill(process.pid, "SIGKILL");
      return RelayMove.activateMove({
        homeDirectory: home,
        receipt: decodeReceipt(payload),
        beforeJournal: () => (boundary === 0 ? die() : undefined),
        afterRename: () => (++renamed === boundary ? die() : undefined),
      }).pipe(Effect.asVoid);
    }
  }
};

if (process.argv[2] === "--relay-move-fixture") {
  const [, , , mode, home, payload] = process.argv;
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Standalone subprocess entry point.
  await Effect.runPromise(Effect.orDie(runFixture(mode!, home!, payload!)));
} else {
  const { assert, it } = await import("@effect/vitest");
  const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
  const crashFixture = (mode: string, home: string, payload: object) =>
    Effect.promise(() =>
      execFile(process.execPath, [
        NodeURL.fileURLToPath(import.meta.url),
        "--relay-move-fixture",
        mode,
        home,
        JSON.stringify(payload),
      ]).then(
        () => "exited",
        (error: { signal?: string }) => error.signal,
      ),
    );

  const temporaryDirectory = Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-move-"))),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );

  type Services = RelayRuntime.RelayRuntime | RelayStore.RelayStore | RelayHookStore.RelayHookStore;
  const withRelay = <A, E>(homeDirectory: string, use: Effect.Effect<A, E, Services>) =>
    Effect.scoped(
      Effect.flatMap(
        Layer.build(
          RelayHookStore.layer.pipe(
            Layer.provideMerge(RelayRuntime.relayRuntimeLayer({ homeDirectory })),
          ),
        ),
        (context) => Effect.provideContext(use, context),
      ),
    );
  const offline = <A, E>(homeDirectory: string, use: Effect.Effect<A, E, RelayStore.RelayStore>) =>
    Effect.provide(use, RelayStore.layer(homeDirectory));

  /** A source relay with an owner, an enrolled publisher, a device, held and recorded hooks. */
  const seedSource = Effect.fn("RelayMoveTest.seedSource")(function* (home: string) {
    return yield* withRelay(
      home,
      Effect.gen(function* () {
        const relay = yield* RelayRuntime.RelayRuntime;
        const hooks = yield* RelayHookStore.RelayHookStore;
        const store = yield* RelayStore.RelayStore;
        const owner = yield* relay.bootstrapOwner();
        const now = yield* Clock.currentTimeMillis;
        yield* relay.enrollEnvironment(owner.credential, {
          version: 1,
          environmentId,
          name: "Laptop",
        });
        const pairing = yield* relay.issuePairing(owner.credential, {
          version: 1,
          subject: { kind: "device", deviceId },
          scope: { permissions: ["discovery.read"], environments: { kind: "all" } },
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
        const device = yield* relay.redeemPairing(pairing.credential);
        yield* relay.setHookPolicy(owner.credential, { ...hook, enabled: true, holdEnabled: true });
        const policy = yield* Effect.scoped(relay.authorizeHook(hook));
        assert.equal(
          yield* hooks.hold(
            delivery(owner.relayId, "held-1", now),
            now,
            policy!.revision,
            capacity,
          ),
          "held",
        );
        // Committed at the destination but the sender never saw the reply.
        yield* hooks.record(delivery(owner.relayId, "admitted-1", now), {
          kind: "admitted",
          status: 202,
        });
        yield* store.sql`INSERT INTO relay_notification_receipts
          (environment_id, occurrence_id, destination_id, status, claimed_at)
          VALUES (${environmentId}, 'occurrence-1', 'destination-1', 'uncertain', 0)`;
        return { owner, device };
      }),
    );
  });

  const writeOperatorConfig = (root: string) =>
    Effect.promise(async () => {
      const config = NodePath.join(root, "operator");
      await NodeFSP.mkdir(config, { mode: 0o700 });
      await NodeFSP.writeFile(NodePath.join(config, "tls.pem"), "pinned certificate", {
        mode: 0o600,
      });
      await NodeFSP.writeFile(
        NodePath.join(config, "forwarding.json"),
        JSON.stringify({ control: { certPath: "tls.pem" } }),
      );
      return config;
    });

  const begin = (home: string, archive: string, forwardingConfigPath?: string) =>
    withRelay(
      home,
      RelayMove.beginMove({
        out: archive,
        passphrase,
        logN,
        ...(forwardingConfigPath === undefined ? {} : { forwardingConfigPath }),
      }),
    );

  it.effect("moves a relay with its identity, grants, held hooks and receipts", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const source = NodePath.join(root, "embedded");
      const destination = NodePath.join(root, "standalone");
      const archive = NodePath.join(root, "move.t3relay");
      const config = yield* writeOperatorConfig(root);
      const { owner, device } = yield* seedSource(source);

      const began = yield* withRelay(
        source,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          const hooks = yield* RelayHookStore.RelayHookStore;
          const began = yield* RelayMove.beginMove({
            out: archive,
            passphrase,
            logN,
            forwardingConfigPath: NodePath.join(config, "forwarding.json"),
          });
          // Reads keep working; every writer is refused without closing the runtime.
          assert.deepEqual((yield* relay.status(owner.credential)).lifecycle, {
            state: "frozen",
            moveNonce: began.nonce,
          });
          const moving = { _tag: "RelayStorageError", reason: "moving" } as const;
          assert.deepInclude(
            yield* Effect.flip(
              relay.issuePairing(owner.credential, {
                version: 1,
                subject: { kind: "operator" },
                scope: { permissions: ["status.read"], environments: { kind: "all" } },
                expiresAt: "2099-01-01T00:00:00.000Z",
              }),
            ),
            moving,
          );
          assert.deepInclude(yield* Effect.flip(Effect.scoped(relay.authorizeHook(hook))), moving);
          assert.deepInclude(
            yield* Effect.flip(
              hooks.record(delivery(owner.relayId, "late", 0), { kind: "admitted", status: 202 }),
            ),
            moving,
          );
          assert.deepInclude(
            yield* Effect.flip(relay.revokeEnvironment(owner.credential, environmentId)),
            moving,
          );
          yield* relay.authenticate(device.credential);
          return began;
        }),
      );
      // A restart stays frozen.
      yield* withRelay(
        source,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          assert.deepInclude(
            yield* Effect.flip(relay.revokeSession(owner.credential, device.sessionId)),
            {
              reason: "moving",
            },
          );
        }),
      );

      const request = yield* RelayMove.stageMove({
        archive,
        passphrase,
        homeDirectory: destination,
      });
      assert.deepInclude(request, {
        relayId: owner.relayId,
        nonce: began.nonce,
        archiveDigest: began.archiveDigest,
      });
      const receipt = yield* offline(source, RelayMove.finalizeMove(request));
      // The finalized source refuses to serve the identity it handed over.
      assert.deepInclude(yield* Effect.flip(withRelay(source, RelayRuntime.RelayRuntime)), {
        _tag: "RelayStorageError",
        reason: "moved",
      });
      assert.deepInclude(yield* Effect.flip(offline(source, RelayMove.abortMove())), {
        _tag: "RelayMoveError",
        reason: "finalized",
      });

      yield* RelayMove.activateMove({ homeDirectory: destination, receipt });
      yield* withRelay(
        destination,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          const hooks = yield* RelayHookStore.RelayHookStore;
          const store = yield* RelayStore.RelayStore;
          // Same identity and generation: no re-pairing or re-enrollment.
          const status = yield* relay.status(owner.credential);
          assert.equal(status.relayId, owner.relayId);
          assert.deepEqual(status.lifecycle, { state: "arrived", moveNonce: began.nonce });
          assert.deepEqual(
            (yield* relay.discoverEnvironments(device.credential)).map(
              (entry) => entry.environmentId,
            ),
            [environmentId],
          );
          // The held hook is delivered exactly once from here, under its original identity.
          const due = yield* hooks.due(0);
          assert.equal(due?.deliveryId, "held-1");
          assert.deepEqual(yield* hooks.beginAttempt(due!), { possiblyAdmitted: false });
          yield* hooks.finish("held-1", { kind: "admitted", status: 202 });
          assert.equal(yield* hooks.due(0), null);
          // A replay of a committed delivery is answered from its receipt.
          assert.deepEqual(yield* hooks.getOutcome("admitted-1"), {
            kind: "admitted",
            status: 202,
          });
          const [receiptRow] = yield* store.sql<{ status: string }>`
            SELECT status FROM relay_notification_receipts WHERE occurrence_id = 'occurrence-1'`;
          assert.equal(receiptRow?.status, "uncertain");
          // Intake reopens on the destination.
          yield* relay.setHookPolicy(owner.credential, {
            ...hook,
            enabled: true,
            holdEnabled: false,
          });
        }),
      );
      const manifest = JSON.parse(
        yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(destination, "config", "forwarding.json"), "utf8"),
        ),
      );
      assert.deepEqual(manifest, { control: { certPath: "files/0-tls.pem" } });
      assert.equal(
        yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(destination, "config", "files", "0-tls.pem"), "utf8"),
        ),
        "pinned certificate",
      );
      const leftovers = yield* Effect.promise(() => NodeFSP.readdir(destination));
      assert.deepEqual(leftovers.sort(), ["config", "relay.sqlite"]);

      // Reverse move after destination intake carries the new state to a fresh home.
      const back = NodePath.join(root, "embedded-again");
      const reverseArchive = NodePath.join(root, "reverse.t3relay");
      yield* begin(destination, reverseArchive);
      const reverseRequest = yield* RelayMove.stageMove({
        archive: reverseArchive,
        passphrase,
        homeDirectory: back,
      });
      const reverseReceipt = yield* offline(destination, RelayMove.finalizeMove(reverseRequest));
      yield* RelayMove.activateMove({ homeDirectory: back, receipt: reverseReceipt });
      yield* withRelay(
        back,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          assert.deepEqual(yield* relay.getHookPolicy(owner.credential, hook), {
            ...hook,
            enabled: true,
            holdEnabled: false,
          });
        }),
      );
    }),
  );

  it.effect("binds the receipt to one staged installation", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const source = NodePath.join(root, "source");
      const archive = NodePath.join(root, "move.t3relay");
      const first = NodePath.join(root, "first");
      const second = NodePath.join(root, "second");
      yield* seedSource(source);
      yield* begin(source, archive);
      const firstRequest = yield* RelayMove.stageMove({
        archive,
        passphrase,
        homeDirectory: first,
      });
      const secondRequest = yield* RelayMove.stageMove({
        archive,
        passphrase,
        homeDirectory: second,
      });
      assert.equal(firstRequest.archiveDigest, secondRequest.archiveDigest);
      assert.notEqual(firstRequest.activationPublicKey, secondRequest.activationPublicKey);

      assert.deepInclude(
        yield* Effect.flip(
          offline(
            source,
            RelayMove.finalizeMove({ ...firstRequest, archiveDigest: "0".repeat(64) }),
          ),
        ),
        { reason: "mismatch" },
      );
      const receipt = yield* offline(source, RelayMove.finalizeMove(firstRequest));
      // Retrying for the same destination reissues the same receipt; another is refused.
      assert.deepEqual(yield* offline(source, RelayMove.finalizeMove(firstRequest)), receipt);
      assert.deepInclude(
        yield* Effect.flip(offline(source, RelayMove.finalizeMove(secondRequest))),
        {
          reason: "other-destination",
        },
      );

      const mismatch = { _tag: "RelayMoveError", reason: "mismatch" } as const;
      // A copied receipt cannot activate another installation.
      assert.deepInclude(
        yield* Effect.flip(RelayMove.activateMove({ homeDirectory: second, receipt })),
        mismatch,
      );
      assert.deepInclude(
        yield* Effect.flip(
          RelayMove.activateMove({
            homeDirectory: second,
            receipt: { ...receipt, activationPublicKey: secondRequest.activationPublicKey },
          }),
        ),
        mismatch,
      );
      assert.deepInclude(
        yield* Effect.flip(
          RelayMove.activateMove({
            homeDirectory: first,
            receipt: {
              ...receipt,
              signature: receipt.signature.replace(/^./u, (c) => (c === "A" ? "B" : "A")),
            },
          }),
        ),
        mismatch,
      );
      const unstaged = NodePath.join(root, "unstaged");
      yield* Effect.promise(() => NodeFSP.mkdir(unstaged, { mode: 0o700 }));
      assert.deepInclude(
        yield* Effect.flip(RelayMove.activateMove({ homeDirectory: unstaged, receipt })),
        { reason: "not-staged" },
      );
      // Neither refused home can serve a relay.
      assert.deepInclude(yield* Effect.flip(withRelay(second, RelayRuntime.RelayRuntime)), {
        reason: "invalid-state",
      });
      yield* RelayMove.activateMove({ homeDirectory: first, receipt });
    }),
  );

  it.effect("aborts exclusively of finalize and leaves the archive for inactive recovery", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const source = NodePath.join(root, "source");
      const archive = NodePath.join(root, "move.t3relay");
      const destination = NodePath.join(root, "destination");
      const { owner, device } = yield* seedSource(source);
      yield* begin(source, archive);
      const request = yield* RelayMove.stageMove({
        archive,
        passphrase,
        homeDirectory: destination,
      });

      // Racing on a second source: exactly one of abort and finalize commits.
      const racing = NodePath.join(root, "racing");
      const racingArchive = NodePath.join(root, "racing.t3relay");
      yield* seedSource(racing);
      yield* begin(racing, racingArchive);
      const racingRequest = yield* RelayMove.stageMove({
        archive: racingArchive,
        passphrase,
        homeDirectory: NodePath.join(root, "racing-destination"),
      });
      const outcomes = yield* offline(
        racing,
        Effect.all(
          [
            Effect.result(RelayMove.finalizeMove(racingRequest)),
            Effect.result(RelayMove.abortMove()),
          ],
          { concurrency: "unbounded" },
        ),
      );
      assert.deepEqual(outcomes.map((outcome) => outcome._tag).sort(), ["Failure", "Success"]);

      yield* offline(source, RelayMove.abortMove());
      assert.deepInclude(yield* Effect.flip(offline(source, RelayMove.finalizeMove(request))), {
        reason: "not-frozen",
      });
      // The source resumes intake: a new hold, an attempt the destination may have admitted,
      // a backup, and then a revocation the backup cannot know about.
      const backup = NodePath.join(root, "backup.t3relay");
      yield* TestClock.adjust("12 hours");
      yield* withRelay(
        source,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          const hooks = yield* RelayHookStore.RelayHookStore;
          assert.deepEqual((yield* relay.status(owner.credential)).lifecycle, {
            state: "aborted",
            moveNonce: request.nonce,
          });
          const now = yield* Clock.currentTimeMillis;
          const policy = yield* Effect.scoped(relay.authorizeHook(hook));
          assert.equal(
            yield* hooks.hold(
              delivery(owner.relayId, "held-2", now),
              now,
              policy!.revision,
              capacity,
            ),
            "held",
          );
          const attempt = yield* hooks.due(now);
          assert.equal(attempt?.deliveryId, "held-1");
          yield* hooks.postpone("held-1", now + 1, false);
          const unconfirmed = yield* hooks.due(now);
          assert.equal(unconfirmed?.deliveryId, "held-2");
          yield* hooks.beginAttempt(unconfirmed!);
          yield* RelayArchive.exportArchive({ out: backup, passphrase, kind: "backup", logN });
          yield* relay.revokeSession(owner.credential, device.sessionId);
        }),
      );

      // An aborted move archive never restores: only `move stage` can open it.
      assert.deepInclude(
        yield* Effect.flip(
          RelayArchive.restoreArchive({
            archive,
            passphrase,
            homeDirectory: NodePath.join(root, "from-move"),
          }),
        ),
        { _tag: "RelayArchiveError", reason: "move-archive" },
      );

      // The stale backup restores inactive; activation retires every old credential.
      yield* TestClock.adjust("13 hours");
      const recovered = NodePath.join(root, "recovered");
      yield* RelayArchive.restoreArchive({ archive: backup, passphrase, homeDirectory: recovered });
      assert.deepInclude(yield* Effect.flip(withRelay(recovered, RelayRuntime.RelayRuntime)), {
        reason: "recovery-pending",
      });
      const fresh = yield* Effect.scoped(
        Effect.flatMap(
          Layer.build(RelayRuntime.relayRuntimeLayer({ homeDirectory: recovered, recovery: true })),
          (context) =>
            Effect.provideContext(
              Effect.flatMap(RelayRuntime.RelayRuntime, (relay) => relay.recoverOwner()),
              context,
            ),
        ),
      );
      yield* withRelay(
        recovered,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          const hooks = yield* RelayHookStore.RelayHookStore;
          for (const stale of [owner.credential, device.credential]) {
            assert.deepInclude(yield* Effect.flip(relay.authenticate(stale)), {
              _tag: "RelayAuthenticationError",
            });
          }
          assert.equal((yield* relay.status(fresh.credential)).lifecycle, undefined);
          // Expired work is discarded; unexpired holds wait, disabled, for the owner.
          assert.equal((yield* hooks.getOutcome("held-1"))?.status, 410);
          yield* hooks.sweep();
          assert.deepEqual(yield* hooks.getOutcome("held-2"), { kind: "held", status: 202 });
          const now = yield* Clock.currentTimeMillis;
          assert.equal(yield* hooks.due(now), null);
          assert.equal(yield* Effect.scoped(relay.authorizeHook(hook)), null);
          assert.deepEqual(yield* relay.getHookPolicy(fresh.credential, hook), {
            ...hook,
            enabled: false,
            holdEnabled: true,
          });
          yield* relay.setHookPolicy(fresh.credential, {
            ...hook,
            enabled: true,
            holdEnabled: true,
          });
          // The possibly admitted attempt redelivers under its identity for the destination to dedupe.
          const redelivery = yield* hooks.due(now);
          assert.equal(redelivery?.deliveryId, "held-2");
          assert.deepEqual(yield* hooks.beginAttempt(redelivery!), { possiblyAdmitted: true });
        }),
      );
    }),
  );

  type Deliver = (
    delivery: RelayHookIngress.RelayHookDelivery,
  ) => Effect.Effect<RelayHookIngress.RelayHookDeliveryResult>;
  /** The relay with its real hook ingress, policies resolved the way the application does. */
  const withIngress = <A, E>(
    homeDirectory: string,
    deliver: Deliver,
    use: Effect.Effect<A, E, Services | RelayHookIngress.RelayHookIngress>,
  ) =>
    withRelay(
      homeDirectory,
      Effect.gen(function* () {
        const relay = yield* RelayRuntime.RelayRuntime;
        const context = yield* Layer.build(
          RelayHookIngress.layer({
            resolvePolicy: (target) =>
              relay.authorizeHook(target).pipe(
                Effect.catchTags({
                  RelayAccessDeniedError: () => Effect.succeed(null),
                  RelayAuthenticationError: () => Effect.succeed(null),
                  RelayInputError: () => Effect.succeed(null),
                  RelayRuntimeStateError: (cause) =>
                    Effect.fail(new RelayStore.RelayStorageError({ reason: "io", cause })),
                }),
              ),
            deliver,
          }),
        );
        return yield* Effect.provideContext(use, context);
      }).pipe(Effect.scoped),
    );
  const hookRequest = {
    ...hook,
    method: "POST",
    rawTarget: "/api/relay-hooks/task-1/token",
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode("{}"),
  };

  it.effect("freezes intake and every writer, including tables created after the freeze", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const source = NodePath.join(root, "source");
      const moving = { _tag: "RelayStorageError", reason: "moving" } as const;
      const owner = yield* withRelay(
        source,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          const owner = yield* relay.bootstrapOwner();
          yield* relay.enrollEnvironment(owner.credential, {
            version: 1,
            environmentId,
            name: "A",
          });
          yield* relay.setHookPolicy(owner.credential, {
            ...hook,
            enabled: true,
            holdEnabled: true,
          });
          return owner;
        }),
      );
      const operatorScope = {
        version: 1,
        subject: { kind: "operator" },
        scope: { permissions: ["status.read"], environments: { kind: "all" } },
        expiresAt: "2099-01-01T00:00:00.000Z",
      } as const;

      // A home whose hook table does not exist yet when it freezes.
      const late = NodePath.join(root, "late");
      yield* Effect.scoped(
        Effect.flatMap(
          Layer.build(RelayRuntime.relayRuntimeLayer({ homeDirectory: late })),
          (context) =>
            Effect.provideContext(
              RelayMove.beginMove({ out: NodePath.join(root, "late.t3relay"), passphrase, logN }),
              context,
            ),
        ),
      );
      yield* withRelay(
        late,
        Effect.flatMap(RelayHookStore.RelayHookStore, (hooks) =>
          Effect.flip(
            hooks.record(delivery(owner.relayId, "late", 0), { kind: "admitted", status: 202 }),
          ),
        ).pipe(Effect.map((error) => assert.deepInclude(error, moving))),
      );

      yield* withIngress(
        source,
        () => Effect.succeed({ kind: "retry", status: 503, possiblyAdmitted: false }),
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          const ingress = yield* RelayHookIngress.RelayHookIngress;
          // A manifest that cannot be read fails before the freeze.
          assert.deepInclude(
            yield* Effect.flip(
              RelayMove.beginMove({
                passphrase,
                logN,
                forwardingConfigPath: NodePath.join(root, "missing.json"),
              }),
            ),
            { _tag: "RelayArchiveError" },
          );
          assert.equal((yield* relay.status(owner.credential)).lifecycle, undefined);
          yield* relay.issuePairing(owner.credential, operatorScope);

          // A failure after the freeze leaves it frozen until the abort.
          assert.deepInclude(
            yield* Effect.flip(
              RelayMove.beginMove({
                out: NodePath.join(root, "missing", "move.t3relay"),
                passphrase,
                logN,
              }),
            ),
            { _tag: "RelayArchiveError" },
          );
          assert.equal((yield* relay.status(owner.credential)).lifecycle?.state, "frozen");
          assert.deepInclude(
            yield* Effect.flip(relay.issuePairing(owner.credential, operatorScope)),
            moving,
          );
          assert.deepEqual(yield* Effect.scoped(ingress.receive(hookRequest)), {
            kind: "storage",
            status: 503,
            retryAfter: "60",
          });
          assert.deepInclude(yield* Effect.flip(relay.pushHandoff(0, Effect.void)), {
            _tag: "RelayRuntimeStateError",
            reason: "unavailable",
          });

          yield* RelayMove.abortMove();
          yield* relay.issuePairing(owner.credential, operatorScope);
          assert.equal((yield* Effect.scoped(ingress.receive(hookRequest))).kind, "held");
        }),
      );
    }),
  );

  it.effect("delivers a webhook in flight at the freeze once after the move", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const source = NodePath.join(root, "source");
      const destination = NodePath.join(root, "destination");
      const archive = NodePath.join(root, "move.t3relay");
      yield* withRelay(
        source,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          const owner = yield* relay.bootstrapOwner();
          yield* relay.enrollEnvironment(owner.credential, {
            version: 1,
            environmentId,
            name: "A",
          });
          yield* relay.setHookPolicy(owner.credential, {
            ...hook,
            enabled: true,
            holdEnabled: true,
          });
        }),
      );
      // The environment admits each delivery identity once and answers retries from its receipt.
      const receipts = new Map<string, RelayHookIngress.RelayHookDeliveryResult>();
      const attempts: Array<string> = [];
      const destinationDeliver: Deliver = (delivery) =>
        Effect.sync(() => {
          attempts.push(delivery.deliveryId);
          const known = receipts.get(delivery.deliveryId);
          if (known) return known;
          const admitted = { kind: "admitted", status: 202 } as const;
          receipts.set(delivery.deliveryId, admitted);
          return admitted;
        });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let reachable = false;
      const deliveryId = yield* withIngress(
        source,
        (delivery) =>
          reachable
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(destinationDeliver(delivery)),
              )
            : Effect.succeed({ kind: "retry", status: 503, possiblyAdmitted: false }),
        Effect.gen(function* () {
          const ingress = yield* RelayHookIngress.RelayHookIngress;
          const held = yield* Effect.scoped(ingress.receive(hookRequest));
          assert.equal(held.kind, "held");
          yield* TestClock.adjust("10 seconds");
          reachable = true;
          const dispatch = yield* Effect.forkChild(Effect.exit(ingress.dispatchDue()));
          yield* Deferred.await(started);
          // The move freezes while the destination is admitting the delivery.
          yield* RelayMove.beginMove({ out: archive, passphrase, logN });
          yield* Deferred.succeed(release, undefined);
          // The admitted reply cannot be recorded on the frozen source.
          const dispatched = yield* Fiber.join(dispatch);
          assert.equal(dispatched._tag, "Failure");
          return held.kind === "held" ? held.deliveryId : "";
        }),
      );
      assert.equal(receipts.size, 1);

      const request = yield* RelayMove.stageMove({
        archive,
        passphrase,
        homeDirectory: destination,
      });
      const receipt = yield* offline(source, RelayMove.finalizeMove(request));
      yield* RelayMove.activateMove({ homeDirectory: destination, receipt });
      yield* withIngress(
        destination,
        destinationDeliver,
        Effect.gen(function* () {
          const ingress = yield* RelayHookIngress.RelayHookIngress;
          const hooks = yield* RelayHookStore.RelayHookStore;
          yield* TestClock.adjust("10 seconds");
          yield* ingress.dispatchDue();
          yield* ingress.dispatchDue();
          assert.deepEqual(yield* hooks.getOutcome(deliveryId), { kind: "admitted", status: 202 });
          assert.equal(yield* hooks.due(Number.MAX_SAFE_INTEGER), null);
        }),
      );
      // Two attempts of one identity; the environment admitted it once.
      assert.deepEqual(
        attempts.filter((id) => id === deliveryId),
        [deliveryId, deliveryId],
      );
      assert.equal(receipts.size, 1);
    }),
  );

  it.live("finishes a finalize or activation interrupted by process death", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const source = NodePath.join(root, "source");
      const archive = NodePath.join(root, "move.t3relay");
      const destination = NodePath.join(root, "destination");
      const { owner, device } = yield* seedSource(source);
      const config = yield* writeOperatorConfig(root);
      yield* begin(source, archive, NodePath.join(config, "forwarding.json"));
      const request = yield* RelayMove.stageMove({
        archive,
        passphrase,
        homeDirectory: destination,
      });

      assert.equal(yield* crashFixture("finalize-before-commit", source, request), "SIGKILL");
      assert.equal(
        (yield* offline(
          source,
          Effect.flatMap(RelayStore.RelayStore, (store) => store.lifecycle),
        ))?.state,
        "frozen",
      );
      assert.equal(yield* crashFixture("finalize-after-commit", source, request), "SIGKILL");
      assert.deepInclude(yield* Effect.flip(withRelay(source, RelayRuntime.RelayRuntime)), {
        reason: "moved",
      });
      const receipt = yield* offline(source, RelayMove.finalizeMove(request));

      assert.equal(yield* crashFixture("activate:1", destination, receipt), "SIGKILL");
      const entries = yield* Effect.promise(() => NodeFSP.readdir(destination));
      assert.includeMembers(entries, [".activating", "config"]);
      assert.notInclude(entries, "relay.sqlite");
      // Starting the relay completes the journal with the moved identity intact.
      yield* withRelay(
        destination,
        Effect.gen(function* () {
          const relay = yield* RelayRuntime.RelayRuntime;
          yield* relay.authenticate(device.credential);
          assert.deepEqual((yield* relay.status(owner.credential)).lifecycle, {
            state: "arrived",
            moveNonce: request.nonce,
          });
        }),
      );

      // The other boundaries: before the journal, and after the database landed but before cleanup.
      for (const boundary of [0, 2]) {
        const home = NodePath.join(root, `boundary-${boundary}`);
        const from = NodePath.join(root, `boundary-source-${boundary}`);
        const boundaryArchive = NodePath.join(root, `boundary-${boundary}.t3relay`);
        const seeded = yield* seedSource(from);
        yield* begin(from, boundaryArchive, NodePath.join(config, "forwarding.json"));
        const boundaryRequest = yield* RelayMove.stageMove({
          archive: boundaryArchive,
          passphrase,
          homeDirectory: home,
        });
        const boundaryReceipt = yield* offline(from, RelayMove.finalizeMove(boundaryRequest));
        assert.equal(yield* crashFixture(`activate:${boundary}`, home, boundaryReceipt), "SIGKILL");
        const left = yield* Effect.promise(() => NodeFSP.readdir(home));
        if (boundary === 0) {
          assert.notInclude(left, ".activating");
          // Not activated: the staged home cannot start a relay on its own.
          assert.deepInclude(yield* Effect.flip(withRelay(home, RelayRuntime.RelayRuntime)), {
            reason: "invalid-state",
          });
        } else {
          assert.includeMembers(left, [".activating", "relay.sqlite", "move-stage.json"]);
        }
        // Retrying the same command finishes the move.
        yield* RelayMove.activateMove({ homeDirectory: home, receipt: boundaryReceipt });
        assert.deepEqual((yield* Effect.promise(() => NodeFSP.readdir(home))).sort(), [
          "config",
          "relay.sqlite",
        ]);
        yield* withRelay(
          home,
          Effect.flatMap(RelayRuntime.RelayRuntime, (relay) =>
            relay.authenticate(seeded.device.credential),
          ),
        );
      }
    }),
  );
}
