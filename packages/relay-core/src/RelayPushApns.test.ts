// @effect-diagnostics-next-line nodeBuiltinImport:off -- Disposable signing keys and signature checks.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as RelayPushApns from "./RelayPushApns.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const credentials = { teamId: "TEAM123456", keyId: "KEY1234567", key: privateKey };
const minute = 60 * 1_000;

const decodeSegment = (segment: string) =>
  JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));

it.effect("signs verifiable ES256 provider tokens and reuses each for 50 minutes", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; authorization: string | undefined }> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        seen.push({ url: request.url, authorization: request.headers.authorization });
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    );
    const apns = yield* RelayPushApns.make(credentials).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );
    const request = {
      provider: "apns",
      token: "device-token",
      topic: "com.example.app",
      pushType: "alert",
      priority: 10,
      body: new TextEncoder().encode("{}"),
      environment: "production",
    } as const;

    yield* TestClock.adjust(1_000 * 1_000);
    assert.deepStrictEqual(yield* apns.send(request), { status: "accepted" });
    yield* TestClock.adjust(49 * minute);
    yield* apns.send(request);
    yield* TestClock.adjust(minute);
    yield* apns.send(request);

    assert.deepStrictEqual(
      seen.map(({ url }) => url),
      Array(3).fill("https://api.push.apple.com/3/device/device-token"),
    );
    const [first, reused, rotated] = seen.map(({ authorization }) =>
      authorization!.replace(/^bearer /, ""),
    );
    assert.strictEqual(reused, first);
    assert.notStrictEqual(rotated, first);
    const [header, claims, signature] = first!.split(".");
    assert.deepStrictEqual(decodeSegment(header!), { alg: "ES256", kid: "KEY1234567" });
    assert.deepStrictEqual(decodeSegment(claims!), { iss: "TEAM123456", iat: 1_000 });
    assert.isTrue(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    );
    assert.strictEqual(decodeSegment(rotated!.split(".")[1]!).iat, 1_000 + 50 * 60);
  }),
);

it.effect("keeps device tokens out of trace spans", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))),
    );
    const apns = yield* RelayPushApns.make(credentials).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );
    yield* apns
      .send({
        provider: "apns",
        token: "secret-device-token",
        topic: "com.example.app",
        pushType: "alert",
        priority: 10,
        body: new TextEncoder().encode("{}"),
        environment: "production",
      })
      .pipe(Effect.withTracer(tracer));
    assert.isAbove(spans.length, 0);
    const recorded = JSON.stringify(
      spans.map((span) => [span.name, Object.fromEntries(span.attributes)]),
    );
    assert.notInclude(recorded, "secret-device-token");
  }),
);
