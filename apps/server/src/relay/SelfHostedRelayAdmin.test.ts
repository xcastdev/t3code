// @effect-diagnostics nodeBuiltinImport:off -- Each relay uses a disposable home directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  formatSelfHostedRelayPairingLink,
  SelfHostedRelayId,
} from "@t3tools/contracts/selfHostedRelay";
import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import * as SelfHostedRelayAdmin from "./SelfHostedRelayAdmin.ts";
import * as SelfHostedRelayHttp from "./SelfHostedRelayHttp.ts";

const environmentA = EnvironmentId.make("environment-a");

const makeAdmin = Effect.fn("SelfHostedRelayAdminTest.makeAdmin")(function* (
  homeDirectory: string,
  embeddedPort: number | null,
) {
  const secrets = new Map<string, Uint8Array>();
  const secretStore = ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
    set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
    create: (name, value) => Effect.sync(() => void secrets.set(name, value)),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) => Effect.sync(() => void secrets.delete(name)),
  });
  const config = Layer.effect(
    ServerConfig,
    Effect.map(ServerConfig, (base) => ({
      ...base,
      ...(embeddedPort === null ? {} : { selfHostedRelay: { homeDirectory, port: embeddedPort } }),
    })),
  ).pipe(Layer.provide(ServerConfig.layerTest(homeDirectory, { prefix: "relay-admin" })));
  const adminContext = yield* Layer.build(
    SelfHostedRelayAdmin.layer.pipe(
      Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secretStore)),
      Layer.provide(config),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(NodeServices.layer),
    ),
  );
  const admin = Context.get(adminContext, SelfHostedRelayAdmin.SelfHostedRelayAdmin);
  const overview = admin
    .read({ kind: "overview" })
    .pipe(Effect.map((result) => (result.kind === "overview" ? result.overview : null)));
  return { admin, overview, secrets };
});

const makeHome = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-admin-"))),
  (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
);

/** Serves `routes` on loopback and returns the origin the relay answers to. */
const listening = (context: Context.Context<HttpServer.HttpServer>) => {
  const { address } = Context.get(context, HttpServer.HttpServer);
  // The test server listens on every interface; the relay answers loopback Hosts only.
  const port = address._tag === "UnixPathAddress" ? 0 : address.port;
  return { origin: `http://127.0.0.1:${port}`, port };
};

