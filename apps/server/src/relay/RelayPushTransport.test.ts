// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate disposable provider signing keys.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Load the loopback TLS fixtures.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The Firebase stub owns a raw HTTP listener.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Raw provider HTTP streams.
import type * as NodeStream from "node:stream";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { expect, it } from "@effect/vitest";
import type { RelayPushRequest } from "@t3tools/relay-core/RelayPush";
import * as RelayPushApns from "@t3tools/relay-core/RelayPushApns";
import * as RelayPushFcm from "@t3tools/relay-core/RelayPushFcm";
import { fcmMessageBody, jsonBytes } from "@t3tools/relay-core/RelayPushPayloads";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

async function listenOnLoopback(server: NodeHttp.Server | NodeHttp2.Http2SecureServer) {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a loopback TCP listener");
  }
  return `127.0.0.1:${address.port}`;
}

function readBody(request: NodeStream.Readable, onBody: (body: string) => void) {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    body += chunk;
  });
  request.on("error", () => undefined);
  request.on("end", () => {
    if (!request.destroyed) onBody(body);
  });
}

function loopbackHttpLayer(
  loopbackOrigin: string,
  providerOrigin: string,
  tlsCertificate?: Buffer,
) {
  return Layer.effect(
    HttpClient.HttpClient,
    HttpClient.HttpClient.useSync(
      HttpClient.mapRequestEffect((request) => {
        const url = new URL(request.url);
        if (url.origin !== providerOrigin && url.href !== "https://oauth2.googleapis.com/token") {
          return Effect.die(new Error(`Unexpected provider URL: ${url.href}`));
        }
        return Effect.succeed(
          HttpClientRequest.setUrl(request, loopbackOrigin + url.pathname + url.search),
        );
      }),
    ),
  ).pipe(
    Layer.provide(
      NodeHttpClient.layerUndiciOptions(
        tlsCertificate ? { allowH2: true, connect: { ca: tlsCertificate } } : {},
      ),
    ),
  );
}

interface ApnsReceived {
  readonly alpn: string | undefined;
  readonly headers: NodeHttp2.IncomingHttpHeaders;
  readonly body: string;
}

type ApnsResponder = (
  stream: NodeHttp2.ServerHttp2Stream,
  headers: NodeHttp2.IncomingHttpHeaders,
  received: ReadonlyArray<ApnsReceived>,
) => void;

/** A TLS HTTP/2 APNs receiver on loopback and an APNs client that reaches it. */
const apnsFixture = Effect.fn("RelayPushTransportTest.apnsFixture")(function* (
  respond: ApnsResponder,
) {
  const cert = NodeFS.readFileSync(new URL("./fixtures/relay-push-apns-cert.pem", import.meta.url));
  const key = NodeFS.readFileSync(new URL("./fixtures/relay-push-apns-key.pem", import.meta.url));
  const received: Array<ApnsReceived> = [];
  const receiver = yield* Effect.acquireDisposable(
    Effect.sync(() => NodeHttp2.createSecureServer({ cert, key, allowHTTP1: false })),
  );
  receiver.on("stream", (stream, headers) => {
    readBody(stream, (body) => {
      received.push({ alpn: stream.session?.alpnProtocol, headers, body });
      respond(stream, headers, received);
    });
  });
  const origin = `https://${yield* Effect.promise(() => listenOnLoopback(receiver))}`;
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const apns = yield* RelayPushApns.make({
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    key: privateKey,
  }).pipe(
    // Built in the test's scope so the HTTP/2 client outlives construction.
    Effect.provideContext(
      yield* Layer.build(loopbackHttpLayer(origin, "https://api.sandbox.push.apple.com", cert)),
    ),
  );
  return { apns, received };
});

const apnsRequest = (
  token: string,
  overrides: Partial<Extract<RelayPushRequest, { provider: "apns" }>> = {},
) =>
  ({
    provider: "apns",
    token,
    topic: "com.t3tools.test",
    pushType: "alert",
    priority: 10,
    body: jsonBytes({ aps: { alert: { title: "Thread", body: "Input: Project" } } }),
    environment: "sandbox",
    ...overrides,
  }) satisfies RelayPushRequest;

const authorization = expect.stringMatching(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);

it.live("sends APNs alert and Live Activity requests over TLS HTTP/2", () =>
  Effect.gen(function* () {
    const { apns, received } = yield* apnsFixture((stream, headers) => {
      if (headers[":path"] === "/3/device/expired-token") {
        stream.respond({ ":status": 410, "apns-id": "expired-id" });
        stream.end('{"reason":"Unregistered"}');
        return;
      }
      stream.respond({ ":status": 200, "apns-id": "activity-id" });
      stream.end();
    });
    const update = { aps: { event: "update", timestamp: 0, "content-state": {} } };

    expect(
      yield* apns.send(
        apnsRequest("activity-token", {
          topic: "com.t3tools.test.push-type.liveactivity",
          pushType: "liveactivity",
          priority: 5,
          expiration: 600,
          body: jsonBytes(update),
        }),
      ),
    ).toEqual({ status: "accepted", apnsId: "activity-id" });
    expect(yield* apns.send(apnsRequest("expired-token"))).toEqual({
      status: "failed",
      reason: "unregistered",
      apnsId: "expired-id",
    });

    const [activity, alert] = received;
    expect(activity).toMatchObject({
      alpn: "h2",
      headers: {
        ":method": "POST",
        ":path": "/3/device/activity-token",
        authorization,
        "apns-priority": "5",
        "apns-push-type": "liveactivity",
        "apns-topic": "com.t3tools.test.push-type.liveactivity",
        "apns-expiration": "600",
        "content-type": "application/json",
      },
    });
    expect(JSON.parse(activity!.body)).toEqual(update);
    expect(alert).toMatchObject({
      alpn: "h2",
      headers: {
        ":path": "/3/device/expired-token",
        authorization: activity!.headers.authorization,
        "apns-priority": "10",
        "apns-push-type": "alert",
        "apns-topic": "com.t3tools.test",
      },
    });
    expect(alert!.headers["apns-expiration"]).toBeUndefined();
  }),
);

