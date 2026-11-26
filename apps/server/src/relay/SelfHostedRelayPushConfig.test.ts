// @effect-diagnostics-next-line nodeBuiltinImport:off -- Disposable provider signing keys.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { RelayPushTransport, type RelayPushRequest } from "@t3tools/relay-core/RelayPush";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { loadSelfHostedRelayPushConfig, transportLayer } from "./SelfHostedRelayPushConfig.ts";

const pem = (key: NodeCrypto.KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();
const apnsKey = pem(NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
const rsaKey = pem(NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
const manifest = {
  version: 1,
  apns: {
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    keyPath: "AuthKey.p8",
    bundleIds: ["com.example.app"],
  },
  fcm: { serviceAccountPath: "service-account.json", appIds: ["com.example.app"] },
};
const serviceAccount = {
  type: "service_account",
  project_id: "example-push",
  private_key_id: "unused",
  private_key: rsaKey,
  client_email: "push@example-push.iam.gserviceaccount.com",
};

const fixture = Effect.fn("SelfHostedRelayPushConfigTest.fixture")(function* (
  document: unknown,
  files: Record<string, string> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-push-config-" });
  const all = {
    "AuthKey.p8": apnsKey,
    "service-account.json": JSON.stringify(serviceAccount),
    "manifest.json": JSON.stringify(document),
    ...files,
  };
  for (const [name, contents] of Object.entries(all)) {
    yield* fs.writeFileString(`${directory}/${name}`, contents, { mode: 0o600 });
  }
  return { directory, path: `${directory}/manifest.json` };
});

it.effect("loads owner-only provider credentials and rejects anything looser or unknown", () =>
  Effect.gen(function* () {
    const { path } = yield* fixture(manifest);
    const config = yield* loadSelfHostedRelayPushConfig(path);
    assert.deepInclude(config.apns, {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      bundleIds: ["com.example.app"],
    });
    assert.deepInclude(config.fcm, {
      projectId: "example-push",
      clientEmail: "push@example-push.iam.gserviceaccount.com",
      appIds: ["com.example.app"],
    });

    const rejected = [
      yield* fixture({ version: 1 }),
      yield* fixture({ ...manifest, extra: true }),
      yield* fixture({ ...manifest, apns: { ...manifest.apns, bundleIds: [] } }),
      yield* fixture(manifest, { "AuthKey.p8": rsaKey }),
      yield* fixture(manifest, {
        "service-account.json": JSON.stringify({ ...serviceAccount, private_key: apnsKey }),
      }),
    ];
    if ((yield* HostProcess.Platform) !== "win32") {
      const fs = yield* FileSystem.FileSystem;
      const loose = yield* fixture(manifest);
      yield* fs.chmod(`${loose.directory}/AuthKey.p8`, 0o640);
      const looseManifest = yield* fixture(manifest);
      yield* fs.chmod(looseManifest.path, 0o644);
      rejected.push(loose, looseManifest);
    }
    for (const { path: rejectedPath } of rejected) {
      const exit = yield* Effect.exit(loadSelfHostedRelayPushConfig(rejectedPath));
      assert.isTrue(Exit.hasFails(exit));
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses requests for apps the manifest does not name", () =>
  Effect.gen(function* () {
    const { path } = yield* fixture({ ...manifest, fcm: undefined });
    const config = yield* loadSelfHostedRelayPushConfig(path);
    const sent: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        sent.push(`${request.headers["apns-topic"]}`);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    );
    const apns = (topic: string, pushType: "alert" | "liveactivity") =>
      ({
        provider: "apns",
        token: "token",
        topic,
        pushType,
        priority: 10,
        body: new Uint8Array(),
        environment: "sandbox",
      }) satisfies RelayPushRequest;
    const results = yield* Effect.gen(function* () {
      const transport = yield* RelayPushTransport;
      assert.deepStrictEqual(transport.providers, { apns: true, fcm: false });
      return yield* Effect.forEach(
        [
          apns("com.example.app", "alert"),
          apns("com.example.app.push-type.liveactivity", "liveactivity"),
          apns("com.example.other", "alert"),
          apns("com.example.app", "liveactivity"),
          {
            provider: "fcm",
            appId: "com.example.app",
            token: "token",
            body: new Uint8Array(),
          } satisfies RelayPushRequest,
        ],
        (request) => transport.send(request),
      );
    }).pipe(
      Effect.provide(transportLayer(config)),
      Effect.provideService(HttpClient.HttpClient, client),
    );
    const refused = { status: "failed", reason: "auth" } as const;
    assert.deepStrictEqual(results, [
      { status: "accepted" },
      { status: "accepted" },
      refused,
      refused,
      refused,
    ]);
    assert.deepStrictEqual(sent, ["com.example.app", "com.example.app.push-type.liveactivity"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
