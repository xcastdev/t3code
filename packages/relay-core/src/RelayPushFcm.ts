// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no RS256 signing over a KeyObject.
import * as NodeCrypto from "node:crypto";

import type { SelfHostedRelayPushFailureReason } from "@t3tools/contracts/selfHostedRelayPush";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { RelayPushRequest, RelayPushResult } from "./RelayPush.ts";
import { classifyFcmResponse } from "./RelayPushPayloads.ts";

export interface RelayPushFcmCredentials {
  /** The Firebase project, from the service account's `project_id`. */
  readonly projectId: string;
  readonly clientEmail: string;
  /** The service account's RSA private key. */
  readonly key: NodeCrypto.KeyObject;
}

type FcmRequest = Extract<RelayPushRequest, { readonly provider: "fcm" }>;

const STAGE_TIMEOUT = "10 seconds";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ASSERTION_LIFETIME_SECONDS = 3_600;
// Stop using an access token this long before Google says it expires.
const EXPIRY_MARGIN_MS = 60_000;

const decodeAccessToken = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      access_token: Schema.NonEmptyString,
      expires_in: Schema.optional(Schema.Number),
    }),
  ),
);
const decodeFcmError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        status: Schema.optional(Schema.String),
        details: Schema.optional(
          Schema.Array(
            Schema.Struct({
              "@type": Schema.optional(Schema.String),
              errorCode: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    }),
  ),
);

const base64Url = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");

/** The RS256 JWT a service account exchanges for an FCM access token. */
const signFcmAssertion = (credentials: RelayPushFcmCredentials, issuedAtSeconds: number) => {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(
    JSON.stringify({
      iss: credentials.clientEmail,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: TOKEN_URL,
      iat: issuedAtSeconds,
      exp: issuedAtSeconds + ASSERTION_LIFETIME_SECONDS,
    }),
  );
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${claims}`), credentials.key);
  return `${header}.${claims}.${base64Url(signature)}`;
};

const errorCode = (text: string) =>
  Option.match(decodeFcmError(text), {
    onNone: () => undefined,
    onSome: ({ error }) =>
      error.details?.find(
        (detail) => detail["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError",
      )?.errorCode ?? error.status,
  });

/** Sends FCM v1 messages over the provided client. Never retries an uncertain send. */
export const make = Effect.fn("RelayPushFcm.make")(function* (
  credentials: RelayPushFcmCredentials,
) {
  const client = yield* HttpClient.HttpClient;
  // HTTP spans record the URL and headers; APNs puts the device token in the path.
  const execute = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true));
  let cached: { readonly token: string; readonly expiresAtMs: number } | undefined;

  // Nothing reaches FCM until this succeeds, so its failures are definite.
  const authorize = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (cached && now < cached.expiresAtMs) return { token: cached.token };
    const fail = (reason: SelfHostedRelayPushFailureReason) => ({
      failure: { status: "failed", reason } satisfies RelayPushResult,
    });
    const response = yield* execute(
      HttpClientRequest.post(TOKEN_URL).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: signFcmAssertion(credentials, Math.floor(now / 1_000)),
        }),
      ),
    ).pipe(Effect.timeout(STAGE_TIMEOUT), Effect.result);
    if (response._tag === "Failure") {
      return fail(response.failure._tag === "TimeoutError" ? "timeout" : "provider_error");
    }
    const { status } = response.success;
    if (status !== 200) return fail(status >= 400 && status < 500 ? "auth" : "provider_error");
    const text = yield* response.success.text.pipe(
      Effect.timeout(STAGE_TIMEOUT),
      Effect.orElseSucceed(() => ""),
    );
    const body = Option.getOrUndefined(decodeAccessToken(text));
    if (body === undefined) return fail("provider_error");
    cached = {
      token: body.access_token,
      expiresAtMs: now + (body.expires_in ?? ASSERTION_LIFETIME_SECONDS) * 1_000 - EXPIRY_MARGIN_MS,
    };
    return { token: body.access_token };
  });

  const send = Effect.fn("RelayPushFcm.send")(function* (
    request: FcmRequest,
  ): Effect.fn.Return<RelayPushResult> {
    const access = yield* authorize();
    if ("failure" in access) return access.failure;
    const response = yield* execute(
      HttpClientRequest.post(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(credentials.projectId)}/messages:send`,
      ).pipe(
        HttpClientRequest.bearerToken(access.token),
        HttpClientRequest.bodyUint8Array(request.body, "application/json"),
      ),
    ).pipe(Effect.timeout(STAGE_TIMEOUT), Effect.result);
    if (response._tag === "Failure") {
      return {
        status: "uncertain",
        reason: response.failure._tag === "TimeoutError" ? "timeout" : "provider_error",
      };
    }
    const { status } = response.success;
    if (status >= 200 && status < 300) return { status: "accepted" };
    if (status === 401 && cached?.token === access.token) cached = undefined;
    const text = yield* response.success.text.pipe(
      Effect.timeout(STAGE_TIMEOUT),
      Effect.orElseSucceed(() => ""),
    );
    return classifyFcmResponse(status, errorCode(text));
  });

  return { send };
});
