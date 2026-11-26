// @effect-diagnostics-next-line nodeBuiltinImport:off -- Disposable service account keys.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as RelayPushFcm from "./RelayPushFcm.ts";

const { privateKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = {
  projectId: "example-push",
  clientEmail: "push@example-push.iam.gserviceaccount.com",
  key: privateKey,
};
const request = {
  provider: "fcm",
  appId: "com.example.app",
  token: "device-token",
  body: new TextEncoder().encode('{"message":{}}'),
} as const;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fake = (respond: (path: string, authorization: string | undefined) => Response) => {
  const paths: Array<string> = [];
  const client = HttpClient.make((outgoing, url) =>
    Effect.sync(() => {
      paths.push(url.pathname);
      return HttpClientResponse.fromWeb(
        outgoing,
        respond(url.pathname, outgoing.headers.authorization),
      );
    }),
  );
  return { paths, client };
};

it.effect("caches the access token until it expires and drops it after a 401", () =>
  Effect.gen(function* () {
    let issued = 0;
    const { paths, client } = fake((path, authorization) => {
      if (path === "/token") {
        issued += 1;
        return json(200, { access_token: `access-${issued}`, expires_in: 600 });
      }
      return authorization === "Bearer access-2"
        ? json(401, { error: { status: "UNAUTHENTICATED" } })
        : json(200, { name: "projects/example-push/messages/1" });
    });
    const fcm = yield* RelayPushFcm.make(credentials).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );

    assert.deepStrictEqual(yield* fcm.send(request), { status: "accepted" });
    yield* TestClock.adjust(8 * 60 * 1_000);
    yield* fcm.send(request);
    // Within the one-minute margin before expiry, the token is replaced.
    yield* TestClock.adjust(60 * 1_000);
    assert.deepStrictEqual(yield* fcm.send(request), { status: "failed", reason: "auth" });
    assert.deepStrictEqual(yield* fcm.send(request), { status: "accepted" });

    const send = "/v1/projects/example-push/messages:send";
    assert.deepStrictEqual(paths, ["/token", send, send, "/token", send, "/token", send]);
  }),
);

it.effect("fails without sending when authorization fails, and reads FCM error codes", () =>
  Effect.gen(function* () {
    let tokenStatus = 400;
    const { paths, client } = fake((path) =>
      path === "/token"
        ? tokenStatus === 200
          ? json(200, { access_token: "access" })
          : json(tokenStatus, { error: "invalid_grant" })
        : json(404, {
            error: {
              status: "NOT_FOUND",
              details: [
                {
                  "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                  errorCode: "UNREGISTERED",
                },
              ],
            },
          }),
    );
    const fcm = yield* RelayPushFcm.make(credentials).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );

    assert.deepStrictEqual(yield* fcm.send(request), { status: "failed", reason: "auth" });
    tokenStatus = 200;
    assert.deepStrictEqual(yield* fcm.send(request), {
      status: "failed",
      reason: "unregistered",
    });
    assert.deepStrictEqual(paths, ["/token", "/token", "/v1/projects/example-push/messages:send"]);
  }),
);

it.effect("keeps device and access tokens out of trace spans", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const { client } = fake((path) =>
      path === "/token"
        ? json(200, { access_token: "secret-access-token" })
        : json(200, { name: "projects/example-push/messages/1" }),
    );
    const fcm = yield* RelayPushFcm.make(credentials).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );
    yield* fcm
      .send({ ...request, body: new TextEncoder().encode('{"message":{"token":"secret-device"}}') })
      .pipe(Effect.withTracer(tracer));
    assert.isAbove(spans.length, 0);
    const recorded = JSON.stringify(
      spans.map((span) => [span.name, Object.fromEntries(span.attributes)]),
    );
    assert.notInclude(recorded, "secret-access-token");
    assert.notInclude(recorded, "secret-device");
    assert.notInclude(recorded, "googleapis");
  }),
);
