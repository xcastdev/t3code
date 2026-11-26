import { SelfHostedRelayEnrolledEnvironment } from "@t3tools/contracts/selfHostedRelay";
import { SelfHostedRelayDirectoryDiscovery } from "@t3tools/contracts/selfHostedRelayDirectory";
import { RelayDirectory } from "@t3tools/relay-core/RelayDirectory";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { authenticatedRoute } from "./SelfHostedRelayHttp.ts";
import {
  encodeLine,
  isNdjson,
  ndjsonMediaType,
  publisherError,
  publisherFailureStatus,
  publisherHeaders,
  readNdjsonFrames,
  waitForAbort,
} from "./SelfHostedRelayNdjson.ts";

const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const maxFrameBytes = 16 * 1024;

const parsedDirectoryQuery = HttpRouter.schemaParams(
  Schema.Struct({
    environmentId: Schema.optionalKey(SelfHostedRelayEnrolledEnvironment.fields.environmentId),
  }),
  { onExcessProperty: "error" },
);

const directoryQuery = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  yield* Effect.try({
    try: () => decodeURIComponent(request.url.split("?", 2)[1] ?? ""),
    catch: () => "invalid_request" as const,
  });
  return yield* parsedDirectoryQuery;
});

const readFrames = Effect.fn("SelfHostedRelayDirectoryHttp.readFrames")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const next = yield* readNdjsonFrames(request, maxFrameBytes);
  return next.pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail("publisher_timeout" as const),
    }),
  );
});

const openPublisher = Effect.fn("SelfHostedRelayDirectoryHttp.openPublisher")(
  function* (credential: string) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isNdjson(request)) {
      return publisherError(415, "unsupported_media_type");
    }
    const directory = yield* RelayDirectory;
    const scope = yield* Scope.fork(yield* Scope.Scope);
    const read = yield* Scope.provide(readFrames(request), scope);
    const first = yield* read;
    if (first === undefined) return publisherError(400, "invalid_request");
    const lease = yield* Scope.provide(directory.openPublisher(credential, first.value), scope);

    const updates = Effect.gen(function* () {
      while (!lease.signal.aborted) {
        const frame = yield* read;
        if (frame === undefined) return;
        yield* lease.replace(frame.value);
      }
    }).pipe(
      Effect.catch((error) => {
        if (typeof error === "string") return Effect.succeed(error);
        switch (error._tag) {
          case "RelayAccessDeniedError":
            return Effect.succeed("access_denied");
          case "RelayInputError":
            return Effect.succeed("invalid_request");
          case "RelayDirectoryPublisherClosedError":
            return Effect.void;
        }
      }),
      Effect.catchDefect(() => Effect.succeed("internal_error")),
      Effect.raceFirst(waitForAbort(lease.signal)),
      Effect.ensuring(Scope.close(scope, Exit.void)),
    );

    const body = Stream.suspend(() =>
      lease.signal.aborted
        ? Stream.empty
        : Stream.make(encodeLine({ version: 1, status: "accepted" })).pipe(
            Stream.concat(
              Stream.fromEffect(updates).pipe(
                Stream.flatMap((error) =>
                  error === undefined
                    ? Stream.empty
                    : Stream.make(encodeLine({ version: 1, error })),
                ),
              ),
            ),
          ),
    );
    return HttpServerResponse.stream(body, {
      contentType: ndjsonMediaType,
      headers: publisherHeaders,
    });
  },
  Effect.interruptible,
  Effect.catchTags({
    RelayDirectoryPublisherLimitError: ({ reason }) =>
      Effect.succeed(
        reason === "environment-busy"
          ? publisherError(409, "environment_busy")
          : publisherError(503, "publisher_capacity"),
      ),
    RelayDirectoryPublisherClosedError: () =>
      Effect.succeed(publisherError(409, "publisher_closed")),
  }),
  Effect.catchIf(
    (error) => typeof error === "string",
    (error) => Effect.succeed(publisherError(publisherFailureStatus(error), error)),
  ),
);

export const layer = Layer.mergeAll(
  authenticatedRoute(
    "GET",
    "/directory",
    (credential) =>
      Effect.gen(function* () {
        const directory = yield* RelayDirectory;
        const { environmentId } = yield* directoryQuery.pipe(
          Effect.mapError(() => "invalid_request" as const),
        );
        const result = yield* directory.discover(credential, environmentId);
        return yield* HttpServerResponse.schemaJson(SelfHostedRelayDirectoryDiscovery)(result, {
          headers,
        });
      }),
    headers,
  ),
  authenticatedRoute("POST", "/directory/publisher", openPublisher, publisherHeaders),
);
