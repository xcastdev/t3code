// @effect-diagnostics nodeBuiltinImport:off -- The fixture owns real HTTP connections and TLS material.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scope from "effect/Scope";
import { EnvironmentId } from "@t3tools/contracts";
import { fetch } from "undici";

import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import { proofRequest, serveLoopback } from "./fixtures/p1bIngress.testkit.ts";
import {
  initializeRelayHomeOriginRegistry,
  openRelayHomeOriginRegistry,
} from "./RelayOriginRegistry.ts";
import * as SelfHostedRelayApplication from "./SelfHostedRelayApplication.ts";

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
    const homeDirectory = `${directory}/relay`;
    const owner = yield* RelayRuntime.use((relay) => relay.bootstrapOwner()).pipe(
      Effect.provide(relayRuntimeLayer({ homeDirectory })),
    );
    // The manifest pins each origin to its listener's port, so ports come from probe listeners.
    const [ingressPort, controlPort, tunnelPort, managementPort] = yield* Effect.scoped(
      Effect.forEach([0, 1, 2, 3], () =>
        serveLoopback(NodeHttp.createServer()).pipe(
          Effect.map((origin) => Number(new URL(origin).port)),
        ),
      ),
    );
    const listen = (port: number) => ({ host: "127.0.0.1", port });
    const environmentId = EnvironmentId.make("management-environment");
    const publicOrigin = `https://localhost:${ingressPort!}`;
    yield* Effect.sync(() => {
      initializeRelayHomeOriginRegistry(homeDirectory);
      using registry = openRelayHomeOriginRegistry(homeDirectory);
      registry?.register(publicOrigin, environmentId);
    });
    for (const [name, fixture] of [
      ["cert.pem", "localhost-cert.pem"],
      ["key.pem", "localhost-key.pem"],
    ] as const) {
      const pem = yield* fs.readFile(
        NodeURL.fileURLToPath(new URL(`../peer/fixtures/${fixture}`, import.meta.url)),
      );
      yield* fs.writeFile(`${directory}/${name}`, pem, { mode: 0o600 });
    }
    const pair = { certPath: "cert.pem", keyPath: "key.pem" };
    const cert = yield* fs.readFile(`${directory}/cert.pem`);
    const forwardingConfigPath = `${directory}/forwarding.json`;
    yield* fs.writeFileString(
      forwardingConfigPath,
      JSON.stringify({
        version: 1,
        ingress: {
          listen: listen(ingressPort!),
          certificates: [{ ...pair, serverNames: ["localhost"] }],
        },
        control: {
          ...pair,
          listen: listen(controlPort!),
          origin: `https://localhost:${controlPort!}`,
        },
        management: {
          ...pair,
          listen: listen(managementPort!),
          origin: `https://localhost:${managementPort!}`,
        },
        bindings: [
          {
            environmentId,
            publicOrigin,
            canonicalOrigin: "https://management-environment.example",
            environmentFingerprint: new NodeCrypto.X509Certificate(cert).fingerprint256,
            tunnelListen: listen(tunnelPort!),
            tunnelCaPath: pair.certPath,
            tunnelCertPath: pair.certPath,
            tunnelKeyPath: pair.keyPath,
          },
        ],
      }),
    );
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
    const url = `https://127.0.0.1:${managementPort!}/api/self-hosted-relay/v1/status`;
    const request = (headers: NodeHttp.OutgoingHttpHeaders, method = "GET") =>
      Effect.promise(() => proofRequest(url, { method, headers }));

    const authorized = yield* request({
      host: `localhost:${managementPort!}`,
      origin: "https://app.example",
      authorization: `Bearer ${owner.credential}`,
    });
    assert.strictEqual(authorized.status, 200);
    assert.strictEqual(authorized.headers["access-control-allow-origin"], "*");
    assert.strictEqual(JSON.parse(authorized.body).state, "ready");

    const configured = yield* request({ host: `localhost:${managementPort!}` });
    assert.strictEqual(configured.status, 401);
    const rebound = yield* request({ host: `127.0.0.1:${managementPort!}` });
    assert.strictEqual(rebound.status, 400);
    const preflight = yield* request(
      {
        host: `localhost:${managementPort!}`,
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
