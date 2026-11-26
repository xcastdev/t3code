// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no ES256 signing over a KeyObject.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { RelayPushRequest, RelayPushResult } from "./RelayPush.ts";
import { classifyApnsResponse } from "./RelayPushPayloads.ts";

export interface RelayPushApnsCredentials {
  readonly teamId: string;
  readonly keyId: string;
  /** The team's P-256 `.p8` signing key. */
  readonly key: NodeCrypto.KeyObject;
}

type ApnsRequest = Extract<RelayPushRequest, { readonly provider: "apns" }>;

const STAGE_TIMEOUT = "10 seconds";
// Tokens are valid for an hour; refreshing more than every 20 minutes triggers TooManyProviderTokenUpdates.
const TOKEN_REUSE_MS = 50 * 60 * 1_000;

const decodeReason = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);

const base64Url = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");

/** An APNs provider token: ES256 over `{alg, kid}.{iss, iat}`. */
const signApnsProviderToken = (credentials: RelayPushApnsCredentials, issuedAtSeconds: number) => {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: credentials.keyId }));
  const claims = base64Url(JSON.stringify({ iss: credentials.teamId, iat: issuedAtSeconds }));
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: credentials.key,
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${claims}.${base64Url(signature)}`;
};

/** Sends APNs requests over the provided (HTTP/2) client. Never retries an uncertain send. */
export const make = Effect.fn("RelayPushApns.make")(function* (
  credentials: RelayPushApnsCredentials,
) {
  const client = yield* HttpClient.HttpClient;
  // HTTP spans record the URL and headers; APNs puts the device token in the path.
  const execute = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true));
  let cached: { readonly jwt: string; readonly issuedAtMs: number } | undefined;

  const providerToken = Effect.fnUntraced(function* (rejected?: string) {
    const now = yield* Clock.currentTimeMillis;
    // Concurrent sends rejected with the same token refresh it once between them.
    if (cached && cached.jwt !== rejected && now - cached.issuedAtMs < TOKEN_REUSE_MS) {
      return cached.jwt;
    }
    const jwt = signApnsProviderToken(credentials, Math.floor(now / 1_000));
    cached = { jwt, issuedAtMs: now };
    return jwt;
  });

  const attempt = Effect.fnUntraced(function* (request: ApnsRequest, jwt: string) {
    const host =
      request.environment === "production"
        ? "https://api.push.apple.com"
        : "https://api.sandbox.push.apple.com";
    const outgoing = HttpClientRequest.post(
      `${host}/3/device/${encodeURIComponent(request.token)}`,
    ).pipe(
      HttpClientRequest.setHeaders({
        authorization: `bearer ${jwt}`,
        "apns-topic": request.topic,
        "apns-push-type": request.pushType,
        "apns-priority": String(request.priority),
        ...(request.expiration === undefined
          ? {}
          : { "apns-expiration": String(request.expiration) }),
      }),
      HttpClientRequest.bodyUint8Array(request.body, "application/json"),
    );
    const response = yield* execute(outgoing).pipe(Effect.timeout(STAGE_TIMEOUT), Effect.result);
    if (response._tag === "Failure") {
      const reason = response.failure._tag === "TimeoutError" ? "timeout" : "provider_error";
      return { result: { status: "uncertain", reason } satisfies RelayPushResult, expired: false };
    }
    const { status, headers } = response.success;
    const text =
      status >= 200 && status < 300
        ? ""
        : yield* response.success.text.pipe(
            Effect.timeout(STAGE_TIMEOUT),
            Effect.orElseSucceed(() => ""),
          );
    const reason = Option.getOrUndefined(decodeReason(text))?.reason;
    const apnsId = Option.getOrUndefined(Headers.get(headers, "apns-id"));
    const result: RelayPushResult = {
      ...classifyApnsResponse(status, reason),
      ...(apnsId === undefined ? {} : { apnsId }),
    };
    return { result, expired: status === 403 && reason === "ExpiredProviderToken" };
  });

  const send = Effect.fn("RelayPushApns.send")(function* (
    request: ApnsRequest,
  ): Effect.fn.Return<RelayPushResult> {
    const jwt = yield* providerToken();
    const first = yield* attempt(request, jwt);
    if (!first.expired) return first.result;
    // APNs rejected the request, so one resend with a fresh token cannot duplicate it.
    return (yield* attempt(request, yield* providerToken(jwt))).result;
  });

  return { send };
});
