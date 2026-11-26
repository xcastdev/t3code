import { EnvironmentId } from "@t3tools/contracts";
import {
  SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS,
  SelfHostedRelayActivityView,
} from "@t3tools/contracts/selfHostedRelayActivity";
import { RelayActivity, type RelayActivityPublisher } from "@t3tools/relay-core/RelayActivity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { authenticatedRoute, errorResponse, toResponse } from "./SelfHostedRelayHttp.ts";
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
// A full 256-thread snapshot must fit in one frame.
const maxFrameBytes = 512 * 1024;

const closeError = (reason: ReturnType<RelayActivityPublisher["closeReason"]>) =>
  reason === "revoked" ? "access_denied" : reason;

const claimsEnvironment = (value: unknown, environmentId: string) =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly environmentId?: unknown }).environmentId === environmentId;

/** Accepted line, then a heartbeat every renew interval until `closed` yields the closing error. */
export const publisherBody = (generation: number, closed: Effect.Effect<string | undefined>) =>
  Stream.make(encodeLine({ version: 1, status: "accepted", generation })).pipe(
    Stream.concat(
      Stream.fromEffect(closed).pipe(
        Stream.flatMap((error) =>
          error === undefined ? Stream.empty : Stream.make(encodeLine({ version: 1, error })),
        ),
        Stream.merge(
          Stream.tick(SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS).pipe(
            Stream.drop(1),
            Stream.map(() => encodeLine({ version: 1, status: "heartbeat" })),
          ),
          { haltStrategy: "left" },
        ),
      ),
    ),
  );

/** Served on the relay's TLS control listener, after it checked the path's enrolled binding. */
const openPublisher = Effect.fn("SelfHostedRelayActivityHttp.openPublisher")(
  function* (credential: string, environmentId: string) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isNdjson(request)) return publisherError(415, "unsupported_media_type");
    const activity = yield* RelayActivity;
    // Reject a credential before reading up to a full frame of body for it.
    yield* activity.authorizePublisher(credential, EnvironmentId.make(environmentId));
    const scope = yield* Scope.fork(yield* Scope.Scope);
    const read = yield* Scope.provide(readNdjsonFrames(request, maxFrameBytes), scope);
    const first = yield* read.pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail("publisher_timeout" as const),
      }),
    );
    if (first === undefined) return publisherError(400, "invalid_request");
    if (!claimsEnvironment(first.value, environmentId)) {
      yield* Scope.close(scope, Exit.void);
      return publisherError(403, "access_denied");
    }
    const publisher = yield* Scope.provide(activity.openPublisher(credential, first.value), scope);

    // Later frames have no read deadline: the relay lease ends a silent stream.
    const updates = Effect.gen(function* () {
      while (!publisher.signal.aborted) {
        const frame = yield* read;
        if (frame === undefined) return;
        yield* publisher.apply(frame.value);
      }
    }).pipe(
      Effect.catch((error) => {
        if (typeof error === "string") return Effect.succeed(error);
        switch (error._tag) {
          case "RelayAccessDeniedError":
            return Effect.succeed(closeError(publisher.closeReason()) ?? "access_denied");
          case "RelayInputError":
            return Effect.succeed("invalid_request");
        }
      }),
      Effect.catchDefect(() => Effect.succeed("internal_error")),
      Effect.raceFirst(waitForAbort(publisher.signal)),
      Effect.map((error) => error ?? closeError(publisher.closeReason())),
      Effect.ensuring(Scope.close(scope, Exit.void)),
    );

    return HttpServerResponse.stream(publisherBody(publisher.generation, updates), {
      contentType: ndjsonMediaType,
      headers: publisherHeaders,
    });
  },
  Effect.interruptible,
  Effect.catchIf(
    (error) => typeof error === "string",
    (error) => Effect.succeed(publisherError(publisherFailureStatus(error), error)),
  ),
);

/** The control listener's activity route: maps runtime failures like the management routes. */
export const controlPublisherApp = (credential: string, environmentId: string) =>
  openPublisher(credential, environmentId).pipe(
    Effect.catch((error) => Effect.succeed(toResponse(error, publisherHeaders))),
    Effect.catchDefect(() =>
      Effect.succeed(errorResponse(500, "internal_error", publisherHeaders)),
    ),
  );

export const layer = authenticatedRoute(
  "GET",
  "/activity",
  (credential) =>
    Effect.flatMap(RelayActivity, (activity) => activity.view(credential)).pipe(
      Effect.flatMap((view) =>
        HttpServerResponse.schemaJson(SelfHostedRelayActivityView)(view, { headers }),
      ),
    ),
  headers,
);
