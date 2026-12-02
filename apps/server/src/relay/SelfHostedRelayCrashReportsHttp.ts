import { SelfHostedRelayRevokeDeviceInput } from "@t3tools/contracts/selfHostedRelay";
import {
  SELF_HOSTED_RELAY_CRASH_REPORT_MAX_BODY_BYTES,
  SelfHostedRelayCrashReportBatch,
  SelfHostedRelayCrashReportResult,
} from "@t3tools/contracts/selfHostedRelayCrashReports";
import * as RelayCrashReports from "@t3tools/relay-core/RelayCrashReports";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { authenticatedRoute, errorResponse, json, readPath } from "./SelfHostedRelayHttp.ts";

const invalid = "invalid_request" as const;
const tooLarge = "body_too_large" as const;
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const decodeBatch = Schema.decodeUnknownEffect(SelfHostedRelayCrashReportBatch, {
  onExcessProperty: "error",
});

const readBatch = Effect.fn("SelfHostedRelayCrashReportsHttp.readBatch")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const mediaType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return yield* Effect.fail(invalid);
  if (
    Number(request.headers["content-length"] ?? 0) > SELF_HOSTED_RELAY_CRASH_REPORT_MAX_BODY_BYTES
  ) {
    return yield* Effect.fail(tooLarge);
  }
  return yield* request.json.pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(SELF_HOSTED_RELAY_CRASH_REPORT_MAX_BODY_BYTES),
    ),
    Effect.flatMap(decodeBatch),
    Effect.mapError((): typeof invalid => invalid),
  );
});

const routes = (reports: RelayCrashReports.RelayCrashReports["Service"]) =>
  authenticatedRoute("POST", "/devices/:deviceId/crash-reports", (credential) =>
    Effect.gen(function* () {
      const { deviceId } = yield* readPath(SelfHostedRelayRevokeDeviceInput);
      const request = yield* HttpServerRequest.HttpServerRequest;
      // The body is read only after the credential may write for this device.
      return yield* reports.ingest(credential, deviceId, readBatch(request)).pipe(
        Effect.flatMap(json(SelfHostedRelayCrashReportResult)),
        Effect.catchIf(
          (error): error is typeof tooLarge => error === tooLarge,
          () => Effect.succeed(errorResponse(413, tooLarge)),
        ),
        Effect.catchTags({
          RelayCrashReportRateLimitedError: ({ retryAfterSeconds }) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { version: 1, error: "rate_limited" },
                { status: 429, headers: { ...headers, "retry-after": String(retryAfterSeconds) } },
              ),
            ),
        }),
      );
    }),
  );

/** Device crash report intake; needs the relay runtime, store and diagnostics from the listener. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    return routes(yield* RelayCrashReports.RelayCrashReports);
  }),
).pipe(Layer.provide(RelayCrashReports.layer));
