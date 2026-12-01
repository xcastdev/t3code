import { expect, it } from "@effect/vitest";
import {
  formatSelfHostedRelayPairingLink,
  SelfHostedRelayDeviceId,
  SelfHostedRelayGrantId,
  SelfHostedRelayId,
} from "@t3tools/contracts/selfHostedRelay";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { makeAccountStore, SelfHostedRelayAccountError } from "./account.ts";
import {
  makeDirectory,
  SelfHostedRelayDirectory,
  SelfHostedRelayManagementFetch,
} from "./discovery.ts";
import { connect } from "./pairing.ts";

const relayId = SelfHostedRelayId.make("relay-one");
const deviceId = SelfHostedRelayDeviceId.make("phone-1");
const pairing = formatSelfHostedRelayPairingLink({
  managementOrigin: "https://relay.example.test:8443",
  relayId,
  credential: "private-pairing-token",
});
const session = {
  version: 1,
  relayId,
  sessionId: SelfHostedRelayGrantId.make("session-one"),
  credential: "private-session-token",
  deviceId,
};

type Storage = "ok" | "unlocked" | "write-fails";

const withDirectory = (fetch: typeof globalThis.fetch, storage: Storage) =>
  Effect.gen(function* () {
    let raw: unknown;
    const fence = yield* Semaphore.make(1);
    const directory = yield* makeDirectory({
      store: makeAccountStore({
        exclusive: (effect) =>
          storage === "unlocked"
            ? Effect.fail(new SelfHostedRelayAccountError({ reason: "storage-unavailable" }))
            : fence.withPermit(effect),
        read: Effect.sync(() => raw),
        write: (value) =>
          storage === "write-fails"
            ? Effect.fail("quota exceeded")
            : Effect.sync(() => {
                raw = value;
              }),
      }),
      connectivity: { status: Effect.succeed("online"), changes: Stream.empty },
      apply: () => Effect.void,
    });
    yield* directory.start;
    return directory;
  }).pipe(Effect.provideService(SelfHostedRelayManagementFetch, fetch));

const run = <A, E>(
  fetch: typeof globalThis.fetch,
  effect: Effect.Effect<A, E, SelfHostedRelayDirectory>,
  storage: Storage = "ok",
) =>
  Effect.gen(function* () {
    const directory = yield* withDirectory(fetch, storage);
    const result = yield* effect.pipe(
      Effect.provideService(SelfHostedRelayDirectory, directory),
      Effect.provideService(SelfHostedRelayManagementFetch, fetch),
      Effect.result,
    );
    return { result, account: yield* directory.account };
  });

it.effect("redeems a pasted pairing at its management origin and configures the account", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const calls: Array<{ url: string; method: string | undefined; auth: string | null }> = [];
      const { result, account } = yield* run(
        async (url, options) => {
          calls.push({
            url: String(url),
            method: options?.method,
            auth: new Headers(options?.headers).get("authorization"),
          });
          return String(url).endsWith("/pairings/redeem")
            ? Response.json(session)
            : Response.json({ version: 1, environments: [] });
        },
        connect({ pairing: `  ${pairing}\n`, label: "Phone" }),
      );
      expect(result._tag).toBe("Success");
      expect(account).toEqual({
        managementOrigin: "https://relay.example.test:8443",
        relayId,
        label: "Phone",
        deviceId,
      });
      expect(calls[0]).toEqual({
        url: "https://relay.example.test:8443/api/self-hosted-relay/v1/pairings/redeem",
        method: "POST",
        auth: "Bearer private-pairing-token",
      });
    }),
  ),
);

const redeemed = "POST /api/self-hosted-relay/v1/pairings/redeem Bearer private-pairing-token";
const revoked =
  "DELETE /api/self-hosted-relay/v1/sessions/session-one Bearer private-session-token";

it.effect.each([
  ["a malformed link", { pairing: "https://relay.example.test/#pairing=x" }, "invalid-pairing", []],
  ["a blank device name", { label: "  " }, "invalid-account", []],
  ["a client that cannot keep an account", { storage: "unlocked" }, "storage-unavailable", []],
  [
    "a session for another relay",
    { reply: () => Response.json({ ...session, relayId: "relay-two" }) },
    "invalid-pairing",
    [redeemed, revoked],
  ],
  [
    "an account that fails to save",
    { storage: "write-fails" },
    "storage-unavailable",
    [redeemed, revoked],
  ],
  [
    "a spent or expired pairing",
    { reply: () => Response.json({}, { status: 401 }) },
    "unauthorized",
    [redeemed],
  ],
  ["an unreachable relay", { reply: () => Response.error() }, "relay-unavailable", [redeemed]],
  [
    "a malformed session",
    { reply: () => Response.json({ version: 1 }) },
    "relay-unavailable",
    [redeemed],
  ],
  [
    "an oversized session",
    { reply: () => Response.json({ ...session, credential: "x".repeat(20_000) }) },
    "relay-unavailable",
    [redeemed],
  ],
] as const)("leaves the account unconfigured for %s", ([, options, reason, requests]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const calls: string[] = [];
      const reply: () => Response =
        "reply" in options ? options.reply : () => Response.json(session);
      const { result, account } = yield* run(
        async (url, init) => {
          calls.push(
            `${init?.method} ${new URL(String(url)).pathname} ${new Headers(init?.headers).get("authorization")}`,
          );
          return init?.method === "DELETE" ? new Response(null, { status: 204 }) : reply();
        },
        connect({
          pairing: "pairing" in options ? options.pairing : pairing,
          label: "label" in options ? options.label : "Phone",
        }),
        "storage" in options ? options.storage : "ok",
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason } });
      expect(account).toBeNull();
      expect(calls).toEqual(requests);
    }),
  ),
);
