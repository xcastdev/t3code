// @effect-diagnostics nodeBuiltinImport:off -- The fixture owns real HTTP connections and TLS material.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeSqlite from "node:sqlite";
import * as NodeTls from "node:tls";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scope from "effect/Scope";
import { EnvironmentId } from "@t3tools/contracts";
import { fetch } from "undici";

import * as RelayMove from "@t3tools/relay-core/RelayMove";
import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import * as RelayStore from "@t3tools/relay-core/RelayStore";
import { proofRequest, serveLoopback } from "./fixtures/p1bIngress.testkit.ts";
import {
  initializeRelayHomeOriginRegistry,
  openRelayHomeOriginRegistry,
} from "./RelayOriginRegistry.ts";
import * as SelfHostedActivityPublisher from "./SelfHostedActivityPublisher.ts";
import * as SelfHostedRelayApplication from "./SelfHostedRelayApplication.ts";
import * as SelfHostedRelayConnector from "./SelfHostedRelayConnector.ts";

const fixture = (path: string) => NodeFS.readFileSync(new URL(path, import.meta.url));
const relayTls = {
  cert: fixture("../peer/fixtures/localhost-cert.pem"),
  key: fixture("../peer/fixtures/localhost-key.pem"),
};
const relayFingerprint = new NodeCrypto.X509Certificate(relayTls.cert).fingerprint256;
// Valid for localhost too, so only the fingerprint pin tells it apart from the relay.
const impostorTls = {
  cert: fixture("./fixtures/relay-impostor-localhost-cert.pem"),
  key: fixture("./fixtures/relay-impostor-localhost-key.pem"),
};

/**
 * A relay home with its owner plus a forwarding manifest whose listeners use the localhost fixture pair. The
 * manifest pins each origin to its listener's port, so ports come from probe listeners.
 */
const writeForwardingFixture = Effect.fn("SelfHostedRelayApplicationTest.writeForwardingFixture")(
  function* (directory: string, environmentId: EnvironmentId) {
    const fs = yield* FileSystem.FileSystem;
    const homeDirectory = `${directory}/relay`;
    const owner = yield* RelayRuntime.use((relay) => relay.bootstrapOwner()).pipe(
      Effect.provide(relayRuntimeLayer({ homeDirectory })),
    );
    // Held together so the ports differ; `spare` stays unused for a changed address.
    const [ingress, control, tunnel, management, spare] = yield* Effect.scoped(
      Effect.forEach([0, 1, 2, 3, 4], () =>
        serveLoopback(NodeHttp.createServer()).pipe(
          Effect.map((origin) => Number(new URL(origin).port)),
        ),
      ),
    );
    const listen = (port: number) => ({ host: "127.0.0.1", port });
    const publicOrigin = `https://localhost:${ingress!}`;
    yield* Effect.sync(() => {
      initializeRelayHomeOriginRegistry(homeDirectory);
      using registry = openRelayHomeOriginRegistry(homeDirectory);
      registry?.register(publicOrigin, environmentId);
    });
    yield* fs.writeFile(`${directory}/cert.pem`, relayTls.cert, { mode: 0o600 });
    yield* fs.writeFile(`${directory}/key.pem`, relayTls.key, { mode: 0o600 });
    const pair = { certPath: "cert.pem", keyPath: "key.pem" };
    const forwardingConfigPath = `${directory}/forwarding.json`;
    yield* fs.writeFileString(
      forwardingConfigPath,
      JSON.stringify({
        version: 1,
        ingress: {
          listen: listen(ingress!),
          certificates: [{ ...pair, serverNames: ["localhost"] }],
        },
        control: { ...pair, listen: listen(control!), origin: `https://localhost:${control!}` },
        management: {
          ...pair,
          listen: listen(management!),
          origin: `https://localhost:${management!}`,
        },
        bindings: [
          {
            environmentId,
            publicOrigin,
            canonicalOrigin: `https://${environmentId}.example`,
            environmentFingerprint: relayFingerprint,
            tunnelListen: listen(tunnel!),
            tunnelCaPath: pair.certPath,
            tunnelCertPath: pair.certPath,
            tunnelKeyPath: pair.keyPath,
          },
        ],
      }),
    );
    return {
      owner,
      homeDirectory,
      forwardingConfigPath,
      ports: { control: control!, management: management!, spare: spare! },
    };
  },
);

