// @effect-diagnostics nodeBuiltinImport:off -- The fixture keeps real TLS request bodies open.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeReadline from "node:readline";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import {
  SelfHostedRelayDeviceId,
  type SelfHostedRelayIssuePairingInput,
} from "@t3tools/contracts/selfHostedRelay";
import {
  SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS,
  type SelfHostedRelayActivityView,
} from "@t3tools/contracts/selfHostedRelayActivity";
import { SELF_HOSTED_RELAY_PUBLISHER_FINGERPRINT_HEADER } from "@t3tools/contracts/selfHostedRelayForwarding";
import * as RelayActivity from "@t3tools/relay-core/RelayActivity";
import * as RelayForwarding from "@t3tools/relay-core/RelayForwarding";
import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpRouter, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { fetch } from "undici";

import { openProofRequest, serveLoopback } from "./fixtures/p1bIngress.testkit.ts";
import * as SelfHostedActivityPublisher from "./SelfHostedActivityPublisher.ts";
import * as SelfHostedRelayActivityHttp from "./SelfHostedRelayActivityHttp.ts";
import * as SelfHostedRelayApplication from "./SelfHostedRelayApplication.ts";
import * as SelfHostedRelayPublisherHttp from "./SelfHostedRelayPublisherHttp.ts";

const path = "/api/self-hosted-relay/v1";
const host = "127.0.0.1";
const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const epoch1 = "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a01";
const epoch2 = "6f1c1a52-0f43-4f43-9d52-6f7f0d1b1a02";
const auth = (credential: string) => ({ authorization: `Bearer ${credential}` });

const relayTls = {
  key: NodeFS.readFileSync(new URL("../peer/fixtures/localhost-key.pem", import.meta.url)),
  cert: NodeFS.readFileSync(new URL("../peer/fixtures/localhost-cert.pem", import.meta.url)),
};
const publisherCert = NodeFS.readFileSync(
  new URL("./fixtures/p1b-ingress-client-cert.pem", import.meta.url),
);
const relayFingerprint = new NodeCrypto.X509Certificate(relayTls.cert).fingerprint256;
const environmentFingerprint = new NodeCrypto.X509Certificate(publisherCert).fingerprint256;
const binding = {
  environmentId: environmentA,
  publicOrigin: "https://localhost",
  canonicalOrigin: "https://environment-a.example.test",
  environmentFingerprint,
  tunnelTls: { ...relayTls, ca: publisherCert },
  listen: { host, port: 0 },
};

// The aggregate drops rows older than its TTL, so rows carry the live clock's time.
const row = (updatedAt: string, thread: string, projectTitle = "Project") =>
  ({
    environmentId: environmentA,
    threadId: ThreadId.make(thread),
    projectTitle,
    threadTitle: `Thread ${thread}`,
    phase: "running",
    headline: "Working",
    modelTitle: "Model",
    updatedAt,
    deepLink: `/threads/${thread}`,
  }) satisfies RelayAgentActivityState;
type Row = ReturnType<typeof row>;
const snapshot = (activities: ReadonlyArray<Row>, epoch = epoch1, environmentId = environmentA) =>
  JSON.stringify({
    version: 1,
    kind: "snapshot",
    environmentId,
    environmentName: "Desk",
    epoch,
    sequence: 0,
    activities,
  }) + "\n";
const change = (sequence: number, upserts: ReadonlyArray<Row>, epoch = epoch1) =>
  JSON.stringify({ version: 1, kind: "change", epoch, sequence, upserts, removes: [] }) + "\n";
const line = (value: unknown) => ({ value: JSON.stringify(value), done: false as const });

const freePort = Effect.scoped(
  serveLoopback(NodeHttp.createServer()).pipe(Effect.map((origin) => Number(new URL(origin).port))),
);

