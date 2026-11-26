import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http";
import * as Pull from "effect/Pull";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { errorResponse } from "./SelfHostedRelayHttp.ts";

export const ndjsonMediaType = "application/x-ndjson";
export const publisherHeaders = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  connection: "close",
};
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const encodeLine = (value: unknown) => encoder.encode(JSON.stringify(value) + "\n");

export const isNdjson = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() === ndjsonMediaType;

export const publisherError = (status: number, error: string) =>
  errorResponse(status, error, publisherHeaders);

export const publisherFailureStatus = (
  error: "invalid_request" | "frame_too_large" | "publisher_timeout",
) => (error === "frame_too_large" ? 413 : error === "publisher_timeout" ? 408 : 400);

/**
 * Reads one JSON value per newline from a request body, bounded per frame. The returned effect
 * yields `undefined` at a clean end of stream. Callers own the span and any per-frame timeout.
 */
export const readNdjsonFrames = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxFrameBytes: number,
) {
  const pull = (yield* Stream.toPull(request.stream)).pipe(
    Pull.catchDone(() => Effect.succeed([] as const)),
    Effect.mapError(() => "invalid_request" as const),
  );
  // Grow on demand so large-frame routes do not pin their maximum per idle connection.
  let buffer = new Uint8Array(Math.min(maxFrameBytes, 16 * 1024));
  let chunks: readonly Uint8Array[] = [];
  let index = 0;
  let offset = 0;
  let length = 0;

  // Re-run per frame; the stream has a single reader and traces the request at its boundary.
  return Effect.gen(function* () {
    for (;;) {
      if (index === chunks.length) {
        chunks = yield* pull;
        index = 0;
        offset = 0;
        if (chunks.length === 0) {
          if (length === 0) return undefined;
          return yield* Effect.fail("invalid_request" as const);
        }
      }
      const chunk = chunks[index]!;
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      const bytes = chunk.subarray(offset, end);
      if (length + bytes.length > maxFrameBytes) {
        return yield* Effect.fail("frame_too_large" as const);
      }
      if (length + bytes.length > buffer.length) {
        const grown = new Uint8Array(
          Math.min(maxFrameBytes, Math.max(buffer.length * 2, length + bytes.length)),
        );
        grown.set(buffer.subarray(0, length));
        buffer = grown;
      }
      buffer.set(bytes, length);
      length += bytes.length;

      if (newline === -1 || end + 1 === chunk.length) {
        index++;
        offset = 0;
      } else {
        offset = end + 1;
      }
      if (newline !== -1) {
        const data = buffer.subarray(0, length);
        length = 0;
        const value = yield* Effect.try({
          try: () => decoder.decode(data),
          catch: () => "invalid_request" as const,
        }).pipe(
          Effect.flatMap(parseJson),
          Effect.mapError(() => "invalid_request" as const),
        );
        return { value };
      }
    }
  });
});

export const waitForAbort = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const abort = () => resume(Effect.void);
    signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