/**
 * A TLS listener with its own localhost certificate that counts the decrypted bytes clients send.
 * `settled` waits for each accepted connection to close.
 */
const listenImpostor = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeTls.Server>((resume) => {
      const server = NodeTls.createServer({ ...impostorTls, minVersion: "TLSv1.3" });
      server.once("error", (error) => resume(Effect.die(error)));
      server.listen(port, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
  ).pipe(
    Effect.map((server) => {
      const closed: Promise<void>[] = [];
      let applicationBytes = 0;
      server.on("connection", (socket: NodeNet.Socket) =>
        closed.push(new Promise((resolve) => socket.once("close", () => resolve()))),
      );
      // Refusing on the first byte makes a client that trusted it fail instead of waiting.
      server.on("secureConnection", (socket) =>
        socket.on("data", (chunk: Buffer) => {
          applicationBytes += chunk.length;
          socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        }),
      );
      server.on("tlsClientError", () => undefined);
      return {
        settled: Effect.promise(() => Promise.all(closed)).pipe(
          Effect.map(() => ({ connections: closed.length, applicationBytes })),
        ),
      };
    }),
  );

it.live("closes incomplete HTTP connections when the relay layer shuts down", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-socket-" });
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    let origin: string | undefined;
    const logger = Logger.make(({ message }) => {
      origin ??= /Self-hosted relay listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(
        String(message),
      )?.[1];
    });
    yield* Layer.buildWithScope(
      SelfHostedRelayApplication.layer({ homeDirectory, port: 0 }).pipe(
        Layer.provide(Logger.layer([logger], { mergeWithExisting: false })),
      ),
      scope,
    );
    assert.isDefined(origin);
    const url = new URL(origin!);
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => NodeNet.createConnection({ host: url.hostname, port: Number(url.port) })),
      (client) => Effect.sync(() => client.destroy()),
    );
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          socket.once("error", reject);
          socket.once("connect", () =>
            socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n", (error) =>
              error ? reject(error) : resolve(),
            ),
          );
        }),
    );
    yield* Effect.promise(async (signal) => {
      const response = await fetch(`${origin}/api/self-hosted-relay/v1/status`, { signal });
      assert.equal(response.status, 401);
      await response.arrayBuffer();
    });
    yield* Scope.close(scope, Exit.void);
    yield* Effect.promise(() => closed);
    assert.isTrue(socket.destroyed);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("serves management over TLS only to its configured authority", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-management-" });
    const { owner, homeDirectory, forwardingConfigPath, ports } = yield* writeForwardingFixture(
      directory,
      EnvironmentId.make("management-environment"),
    );
    const managementPort = ports.management;
    let loopback: string | undefined;
    const logger = Logger.make(({ message }) => {
      loopback ??= /Self-hosted relay listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(
        String(message),
      )?.[1];
    });
    yield* Layer.build(
      SelfHostedRelayApplication.layer({ homeDirectory, port: 0, forwardingConfigPath }).pipe(
        Layer.provide(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
    assert.isDefined(loopback);
    const url = `https://127.0.0.1:${managementPort}/api/self-hosted-relay/v1/status`;
    const request = (headers: NodeHttp.OutgoingHttpHeaders, method = "GET") =>
      Effect.promise(() => proofRequest(url, { method, headers }));

    const authorized = yield* request({
      host: `localhost:${managementPort}`,
      origin: "https://app.example",
      authorization: `Bearer ${owner.credential}`,
    });
    assert.strictEqual(authorized.status, 200);
    assert.strictEqual(authorized.headers["access-control-allow-origin"], "*");
    assert.strictEqual(JSON.parse(authorized.body).state, "ready");

    const configured = yield* request({ host: `localhost:${managementPort}` });
    assert.strictEqual(configured.status, 401);
    const rebound = yield* request({ host: `127.0.0.1:${managementPort}` });
    assert.strictEqual(rebound.status, 400);
    const preflight = yield* request(
      {
        host: `localhost:${managementPort}`,
        origin: "https://app.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
      "OPTIONS",
    );
    assert.strictEqual(preflight.status, 204);
    assert.strictEqual(preflight.headers["access-control-allow-origin"], "*");
    assert.include(String(preflight.headers["access-control-allow-headers"]), "authorization");

    const loopbackStatus = `${loopback}/api/self-hosted-relay/v1/status`;
    const local = yield* Effect.promise((signal) =>
      fetch(loopbackStatus, {
        headers: { origin: "https://app.example", authorization: `Bearer ${owner.credential}` },
        signal,
      }),
    );
    assert.strictEqual(local.status, 200);
    assert.isNull(local.headers.get("access-control-allow-origin"));
    yield* Effect.promise(() => local.arrayBuffer());
    const localPreflight = yield* Effect.promise((signal) =>
      fetch(loopbackStatus, {
        method: "OPTIONS",
        headers: { origin: "https://app.example", "access-control-request-method": "GET" },
        signal,
      }),
    );
    assert.isNull(localPreflight.headers.get("access-control-allow-origin"));
    yield* Effect.promise(() => localPreflight.arrayBuffer());
    const foreignHost = yield* Effect.promise(
      () =>
        new Promise<number | undefined>((resolve, reject) => {
          const target = new URL(loopbackStatus);
          const outgoing = NodeHttp.request(
            {
              host: target.hostname,
              port: target.port,
              path: target.pathname,
              headers: { host: "relay.example" },
            },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          );
          outgoing.on("error", reject);
          outgoing.end();
        }),
    );
    assert.strictEqual(foreignHost, 400);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "moves an embedded relay to a standalone home at a changed control address behind the same pin",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-move-address-" });
      const environmentId = EnvironmentId.make("moving-environment");
      const {
        owner,
        homeDirectory: source,
        forwardingConfigPath,
        ports,
      } = yield* writeForwardingFixture(directory, environmentId);
      const publisher = yield* Effect.gen(function* () {
        const relay = yield* RelayRuntime;
        yield* relay.enrollEnvironment(owner.credential, {
          version: 1,
          environmentId,
          name: "Laptop",
        });
        const pairing = yield* relay.issuePairing(owner.credential, {
          version: 1,
          subject: { kind: "publisher", environmentId },
          scope: {
            permissions: ["environment.publish"],
            environments: { kind: "selected", environmentIds: [environmentId] },
          },
          expiresAt: "2099-01-01T00:00:00Z",
        });
        return yield* relay.redeemPairing(pairing.credential);
      }).pipe(Effect.provide(relayRuntimeLayer({ homeDirectory: source })));

      // The environment's saved connection: control origin, pinned certificate and credential.
      const saved = {
        environmentId,
        controlCa: relayTls.cert,
        controlFingerprint: relayFingerprint,
        publisherCredential: publisher.credential,
        relay: { cert: relayTls.cert },
      };
      const originAt = (port: number) => `https://localhost:${port}`;
      const publish = (controlOrigin: string, controlCa = saved.controlCa) =>
        Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* SelfHostedActivityPublisher.connectHttps({
              ...saved,
              controlCa,
              controlOrigin,
            });
            // A refused connection also fails this write; the reply carries the reason.
            yield* Effect.ignore(
              connection.send({
                version: 1,
                kind: "snapshot",
                environmentId,
                environmentName: "Laptop",
                epoch: NodeCrypto.randomUUID(),
                sequence: 0,
                activities: [],
              }),
            );
            return yield* connection.next;
          }),
        );
      /** Runs `use` while a relay serves `home`, and returns the relay id it reported. */
      const serving = <A, E, R>(
        relay: typeof SelfHostedRelayApplication.layer,
        homeDirectory: string,
        manifest: string,
        use: Effect.Effect<A, E, R>,
      ) =>
        Effect.gen(function* () {
          const listening = yield* Deferred.make<string>();
          yield* Layer.build(
            relay({
              homeDirectory,
              port: 0,
              forwardingConfigPath: manifest,
              onListening: ({ relayId }) =>
                Deferred.succeed(listening, relayId).pipe(Effect.asVoid),
            }),
          );
          return [yield* Deferred.await(listening), yield* use] as const;
        }).pipe(Effect.scoped);

      const accepted = { version: 1, status: "accepted" } as const;
      const [sourceId, before] = yield* serving(
        SelfHostedRelayApplication.layerHosted,
        source,
        forwardingConfigPath,
        publish(originAt(ports.control)),
      );
      assert.strictEqual(sourceId, owner.relayId);
      assert.deepInclude(before, accepted);

      const passphrase = "correct horse battery staple";
      const archive = `${directory}/move.t3relay`;
      const destination = `${directory}/standalone`;
      yield* RelayMove.beginMove({ out: archive, passphrase, logN: 14, forwardingConfigPath }).pipe(
        Effect.provide(relayRuntimeLayer({ homeDirectory: source })),
      );
      const request = yield* RelayMove.stageMove({
        archive,
        passphrase,
        homeDirectory: destination,
      });
      const receipt = yield* RelayMove.finalizeMove(request).pipe(
        Effect.provide(RelayStore.layer(source)),
      );
      yield* RelayMove.activateMove({ homeDirectory: destination, receipt });

      // Same URL: the carried manifest serves the old control origin once the source is gone.
      const carried = `${destination}/config/forwarding.json`;
      const [unchangedId, unchanged] = yield* serving(
        SelfHostedRelayApplication.layer,
        destination,
        carried,
        publish(originAt(ports.control)),
      );
      assert.strictEqual(unchangedId, owner.relayId);
      assert.deepInclude(unchanged, accepted);

      // Changed address: the owner moves only the control listener; pin and credential stay.
      const movedPort = ports.spare;
      const manifest = JSON.parse(yield* fs.readFileString(carried));
      yield* fs.writeFileString(
        carried,
        JSON.stringify({
          ...manifest,
          control: {
            ...manifest.control,
            listen: { host: "127.0.0.1", port: movedPort },
            origin: originAt(movedPort),
          },
        }),
      );
      const [movedId, moved] = yield* serving(
        SelfHostedRelayApplication.layer,
        destination,
        carried,
        publish(originAt(movedPort)),
      );
      assert.strictEqual(movedId, owner.relayId);
      assert.deepInclude(moved, accepted);

      // Another relay at the new address fails the pin, even when its certificate chains to a
      // trusted CA, before a single request byte (and so the credential) reaches it.
      const impostor = yield* listenImpostor(movedPort);
      for (const controlCa of [relayTls.cert, Buffer.concat([relayTls.cert, impostorTls.cert])]) {
        const refused = yield* Effect.flip(publish(originAt(movedPort), controlCa));
        assert.strictEqual(refused.reason, "tls");
        const tunnel = yield* SelfHostedRelayConnector.start(
          NodeHttp.createServer(),
          {
            ...saved,
            controlCa,
            controlOrigin: originAt(movedPort),
            publicOrigin: "https://moving-environment.example.test",
            canonicalOrigin: "https://moving-environment.example",
            relayFingerprint,
            relay: {
              ...relayTls,
              ca: relayTls.cert,
              host: "127.0.0.1",
              port: 1,
              servername: "localhost",
            },
          },
          { host: "127.0.0.1", environmentId },
        );
        assert.strictEqual((yield* Effect.flip(Fiber.join(tunnel))).reason, "control_tls");
      }
      const observed = yield* impostor.settled;
      assert.strictEqual(observed.connections, 4);
      assert.strictEqual(observed.applicationBytes, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  ["moved", "INSERT INTO relay_lifecycle VALUES (1, 'finalized', 'nonce', 'digest', 'key')"],
  ["recovery-pending", "INSERT INTO relay_lifecycle (singleton, state) VALUES (1, 'inactive')"],
] as const)("a hosting T3 server keeps running when its relay is %s", ([reason, marker]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-hosted-" });
    yield* RelayRuntime.pipe(
      Effect.flatMap((relay) => relay.bootstrapOwner()),
      Effect.provide(relayRuntimeLayer({ homeDirectory })),
    );
    yield* Effect.sync(() => {
      using db = new NodeSqlite.DatabaseSync(`${homeDirectory}/relay.sqlite`);
      db.exec(marker);
    });
    const standalone = yield* Effect.flip(
      Layer.build(SelfHostedRelayApplication.layer({ homeDirectory, port: 0 })),
    );
    assert.deepInclude(standalone, { _tag: "RelayStorageError", reason });
    yield* Layer.build(SelfHostedRelayApplication.layerHosted({ homeDirectory, port: 0 }));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
