// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import { SelfHostedRelayDeviceId } from "@t3tools/contracts/selfHostedRelay";
import { RelayPush } from "@t3tools/relay-core/RelayPush";
import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";

import * as SelfHostedRelayHttp from "./SelfHostedRelayHttp.ts";
import * as SelfHostedRelayPushHttp from "./SelfHostedRelayPushHttp.ts";

const path = "/api/self-hosted-relay/v1";
const deviceId = SelfHostedRelayDeviceId.make("device-a");

it.effect("registers native push identities and Live Activity tokens without a push manifest", () =>
  Effect.gen(function* () {
    const homeDirectory = yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-push-http-"))),
      (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
    );
    const context = yield* Layer.build(
      HttpRouter.serve(Layer.merge(SelfHostedRelayPushHttp.layer, SelfHostedRelayHttp.layer()), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(relayRuntimeLayer({ homeDirectory })),
      ),
    );
    const relay = Context.get(context, RelayRuntime);
    const owner = yield* relay.bootstrapOwner();
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject: { kind: "device", deviceId },
      scope: { permissions: ["device.manageSelf"], environments: { kind: "all" } },
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const device = yield* relay.redeemPairing(pairing.credential);
    const client = Context.get(context, HttpClient.HttpClient);
    const send = Effect.fn("SelfHostedRelayPushHttpTest.send")(function* (
      request: HttpClientRequest.HttpClientRequest,
      credential: string = device.credential,
    ) {
      const response = yield* client.execute(HttpClientRequest.bearerToken(request, credential));
      const text = yield* response.text;
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : undefined };
    });

    const registered = yield* send(
      HttpClientRequest.post(`${path}/devices`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          version: 1,
          deviceId,
          label: "Phone",
          preferences: { notificationsEnabled: true, liveActivitiesEnabled: true },
          push: {
            platform: "ios",
            bundleId: "com.example.app",
            apsEnvironment: "sandbox",
            iosMajorVersion: 18,
            liveActivityProtocol: 1,
            alertToken: "secret-alert-token",
            pushToStartToken: "secret-start-token",
          },
        }),
      ),
    );
    assert.equal(registered.status, 200);
    assert.deepInclude(registered.body, {
      push: {
        platform: "ios",
        bundleId: "com.example.app",
        apsEnvironment: "sandbox",
        iosMajorVersion: 18,
        liveActivityProtocol: 1,
        hasAlertToken: true,
        hasPushToStartToken: true,
      },
      // Without a push manifest nothing can be delivered, so mobile keeps hosted push.
      pushDeliverable: false,
    });
    assert.notMatch(JSON.stringify(registered.body), /secret/u);

    const activity = (body: object, target: string = deviceId) =>
      HttpClientRequest.post(`${path}/devices/${target}/live-activities`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          version: 1,
          deviceId,
          activityId: "activity",
          generation: "6f1c1e4e-2c9a-4a57-9a3e-3f8f3c2d6b10",
          updateToken: "update-token",
          ...body,
        }),
      );
    assert.deepEqual(yield* send(activity({})), {
      status: 200,
      body: { version: 1, action: "end" },
    });
    assert.equal((yield* send(activity({}, "device-b"))).status, 400);
    assert.equal((yield* send(activity({ extra: true }))).status, 400);
    assert.equal((yield* send(activity({}), owner.credential)).status, 403);

    const status = HttpClientRequest.get(`${path}/push/status`);
    assert.deepEqual(yield* send(status, owner.credential), {
      status: 200,
      body: {
        version: 1,
        apns: { configured: false },
        fcm: { configured: false },
        activeGenerations: 0,
      },
    });
    assert.equal((yield* send(status)).status, 403);
  }),
);

it.effect("reports whether the push manifest covers a registered app", () =>
  Effect.gen(function* () {
    const homeDirectory = yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-push-http-"))),
      (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
    );
    const push = RelayPush.of({
      status: () => Effect.die("unused"),
      deliverable: (view) => view?.platform === "ios" && view.bundleId === "com.example.app",
      reconcile: Effect.void,
    });
    const context = yield* Layer.build(
      HttpRouter.serve(SelfHostedRelayHttp.layer(), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Layer.succeed(RelayPush, push)),
        Layer.provideMerge(relayRuntimeLayer({ homeDirectory })),
      ),
    );
    const relay = Context.get(context, RelayRuntime);
    const owner = yield* relay.bootstrapOwner();
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject: { kind: "device", deviceId },
      scope: { permissions: ["device.manageSelf"], environments: { kind: "all" } },
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const device = yield* relay.redeemPairing(pairing.credential);
    const client = Context.get(context, HttpClient.HttpClient);
    const deliverable = Effect.fn("SelfHostedRelayPushHttpTest.deliverable")(function* (
      request: HttpClientRequest.HttpClientRequest,
    ) {
      const response = yield* client.execute(
        HttpClientRequest.bearerToken(request, device.credential),
      );
      return ((yield* response.json) as { pushDeliverable?: boolean }).pushDeliverable;
    });
    const register = (bundleId: string) =>
      HttpClientRequest.post(`${path}/devices`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          version: 1,
          deviceId,
          label: "Phone",
          preferences: { notificationsEnabled: true, liveActivitiesEnabled: true },
          push: {
            platform: "ios",
            bundleId,
            apsEnvironment: "sandbox",
            iosMajorVersion: 18,
            liveActivityProtocol: 1,
          },
        }),
      );
    assert.isTrue(yield* deliverable(register("com.example.app")));
    assert.isTrue(yield* deliverable(HttpClientRequest.get(`${path}/devices/${deviceId}`)));
    assert.isFalse(yield* deliverable(register("com.example.unlisted")));
  }),
);
