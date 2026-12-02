// @effect-diagnostics nodeBuiltinImport:off -- Each relay uses a disposable home directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { SelfHostedRelayDeviceId } from "@t3tools/contracts/selfHostedRelay";
import * as Effect from "effect/Effect";

import * as RelayRuntime from "./RelayRuntime.ts";

const makeHome = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-admin-"))),
  (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
);

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const expiresAt = "2099-01-01T00:00:00.000Z";
const selected = (...environmentIds: EnvironmentId[]) => ({
  kind: "selected" as const,
  environmentIds,
});

const setup = Effect.gen(function* () {
  const relay = yield* RelayRuntime.RelayRuntime;
  const owner = yield* relay.bootstrapOwner();
  for (const environmentId of [environmentA, environmentB]) {
    yield* relay.enrollEnvironment(owner.credential, { version: 1, environmentId, name: "Env" });
  }
  const pair = Effect.fn("RelayRuntimeAdminTest.pair")(function* (
    issuer: string,
    input: Omit<Parameters<typeof relay.issuePairing>[1], "version" | "expiresAt">,
  ) {
    const pairing = yield* relay.issuePairing(issuer, { version: 1, expiresAt, ...input });
    return yield* relay.redeemPairing(pairing.credential);
  });
  return { relay, owner, pair };
});

it.effect("lists grants and devices without secrets and only within the caller's grant", () =>
  Effect.gen(function* () {
    const homeDirectory = yield* makeHome;
    yield* Effect.gen(function* () {
      const { relay, owner, pair } = yield* setup;
      const reader = yield* pair(owner.credential, {
        subject: { kind: "client" },
        scope: { permissions: ["status.read"], environments: selected(environmentA) },
        label: "Laptop",
      });
      const pending = yield* relay.issuePairing(owner.credential, {
        version: 1,
        subject: { kind: "device", deviceId: SelfHostedRelayDeviceId.make("phone") },
        scope: { permissions: ["device.manageSelf"], environments: { kind: "all" } },
        expiresAt,
      });
      const revoked = yield* relay.issuePairing(owner.credential, {
        version: 1,
        subject: { kind: "client" },
        scope: { permissions: ["status.read"], environments: { kind: "all" } },
        expiresAt,
      });
      yield* relay.revokePairing(owner.credential, revoked.pairingId);
      const admin = yield* pair(owner.credential, {
        subject: { kind: "operator" },
        scope: {
          permissions: ["access.manage", "status.read", "device.manageEntitlement"],
          environments: selected(environmentA),
        },
      });
      // Paired but never entitled by an administrator.
      yield* pair(owner.credential, {
        subject: { kind: "device", deviceId: SelfHostedRelayDeviceId.make("watch") },
        scope: { permissions: ["device.manageSelf"], environments: { kind: "all" } },
      });
      for (const [deviceId, environments] of [
        ["phone", selected(environmentB)],
        ["tablet", selected(environmentA)],
      ] as const) {
        yield* relay.setDeviceEntitlement(owner.credential, {
          version: 1,
          deviceId: SelfHostedRelayDeviceId.make(deviceId),
          environments,
        });
      }

      const grants = yield* relay.listGrants(owner.credential);
      const byId = new Map(grants.map((grant) => [grant.grantId, grant]));
      assert.equal(byId.get(owner.sessionId)?.self, true);
      assert.equal(byId.get(owner.sessionId)?.state, "active");
      assert.equal(byId.get(reader.sessionId)?.label, "Laptop");
      assert.equal(byId.get(reader.sessionId)?.state, "active");
      assert.equal(byId.get(pending.pairingId)?.state, "pending");
      // Lists hold live grants only, so revoked history never pushes active grants out.
      assert.isFalse(byId.has(revoked.pairingId));
      const serialized = JSON.stringify(grants);
      for (const secret of [owner.credential, reader.credential, pending.credential]) {
        assert.isFalse(serialized.includes(secret));
      }
      assert.notMatch(serialized, /[a-f0-9]{64}/u);

      // A delegated administrator sees only what it issued, and devices inside its scope.
      assert.deepEqual(
        (yield* relay.listGrants(admin.credential)).map(({ grantId }) => grantId),
        [admin.sessionId],
      );
      assert.deepEqual(
        (yield* relay.listDevices(admin.credential)).map(({ deviceId }) => deviceId),
        ["tablet"],
      );
      assert.deepEqual(
        (yield* relay.listDevices(owner.credential)).map(({ deviceId }) => deviceId),
        ["phone", "tablet", "watch"],
      );
      // An unentitled device is visible relay-wide only, not to a one-environment reader.
      assert.deepEqual(
        (yield* relay.listDevices(reader.credential)).map(({ deviceId }) => deviceId),
        ["tablet"],
      );
      assert.equal(
        (yield* Effect.flip(relay.listGrants(reader.credential)))._tag,
        "RelayAccessDeniedError",
      );
    }).pipe(Effect.provide(RelayRuntime.relayRuntimeLayer({ homeDirectory })));
  }),
);