const setup = Effect.fn("SelfHostedRelayActivityHttpTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-activity-http-" });
  const diagnostics: RelayActivity.RelayActivityDiagnostic[] = [];
  const context = yield* Layer.build(
    Layer.mergeAll(
      RelayActivity.layerWith({ onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) }),
      RelayForwarding.layer([binding]),
    ).pipe(Layer.provideMerge(relayRuntimeLayer({ homeDirectory }))),
  );
  const relay = Context.get(context, RelayRuntime);
  const activity = Context.get(context, RelayActivity.RelayActivity);
  const owner = yield* relay.bootstrapOwner();
  for (const environmentId of [environmentA, environmentB]) {
    yield* relay.enrollEnvironment(owner.credential, {
      version: 1,
      environmentId,
      name: environmentId,
    });
  }
  const pair = Effect.fn("SelfHostedRelayActivityHttpTest.pair")(function* (
    subject: SelfHostedRelayIssuePairingInput["subject"],
    permission: "activity.read" | "environment.publish",
  ) {
    const pairing = yield* relay.issuePairing(owner.credential, {
      version: 1,
      subject,
      scope: {
        permissions: [permission],
        environments: { kind: "selected", environmentIds: [environmentA] },
      },
      expiresAt: "2099-01-01T00:00:00Z",
    });
    return yield* relay.redeemPairing(pairing.credential);
  });
  const deviceId = SelfHostedRelayDeviceId.make("device-a");
  const device = yield* pair({ kind: "device", deviceId }, "activity.read");
  yield* relay.setDeviceEntitlement(owner.credential, {
    version: 1,
    deviceId,
    environments: { kind: "all" },
  });
  const publisher = yield* pair(
    { kind: "publisher", environmentId: environmentA },
    "environment.publish",
  );

  const controlPort = yield* freePort;
  const controlOrigin = `https://localhost:${controlPort}`;
  yield* SelfHostedRelayPublisherHttp.start(
    { ...relayTls, listen: { host, port: controlPort }, origin: controlOrigin },
    [binding],
  ).pipe(Effect.provideContext(context));

  const management = yield* Layer.build(
    HttpRouter.serve(SelfHostedRelayActivityHttp.layer, {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provide(Layer.succeedContext(context)),
      Layer.provideMerge(NodeHttpServer.layerServer(NodeHttp.createServer, { host, port: 0 })),
    ),
  );
  const managementOrigin = `http://${NetAddress.formatSocketAddress(
    Context.get(management, HttpServer.HttpServer).address,
  )}`;
  const now = DateTime.formatIso(yield* DateTime.now);
  return {
    relay,
    activity,
    diagnostics,
    owner,
    device,
    publisher,
    controlPort,
    controlOrigin,
    managementOrigin,
    row: (thread: string, projectTitle?: string) => row(now, thread, projectTitle),
  };
});

function publish(
  controlPort: number,
  credential: string,
  signal: AbortSignal,
  options: { readonly environmentId?: string; readonly fingerprint?: string } = {},
) {
  const request = openProofRequest(`https://${host}:${controlPort}`, {
    method: "POST",
    path: `${path}/activity/publisher/${options.environmentId ?? environmentA}`,
    headers: {
      host: `localhost:${controlPort}`,
      ...auth(credential),
      [SELF_HOSTED_RELAY_PUBLISHER_FINGERPRINT_HEADER]:
        options.fingerprint ?? environmentFingerprint,
      "content-type": "application/x-ndjson",
    },
    signal,
  });
  const response = new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
    request.once("response", resolve);
    request.once("error", reject);
  });
  // Only accepted streams read lines; rejected ones are checked by status alone.
  const lines = () =>
    response.then((message) => {
      assert.equal(message.statusCode, 200);
      return NodeReadline.createInterface({ input: message, terminal: false })[
        Symbol.asyncIterator
      ]();
    });
  return { request, response, lines };
}