const serve = Effect.fn("SelfHostedRelayAdminTest.serve")(function* <E>(
  routes: Layer.Layer<never, E, HttpRouter.HttpRouter>,
) {
  const context = yield* Layer.build(
    HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  return listening(context);
});

const setup = Effect.fn("SelfHostedRelayAdminTest.setup")(function* (embedded: boolean) {
  const homeDirectory = yield* makeHome;
  const context = yield* Layer.build(
    HttpRouter.serve(SelfHostedRelayHttp.layer(), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(relayRuntimeLayer({ homeDirectory })),
    ),
  );
  const { origin, port } = listening(context);
  const relay = Context.get(context, RelayRuntime);
  return { relay, origin, ...(yield* makeAdmin(homeDirectory, embedded ? port : null)) };
});

const prefix = "/api/self-hosted-relay/v1";

it.effect("bootstraps and follows the embedded relay without handing its owner elsewhere", () =>
  Effect.gen(function* () {
    const { relay, admin, overview, origin, secrets } = yield* setup(true);
    const { relayId } = yield* relay.localStatus();
    yield* admin.attachEmbedded(
      { origin, relayId, state: "uninitialized" },
      relay.bootstrapOwner(),
    );
    const link = (yield* overview)?.link;
    assert.equal(link?.health, "ok");
    assert.isTrue(link?.embedded);
    assert.isTrue(link?.bootstrappedOwner);
    assert.equal(link?.grant?.subject.kind, "operator");
    const owner = (yield* admin.read({ kind: "grants" })).kind === "grants";
    assert.isTrue(owner);
    yield* relay.enrollEnvironment(
      JSON.parse(new TextDecoder().decode([...secrets.values()][0])).credential,
      { version: 1, environmentId: environmentA, name: "A" },
    );

    yield* admin.write({ kind: "setForwarding", environmentId: environmentA, enabled: false });
    const issued = yield* admin.write({
      kind: "issuePairing",
      subject: { kind: "client" },
      permissions: ["status.read"],
      environments: { kind: "selected", environmentIds: [environmentA] },
      label: "CLI",
      expiresInMinutes: 10,
    });
    assert.equal(issued.kind, "pairing");
    if (issued.kind !== "pairing") return;
    // Clients and devices need https, so a loopback relay hands them no link.
    assert.isUndefined(issued.pairing.link);
    const operator = yield* admin.write({
      kind: "issuePairing",
      subject: { kind: "operator" },
      permissions: ["status.read"],
      environments: { kind: "all" },
      expiresInMinutes: 10,
    });
    assert.equal(operator.kind, "pairing");
    if (operator.kind !== "pairing") return;
    // An operator link is still usable by another environment on this machine.
    assert.equal(
      operator.pairing.link,
      formatSelfHostedRelayPairingLink({
        managementOrigin: origin,
        relayId,
        credential: operator.pairing.credential,
      }),
    );

    // Unlinking the owner of the relay running here would be a one-way door.
    assert.equal((yield* Effect.flip(admin.write({ kind: "unlink" }))).reason, "conflict");

    // The relay listens elsewhere next run: the link follows it rather than its old port.
    yield* admin.attachEmbedded(
      { origin: "http://127.0.0.1:9", relayId, state: "ready" },
      Effect.die("a ready relay is not bootstrapped"),
    );
    const moved = (yield* overview)?.link;
    assert.equal(moved?.managementOrigin, "http://127.0.0.1:9");
    assert.equal(moved?.health, "unreachable");

    // A different relay on that address never receives the owner credential.
    yield* admin.attachEmbedded(
      { origin, relayId: SelfHostedRelayId.make("other-relay"), state: "ready" },
      Effect.die("unused"),
    );
    assert.equal((yield* Effect.flip(admin.read({ kind: "grants" }))).reason, "unavailable");
    // The owner of a relay that is gone may be forgotten.
    yield* admin.write({ kind: "unlink" });
    assert.equal(secrets.size, 0);
  }),
);

it.effect("does not bootstrap an embedded owner while another link is stored", () =>
  Effect.gen(function* () {
    const { relay, admin, origin, secrets } = yield* setup(true);
    const owner = yield* relay.bootstrapOwner();
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject: { kind: "operator" },
      scope: { permissions: ["status.read"], environments: { kind: "all" } },
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    yield* admin.write({
      kind: "link",
      pairingLink: formatSelfHostedRelayPairingLink({
        managementOrigin: origin,
        relayId: owner.relayId,
        credential: pairing.credential,
      }),
    });
    const before = [...secrets.values()];
    let bootstrapped = false;
    yield* admin.attachEmbedded(
      { origin, relayId: owner.relayId, state: "uninitialized" },
      Effect.sync(() => {
        bootstrapped = true;
      }).pipe(Effect.andThen(Effect.die("bootstrapped"))),
    );
    assert.isFalse(bootstrapped);
    assert.deepEqual([...secrets.values()], before);
  }),
);

it.effect("links through a pairing link and the relay refuses what its grant does not allow", () =>
  Effect.gen(function* () {
    const { relay, admin, overview, origin } = yield* setup(false);
    const owner = yield* relay.bootstrapOwner();
    yield* relay.enrollEnvironment(owner.credential, {
      version: 1,
      environmentId: environmentA,
      name: "A",
    });
    const issue = () =>
      relay.issuePairing(owner.credential, {
        version: 1,
        subject: { kind: "operator" },
        scope: { permissions: ["status.read"], environments: { kind: "all" } },
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    const pairing = yield* issue();
    const linkTo = (pairingLink: string) => admin.write({ kind: "link", pairingLink });
    const link = (managementOrigin: string, credential = pairing.credential) =>
      formatSelfHostedRelayPairingLink({ managementOrigin, relayId: owner.relayId, credential });

    for (const rejected of ["not a link", `${link(origin)}`.replace("127.0.0.1", "192.168.1.20")]) {
      assert.equal((yield* Effect.flip(linkTo(rejected))).reason, "invalid_link");
    }
    yield* linkTo(link(origin));
    const linked = (yield* overview)?.link;
    assert.isFalse(linked?.embedded);
    assert.deepEqual(linked?.grant?.scope.permissions, ["status.read"]);
    assert.equal(
      (yield* Effect.flip(linkTo(link(origin, (yield* issue()).credential)))).reason,
      "conflict",
    );

    // The delegated reader reaches the relay, which refuses its writes.
    assert.equal(
      (yield* Effect.flip(
        admin.write({ kind: "setForwarding", environmentId: environmentA, enabled: false }),
      )).reason,
      "access_denied",
    );
    assert.equal(
      (yield* Effect.flip(
        admin.write({
          kind: "issuePairing",
          subject: { kind: "client" },
          permissions: ["status.read"],
          environments: { kind: "all" },
          expiresInMinutes: 5,
        }),
      )).reason,
      "access_denied",
    );
    assert.isUndefined((yield* relay.status(owner.credential)).environments[0]?.forwardingDisabled);

    yield* admin.write({ kind: "unlink" });
    // Unlink revoked the delegated session, so the owner no longer lists it.
    assert.isFalse(
      (yield* relay.listGrants(owner.credential)).some(
        (grant) => grant.grantId === pairing.pairingId,
      ),
    );
    assert.equal((yield* Effect.flip(admin.read({ kind: "grants" }))).reason, "not_linked");
  }),
);

it.effect("serializes links and gives back a session from a relay the link did not name", () =>
  Effect.gen(function* () {
    const homeDirectory = yield* makeHome;
    const calls: string[] = [];
    const named = SelfHostedRelayId.make("named-relay");
    const { origin } = yield* serve(
      Layer.mergeAll(
        HttpRouter.add(
          "POST",
          `${prefix}/pairings/redeem`,
          Effect.sync(() => {
            calls.push("redeem");
            return HttpServerResponse.jsonUnsafe({
              version: 1,
              relayId: "impostor",
              sessionId: "session-1",
              credential: "session-secret",
            });
          }),
        ),
        HttpRouter.add(
          "DELETE",
          `${prefix}/sessions/:id`,
          Effect.sync(() => {
            calls.push("revoke");
            return HttpServerResponse.empty({ status: 204 });
          }),
        ),
      ),
    );
    const { admin, secrets } = yield* makeAdmin(homeDirectory, null);
    const pairingLink = formatSelfHostedRelayPairingLink({
      managementOrigin: origin,
      relayId: named,
      credential: "pairing-secret",
    });
    const results = yield* Effect.forEach(
      [1, 2],
      () => Effect.flip(admin.write({ kind: "link", pairingLink })),
      { concurrency: 2 },
    );
    assert.deepEqual(
      results.map((error) => error.reason),
      ["invalid_link", "invalid_link"],
    );
    // One at a time: each redeem is followed by its revoke before the next starts.
    assert.deepEqual(calls, ["redeem", "revoke", "redeem", "revoke"]);
    assert.equal(secrets.size, 0);
  }),
);

it.effect("saves only the destinations the editor changed and reports a partial save", () =>
  Effect.gen(function* () {
    const homeDirectory = yield* makeHome;
    const calls: string[] = [];
    const record = (method: string, refuse: string | null = null) =>
      Effect.gen(function* () {
        const { id } = yield* HttpRouter.params;
        calls.push(`${method} ${id}`);
        return id === refuse
          ? HttpServerResponse.jsonUnsafe({ version: 1, error: "access_denied" }, { status: 403 })
          : HttpServerResponse.jsonUnsafe({});
      });
    const { origin } = yield* serve(
      Layer.mergeAll(
        HttpRouter.add(
          "POST",
          `${prefix}/pairings/redeem`,
          Effect.succeed(
            HttpServerResponse.jsonUnsafe({
              version: 1,
              relayId: "relay",
              sessionId: "session-1",
              credential: "session-secret",
            }),
          ),
        ),
        HttpRouter.add("PUT", `${prefix}/notifications/destinations/:id`, record("PUT", "denied")),
        HttpRouter.add("DELETE", `${prefix}/notifications/destinations/:id`, record("DELETE")),
        HttpRouter.add(
          "POST",
          `${prefix}/backup/export`,
          Effect.succeed(HttpServerResponse.text("archive-bytes")),
        ),
      ),
    );
    const { admin } = yield* makeAdmin(homeDirectory, null);
    yield* admin.write({
      kind: "link",
      pairingLink: formatSelfHostedRelayPairingLink({
        managementOrigin: origin,
        relayId: SelfHostedRelayId.make("relay"),
        credential: "pairing-secret",
      }),
    });
    const destination = (id: string) => ({
      id,
      name: id,
      kind: "generic-webhook" as const,
      enabled: true,
      webhookUrl: "https://hooks.example/x",
      environments: { kind: "all" as const },
    });
    yield* admin.write({
      kind: "saveDestinations",
      destinations: [destination("kept")],
      deleted: ["removed"],
    });
    // Another administrator's destination, absent from this editor's snapshot, is untouched.
    assert.deepEqual(calls, ["PUT kept", "DELETE removed"]);

    calls.length = 0;
    const partial = yield* Effect.flip(
      admin.write({
        kind: "saveDestinations",
        destinations: [destination("kept"), destination("denied")],
        deleted: [],
      }),
    );
    assert.equal(partial.reason, "partial");
    const refused = yield* Effect.flip(
      admin.write({ kind: "saveDestinations", destinations: [destination("denied")], deleted: [] }),
    );
    assert.equal(refused.reason, "access_denied");

    // Backups stream through a single-use download URL instead of one WebSocket message.
    const minted = yield* admin.write({ kind: "exportBackup", passphrase: "a long passphrase" });
    assert.equal(minted.kind, "export");
    if (minted.kind !== "export") return;
    const token = minted.relativeUrl.split("/").at(-1) ?? "";
    const download = yield* admin.openBackupDownload(token);
    assert.isNotNull(download);
    const bytes = yield* Stream.runCollect(download!.stream);
    assert.equal(
      new TextDecoder().decode(new Uint8Array([...bytes].flatMap((chunk) => [...chunk]))),
      "archive-bytes",
    );
    assert.isNull(yield* admin.openBackupDownload(token));
  }),
);