it.effect("turns forwarding off per environment and closes only its forwarded streams", () =>
  Effect.gen(function* () {
    const homeDirectory = yield* makeHome;
    yield* Effect.gen(function* () {
      const { relay, owner, pair } = yield* setup;
      const client = yield* pair(owner.credential, {
        subject: { kind: "client" },
        scope: { permissions: ["status.read", "forward"], environments: { kind: "all" } },
      });
      const publisher = yield* pair(owner.credential, {
        subject: { kind: "publisher", environmentId: environmentA },
        scope: { permissions: ["environment.tunnel"], environments: selected(environmentA) },
      });
      const scopedAdmin = yield* pair(owner.credential, {
        subject: { kind: "operator" },
        scope: { permissions: ["exposure.write"], environments: selected(environmentA) },
      });
      const forwardA = { kind: "forward", environmentId: environmentA } as const;
      const liveA = yield* relay.authorizeLive(client.credential, forwardA);
      const liveB = yield* relay.authorizeLive(client.credential, {
        kind: "forward",
        environmentId: environmentB,
      });
      const tunnel = yield* relay.authorizeLive(publisher.credential, {
        kind: "environment.tunnel",
        environmentId: environmentA,
      });

      // Unauthorized writes fail at the service: no exposure authority, or outside its scope.
      for (const [credential, environmentId] of [
        [client.credential, environmentA],
        [scopedAdmin.credential, environmentB],
      ] as const) {
        assert.equal(
          (yield* Effect.flip(relay.setForwarding(credential, environmentId, false)))._tag,
          "RelayAccessDeniedError",
        );
      }
      assert.isFalse(liveA.aborted);

      yield* relay.setForwarding(scopedAdmin.credential, environmentA, false);
      assert.isTrue(liveA.aborted);
      assert.isFalse(liveB.aborted);
      assert.isFalse(tunnel.aborted);
      assert.equal(
        (yield* Effect.flip(relay.authorizeLive(client.credential, forwardA)))._tag,
        "RelayAccessDeniedError",
      );
      // Re-enrolling the environment keeps the owner's choice.
      yield* relay.enrollEnvironment(owner.credential, {
        version: 1,
        environmentId: environmentA,
        name: "Renamed",
      });
      const [statusA] = (yield* relay.status(owner.credential, environmentA)).environments;
      assert.equal(statusA?.forwardingDisabled, true);
      assert.equal(statusA?.name, "Renamed");

      yield* relay.setForwarding(owner.credential, environmentA, true);
      const ownerLiveA = yield* relay.authorizeLive(client.credential, forwardA);
      assert.isFalse(ownerLiveA.aborted);
      const [enabledA] = (yield* relay.status(owner.credential, environmentA)).environments;
      assert.isUndefined(enabledA?.forwardingDisabled);

      // Guest access is off by default, requires exposure.write, and closing it aborts only guest streams.
      assert.equal(
        (yield* Effect.flip(relay.authorizeGuest(environmentA)))._tag,
        "RelayAccessDeniedError",
      );
      assert.equal(
        (yield* Effect.flip(relay.setGuestAccess(scopedAdmin.credential, environmentB, true)))._tag,
        "RelayAccessDeniedError",
      );
      yield* relay.setGuestAccess(scopedAdmin.credential, environmentA, true);
      const guestLiveA = yield* relay.authorizeGuest(environmentA);
      assert.isFalse(guestLiveA.aborted);
      yield* relay.setGuestAccess(scopedAdmin.credential, environmentA, false);
      assert.isTrue(guestLiveA.aborted);
      assert.isFalse(ownerLiveA.aborted);
      assert.equal(
        (yield* Effect.flip(relay.authorizeGuest(environmentA)))._tag,
        "RelayAccessDeniedError",
      );
    }).pipe(Effect.provide(RelayRuntime.relayRuntimeLayer({ homeDirectory })));
  }),
);
