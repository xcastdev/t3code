import {
  parseSelfHostedRelayPairingLink,
  SelfHostedRelaySessionCredential,
} from "@t3tools/contracts/selfHostedRelay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import { accountError, readBoundedText, SelfHostedRelayManagementFetch } from "./account.ts";
import { revokeSession } from "./devices.ts";
import { SelfHostedRelayDirectory } from "./discovery.ts";

const REDEEM_PATH = "/api/self-hosted-relay/v1/pairings/redeem";
const MAX_RESPONSE_BYTES = 16 * 1024;
const REQUEST_TIMEOUT = "10 seconds";

const decodeSession = Schema.decodeEffect(Schema.fromJsonString(SelfHostedRelaySessionCredential));

const redeem = Effect.fn("SelfHostedRelayPairing.redeem")(
  function* (managementOrigin: string, credential: string) {
    const managementFetch = (yield* SelfHostedRelayManagementFetch) ?? globalThis.fetch;
    const url = managementOrigin + REDEEM_PATH;
    const web = yield* Effect.tryPromise({
      try: (signal) =>
        managementFetch(url, {
          method: "POST",
          headers: { accept: "application/json", authorization: `Bearer ${credential}` },
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal,
        }),
      catch: () => accountError("relay-unavailable"),
    });
    if (web.redirected) return yield* accountError("relay-unavailable");
    if (web.status === 401) return yield* accountError("unauthorized");
    if (web.status === 403) return yield* accountError("forbidden");
    const response = HttpClientResponse.fromWeb(HttpClientRequest.post(url), web);
    const mediaType = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (response.status !== 200 || mediaType !== "application/json") {
      return yield* accountError("relay-unavailable");
    }
    const text = yield* readBoundedText(response.stream, MAX_RESPONSE_BYTES).pipe(
      Effect.mapError(() => accountError("relay-unavailable")),
    );
    return yield* decodeSession(text, { onExcessProperty: "error" }).pipe(
      Effect.mapError(() => accountError("relay-unavailable")),
    );
  },
  (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => Effect.fail(accountError("relay-unavailable")),
      }),
      Effect.catchDefect(() => Effect.fail(accountError("relay-unavailable"))),
      Effect.withTracerEnabled(false),
    ),
);

/**
 * Redeems a pasted relay pairing link and makes its session this client's relay account,
 * replacing (and withdrawing) any previous one. A pairing is single-use, so everything that can
 * fail locally is checked first, and a session that cannot be kept is revoked.
 */
export const connect = Effect.fn("SelfHostedRelayPairing.connect")(function* (input: {
  readonly pairing: string;
  /** This client's name on the relay, shown to its administrators. */
  readonly label: string;
}) {
  const link = parseSelfHostedRelayPairingLink(input.pairing);
  if (link === null) return yield* accountError("invalid-pairing");
  const directory = yield* SelfHostedRelayDirectory;
  const target = { managementOrigin: link.managementOrigin, label: input.label };
  yield* directory.check(target);
  const session = yield* redeem(link.managementOrigin, link.credential);
  const managementFetch = yield* SelfHostedRelayManagementFetch;
  yield* Effect.gen(function* () {
    if (session.relayId !== link.relayId) return yield* accountError("invalid-pairing");
    yield* directory.configure({ ...target, session });
  }).pipe(
    Effect.onError(() => revokeSession(link.managementOrigin, session, managementFetch)),
    Effect.uninterruptible,
  );
});

/** Withdraws this client's device registration and revokes its session (best effort), then forgets the account. */
export const disconnect = SelfHostedRelayDirectory.use((directory) => directory.clear);