it.live("refreshes an expired provider token once and resends", () =>
  Effect.gen(function* () {
    const { apns, received } = yield* apnsFixture((stream, headers, seen) => {
      const firstAttempt = seen.filter((r) => r.headers[":path"] === headers[":path"]).length === 1;
      if (headers[":path"] === "/3/device/always-expired" || firstAttempt) {
        stream.respond({ ":status": 403 });
        stream.end('{"reason":"ExpiredProviderToken"}');
        return;
      }
      stream.respond({ ":status": 200 });
      stream.end();
    });

    expect(yield* apns.send(apnsRequest("recovers"))).toEqual({ status: "accepted" });
    expect(yield* apns.send(apnsRequest("always-expired"))).toEqual({
      status: "failed",
      reason: "auth",
    });

    expect(received.map(({ headers }) => headers[":path"])).toEqual([
      "/3/device/recovers",
      "/3/device/recovers",
      "/3/device/always-expired",
      "/3/device/always-expired",
    ]);
    const tokens = received.map(({ headers }) => headers.authorization);
    expect(tokens[1]).not.toBe(tokens[0]);
    // The refreshed token serves the next send; its rejection refreshes once more, then stops.
    expect(tokens[2]).toBe(tokens[1]);
    expect(tokens[3]).not.toBe(tokens[2]);
  }),
);

it.effect("reports a stalled APNs send as uncertain after 10 seconds and never resends it", () =>
  Effect.gen(function* () {
    const arrived = yield* Deferred.make<void>();
    const { apns, received } = yield* apnsFixture(() => {
      Deferred.doneUnsafe(arrived, Effect.void);
    });
    const send = yield* Effect.forkChild(apns.send(apnsRequest("stalled")));
    yield* Deferred.await(arrived);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(send)).toEqual({ status: "uncertain", reason: "timeout" });
    expect(received).toHaveLength(1);
  }),
);

it.live("sends a data-only Android message through the FCM provider seam", () =>
  Effect.gen(function* () {
    const requests: Array<{
      method: string | undefined;
      path: string | undefined;
      authorization: string | undefined;
      contentType: string | undefined;
      body: string;
    }> = [];
    const endpoint = yield* Effect.acquireDisposable(
      Effect.sync(() =>
        NodeHttp.createServer((request, response) => {
          readBody(request, (body) => {
            requests.push({
              method: request.method,
              path: request.url,
              authorization: request.headers.authorization,
              contentType: request.headers["content-type"],
              body,
            });
            response.setHeader("content-type", "application/json");
            if (request.url === "/token") {
              response.end('{"access_token":"stub-access-token","expires_in":3600}');
            } else if (request.url === "/v1/projects/test-project/messages:send") {
              response.end('{"name":"projects/test-project/messages/test-message"}');
            } else {
              response.statusCode = 404;
              response.end("{}");
            }
          });
        }),
      ),
    );
    const origin = `http://${yield* Effect.promise(() => listenOnLoopback(endpoint))}`;
    const { privateKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const message = fcmMessageBody({
      token: "device-token",
      appId: "com.t3tools.t3code.dev",
      data: { t3_kind: "agent_activity", active: "true", environmentId: "env" },
      alert: false,
    });

    const result = yield* Effect.gen(function* () {
      const fcm = yield* RelayPushFcm.make({
        projectId: "test-project",
        clientEmail: "push@test-project.iam.gserviceaccount.com",
        key: privateKey,
      });
      return yield* fcm.send({
        provider: "fcm",
        appId: "com.t3tools.t3code.dev",
        token: "device-token",
        body: jsonBytes(message),
      });
    }).pipe(Effect.provide(loopbackHttpLayer(origin, "https://fcm.googleapis.com")));

    expect(result).toEqual({ status: "accepted" });
    expect(requests.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/token"],
      ["POST", "/v1/projects/test-project/messages:send"],
    ]);
    const [token, sent] = requests;
    expect(token!.contentType).toMatch(/^application\/x-www-form-urlencoded(?:;|$)/);
    expect(sent!.contentType).toMatch(/^application\/json(?:;|$)/);
    const grant = new URLSearchParams(token!.body);
    expect(grant.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(grant.get("assertion")).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sent!.authorization).toBe("Bearer stub-access-token");
    expect(JSON.parse(sent!.body)).toEqual({
      message: {
        token: "device-token",
        data: { t3_kind: "agent_activity", active: "true", environmentId: "env" },
        android: {
          priority: "HIGH",
          ttl: "300s",
          collapse_key: "t3-agent-activity",
          restricted_package_name: "com.t3tools.t3code.dev",
        },
      },
    });
  }),
);