const view = async (origin: string, credential: string, signal: AbortSignal) => {
  const response = await fetch(`${origin}${path}/activity`, { headers: auth(credential), signal });
  assert.equal(response.status, 200);
  return (await response.json()) as SelfHostedRelayActivityView;
};

it.live("streams control-listener frames into the entitled view and closes on takeover", () =>
  Effect.gen(function* () {
    const { device, publisher, controlPort, managementOrigin, row } = yield* setup();
    yield* Effect.promise(async (signal) => {
      // A full snapshot exceeds the directory's 16 KiB frame bound.
      const large = Array.from({ length: 64 }, (_, index) => row(`t${index}`, "p".repeat(300)));
      const first = publish(controlPort, publisher.credential, signal);
      first.request.write(snapshot(large));
      const firstLines = await first.lines();
      assert.deepEqual(
        await firstLines.next(),
        line({ version: 1, status: "accepted", generation: 1 }),
      );

      const second = publish(controlPort, publisher.credential, signal);
      second.request.write(snapshot([row("t1")], epoch2));
      const secondLines = await second.lines();
      assert.deepEqual(
        await secondLines.next(),
        line({ version: 1, status: "accepted", generation: 2 }),
      );
      assert.deepEqual(await firstLines.next(), line({ version: 1, error: "superseded" }));
      assert.isTrue((await firstLines.next()).done);

      second.request.write(change(1, [row("t2")], epoch2));
      second.request.write(change(3, [row("t3")], epoch2));
      assert.deepEqual(await secondLines.next(), line({ version: 1, error: "out_of_order" }));
      assert.isTrue((await secondLines.next()).done);

      const result = await view(managementOrigin, device.credential, signal);
      assert.deepEqual(result.environments, [
        { environmentId: environmentA, environmentName: "Desk", connected: false },
      ]);
      assert.deepEqual(
        result.aggregate?.activities.map((activity) => activity.threadId),
        ["t1", "t2"],
      );
      const forbidden = await fetch(`${managementOrigin}${path}/activity`, {
        headers: auth(publisher.credential),
        signal,
      });
      assert.equal(forbidden.status, 403);
      assert.deepEqual(await forbidden.json(), { version: 1, error: "access_denied" });
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("heartbeats an open publisher stream every renew interval until it closes", () =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<string | undefined>();
    const lines = yield* Queue.unbounded<unknown>();
    const decoder = new TextDecoder();
    const body = yield* SelfHostedRelayActivityHttp.publisherBody(3, Deferred.await(closed)).pipe(
      Stream.runForEach((bytes) => Queue.offer(lines, JSON.parse(decoder.decode(bytes)))),
      Effect.forkScoped({ startImmediately: true }),
    );
    assert.deepEqual(yield* Queue.take(lines), { version: 1, status: "accepted", generation: 3 });
    for (let beat = 0; beat < 2; beat++) {
      yield* TestClock.adjust(SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS);
      assert.deepEqual(yield* Queue.take(lines), { version: 1, status: "heartbeat" });
    }
    yield* Deferred.succeed(closed, "superseded");
    assert.deepEqual(yield* Queue.take(lines), { version: 1, error: "superseded" });
    // The heartbeat ticker stops with the stream instead of holding the response open.
    yield* Fiber.join(body);
  }),
);

it.live("rejects unbound, mispinned and mismatched publishers before any lease", () =>
  Effect.gen(function* () {
    const { diagnostics, owner, device, publisher, controlPort, row } = yield* setup();
    yield* Effect.promise(async (signal) => {
      for (const [options, body] of [
        [{ fingerprint: relayFingerprint }, snapshot([row("t1")])],
        [{ environmentId: environmentB }, snapshot([row("t1")], epoch1, environmentB)],
        [{}, snapshot([], epoch1, environmentB)],
      ] as const) {
        const rejected = publish(controlPort, publisher.credential, signal, options);
        rejected.request.end(body);
        const response = await rejected.response;
        assert.equal(response.statusCode, 403, JSON.stringify(options));
        response.resume();
      }
      // Authority is checked before the body: an unfinished first frame still gets its answer.
      for (const [credential, status] of [
        [owner.credential.slice(0, -1), 401],
        [device.credential, 403],
      ] as const) {
        const unauthorized = publish(controlPort, credential, signal);
        unauthorized.request.write(snapshot([row("t1")]).slice(0, 20));
        const response = await unauthorized.response;
        assert.equal(response.statusCode, status);
        response.resume();
        unauthorized.request.destroy();
      }
    });
    assert.deepEqual(diagnostics, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("ends the control stream with access_denied when the publisher is revoked", () =>
  Effect.gen(function* () {
    const { relay, owner, publisher, controlPort, row } = yield* setup();
    const lines = yield* Effect.promise(async (signal) => {
      const stream = publish(controlPort, publisher.credential, signal);
      stream.request.write(snapshot([row("t1")]));
      const lines = await stream.lines();
      assert.deepEqual(await lines.next(), line({ version: 1, status: "accepted", generation: 1 }));
      return lines;
    });
    yield* relay.revokeSession(owner.credential, publisher.sessionId);
    yield* Effect.promise(async () => {
      assert.deepEqual(await lines.next(), line({ version: 1, error: "access_denied" }));
      assert.isTrue((await lines.next()).done);
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("publishes the environment feed through the real connector to a device view", () =>
  Effect.gen(function* () {
    const { activity, device, publisher, controlOrigin, managementOrigin, row } = yield* setup();
    const changes = yield* Queue.unbounded<RelayActivity.RelayActivityChange>();
    yield* Stream.runForEach(activity.changes, (value) => Queue.offer(changes, value)).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    const feed = yield* SelfHostedActivityPublisher.makeFeed;
    yield* feed.setThread(ThreadId.make("t1"), row("t1"));
    yield* SelfHostedActivityPublisher.run({
      environmentId: environmentA,
      environmentName: Effect.succeed("Desk"),
      feed,
      connect: SelfHostedActivityPublisher.connectHttps({
        environmentId: environmentA,
        controlOrigin,
        controlCa: relayTls.cert,
        controlFingerprint: relayFingerprint,
        publisherCredential: publisher.credential,
        relay: { cert: publisherCert },
      }),
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Effect.forkScoped);

    const accepted = yield* Queue.take(changes);
    assert.deepEqual(
      [accepted.cause, accepted.upserts.map((state) => state.threadId)],
      ["snapshot", ["t1"]],
    );
    yield* feed.setThread(ThreadId.make("t2"), row("t2"));
    assert.deepEqual(
      (yield* Queue.take(changes)).upserts.map((state) => state.threadId),
      ["t2"],
    );

    const result = yield* Effect.promise((signal) =>
      view(managementOrigin, device.credential, signal),
    );
    assert.deepEqual(result.environments, [
      { environmentId: environmentA, environmentName: "Desk", connected: true },
    ]);
    assert.deepEqual(
      result.aggregate?.activities.map((state) => state.threadId),
      ["t1", "t2"],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not serve the activity publisher on the management listener", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-activity-mgmt-" });
    let origin = "";
    const logger = Logger.make(({ message }) => {
      origin ||=
        /Self-hosted relay listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(message))?.[1] ??
        "";
    });
    yield* Layer.build(
      SelfHostedRelayApplication.layer({ homeDirectory, port: 0 }).pipe(
        Layer.provide(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
    yield* Effect.promise(async (signal) => {
      for (const suffix of ["/activity/publisher", `/activity/publisher/${environmentA}`]) {
        const response = await fetch(`${origin}${path}${suffix}`, {
          method: "POST",
          headers: { ...auth("credential"), "content-type": "application/x-ndjson" },
          body: snapshot([]),
          signal,
        });
        assert.equal(response.status, 404, suffix);
        await response.arrayBuffer();
      }
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
