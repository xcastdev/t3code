// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import {
  SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER,
  SELF_HOSTED_RELAY_MOVE_NONCE_HEADER,
} from "@t3tools/contracts/selfHostedRelayBackup";
import * as RelayArchive from "@t3tools/relay-core/RelayArchive";
import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";

import * as SelfHostedRelayBackupHttp from "./SelfHostedRelayBackupHttp.ts";
import * as SelfHostedRelayHttp from "./SelfHostedRelayHttp.ts";

const path = "/api/self-hosted-relay/v1";
const passphrase = "correct horse battery staple";

it.effect("exports and begins a move only with backup.export", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-backup-http-")),
      ),
      (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
    );
    const homeDirectory = NodePath.join(root, "relay");
    const manifest = NodePath.join(root, "forwarding.json");
    const writeManifest = Effect.promise(async () => {
      await NodeFSP.writeFile(NodePath.join(root, "tls.pem"), "pinned", { mode: 0o600 });
      await NodeFSP.writeFile(manifest, JSON.stringify({ control: { certPath: "tls.pem" } }));
    });
    yield* writeManifest;
    const context = yield* Layer.build(
      HttpRouter.serve(Layer.merge(SelfHostedRelayBackupHttp.layer, SelfHostedRelayHttp.layer()), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(relayRuntimeLayer({ homeDirectory })),
        Layer.provideMerge(
          Layer.succeed(SelfHostedRelayBackupHttp.BackupConfig, { forwardingConfigPath: manifest }),
        ),
      ),
    );
    const relay = Context.get(context, RelayRuntime);
    const owner = yield* relay.bootstrapOwner();
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject: { kind: "operator" },
      scope: { permissions: ["status.read", "settings.write"], environments: { kind: "all" } },
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const manager = yield* relay.redeemPairing(pairing.credential);
    const client = Context.get(context, HttpClient.HttpClient);
    const post = Effect.fn("SelfHostedRelayBackupHttpTest.post")(function* (
      route: string,
      credential: string,
      body: object = { version: 1, passphrase },
    ) {
      const response = yield* client.execute(
        HttpClientRequest.post(`${path}${route}`).pipe(
          HttpClientRequest.bearerToken(credential),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      );
      return {
        status: response.status,
        headers: response.headers,
        body: Buffer.from(yield* response.arrayBuffer),
      };
    });

    for (const route of ["/backup/export", "/move/begin"]) {
      const denied = yield* post(route, manager.credential);
      assert.equal(denied.status, 403);
      assert.deepEqual(JSON.parse(denied.body.toString("utf8")), {
        version: 1,
        error: "access_denied",
      });
    }
    assert.equal(
      (yield* post("/backup/export", owner.credential, { version: 1, passphrase: "short" })).status,
      400,
    );

    const exported = yield* post("/backup/export", owner.credential);
    assert.equal(exported.status, 200);
    assert.equal(
      exported.headers[SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER],
      NodeCrypto.createHash("sha256").update(exported.body).digest("hex"),
    );
    const archive = NodePath.join(root, "backup.t3relay");
    yield* Effect.promise(() => NodeFSP.writeFile(archive, exported.body));
    const header = yield* RelayArchive.restoreArchive({
      archive,
      passphrase,
      homeDirectory: NodePath.join(root, "restored"),
    });
    assert.deepInclude(header, { kind: "backup", relayId: owner.relayId });
    // The plaintext snapshot and the served archive do not stay in the relay home.
    assert.deepEqual(
      (yield* Effect.promise(() => NodeFSP.readdir(homeDirectory))).filter((name) =>
        name.startsWith(".export-"),
      ),
      [],
    );

    // A manifest that cannot be read fails the move before anything freezes.
    yield* Effect.promise(() => NodeFSP.rm(manifest));
    assert.equal((yield* post("/move/begin", owner.credential)).status, 500);
    assert.equal((yield* relay.status(owner.credential)).lifecycle, undefined);
    yield* writeManifest;

    const began = yield* post("/move/begin", owner.credential);
    assert.equal(began.status, 200);
    const nonce = began.headers[SELF_HOSTED_RELAY_MOVE_NONCE_HEADER];
    assert.deepEqual((yield* relay.status(owner.credential)).lifecycle, {
      state: "frozen",
      moveNonce: nonce!,
    });
    assert.equal((yield* post("/move/begin", owner.credential)).status, 409);

    // The online way out of an online move begin.
    const abort = (credential: string) => post("/move/abort", credential, {});
    assert.equal((yield* abort(manager.credential)).status, 403);
    assert.equal((yield* abort(owner.credential)).status, 200);
    assert.deepEqual((yield* relay.status(owner.credential)).lifecycle, {
      state: "aborted",
      moveNonce: nonce!,
    });
    assert.equal((yield* abort(owner.credential)).status, 409);
    // Writes work again without a restart.
    yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject: { kind: "operator" },
      scope: { permissions: ["status.read"], environments: { kind: "all" } },
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
  }),
);
