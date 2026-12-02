import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import { relayHookBaseUrl } from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import { reapOrphanedRelayClients } from "./orphanedRelayClients.ts";

/**
 * Connect secrets stay while the hosted relay can still hand over webhooks it accepted before the
 * cutover, then go once. Names are spelled out because the Connect code that wrote them is gone.
 */
const RECORD_SECRET = "hosted-connect-retirement";
const RELAY_URL_SECRET = "cloud-relay-url";
const TUNNEL_CONFIG_SECRET = "cloud-endpoint-runtime-config";
const LINK_MARKERS = [RELAY_URL_SECRET, TUNNEL_CONFIG_SECRET, "cloud-linked-user-id"];
const HOSTED_SECRETS = [
  ...LINK_MARKERS,
  "cloud-cli-desired-link",
  "cloud-cli-oauth-token",
  "cloud-relay-issuer",
  "cloud-relay-environment-credential",
  "cloud-mint-ed25519-public-key",
  "cloud-endpoint-confirmed-origin",
  "cloud-endpoint-http2-fallback",
  "cloud-publish-agent-activity",
  "cloud-hold-webhooks-while-offline",
  "cloud-link-revoked",
];
const HOSTED_SECRET_PREFIXES = [
  "cloud-mint-nonce-",
  "cloud-mint-jti-",
  "cloud-health-nonce-",
  "cloud-health-jti-",
];
/** Sessions and pairing links T3 Connect minted; none are honoured any more. */
const CONNECT_SUBJECT = "cloud-connect";
/** The hosted relay expires a held delivery after 24 hours; the margin covers clock skew. */
const PURGE_AFTER = Duration.toMillis(Duration.hours(25));
/** A longer gap means the clock that stamped the cutover cannot be trusted to purge. */
const PURGE_PLAUSIBLE_WITHIN = Duration.toMillis(Duration.days(366));

const RetirementRecord = Schema.Struct({
  version: Schema.Literal(1),
  closedAt: Schema.Number,
  hookBaseUrl: Schema.NullOr(Schema.String),
  purgedAt: Schema.optionalKey(Schema.Number),
});
type RetirementRecord = typeof RetirementRecord.Type;
const RetirementRecordJson = Schema.fromJsonString(RetirementRecord);
const decodeRecord = Schema.decodeUnknownOption(RetirementRecordJson);
const encodeRecord = Schema.encodeSync(RetirementRecordJson);
const decodeTunnelName = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ tunnelName: Schema.optional(Schema.String) })),
);

export interface RetiredHostedHooks {
  /** The hosted hook base senders may still call; null when it was never known. */
  readonly baseUrl: string | null;
  /** When this server stopped using Connect; later hosted deliveries are refused. */
  readonly closedAt: number;
}

export class HostedConnectRetirement extends Context.Service<
  HostedConnectRetirement,
  {
    /** None when the server never linked T3 Connect, or before activation. */
    readonly retiredHooks: Effect.Effect<Option.Option<RetiredHostedHooks>>;
    /** Completes once this start has stamped, purged or cleared its record. */
    readonly settled: Effect.Effect<void>;
  }
>()("t3/upgrade/HostedConnectRetirement") {}

const text = (bytes: Option.Option<Uint8Array>) =>
  Option.map(bytes, (value) => new TextDecoder().decode(value));

const readRecord = Effect.fn("HostedConnectRetirement.readRecord")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return (yield* secrets.get(RECORD_SECRET)).pipe(text, Option.flatMap(decodeRecord));
});

const hooksOf = (record: RetirementRecord): RetiredHostedHooks => ({
  baseUrl: record.hookBaseUrl,
  closedAt: record.closedAt,
});

/** Stamps the cutover on the first start without Connect and purges once the drain is over. */
const settleRetirement = Effect.fn("HostedConnectRetirement.settle")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  const readText = (name: string) => secrets.get(name).pipe(Effect.map(text));
  const write = (record: RetirementRecord) =>
    secrets.set(RECORD_SECRET, new TextEncoder().encode(encodeRecord(record)));

  const saved = yield* readRecord();
  let record: RetirementRecord;
  if (Option.isSome(saved)) {
    record = saved.value;
  } else {
    const markers = yield* Effect.forEach(LINK_MARKERS, readText);
    if (markers.every(Option.isNone)) return Option.none<RetiredHostedHooks>();
    const [relayUrl, tunnelConfig] = markers;
    const tunnelName = Option.flatMap(tunnelConfig ?? Option.none(), decodeTunnelName).pipe(
      Option.flatMap((value) => Option.fromUndefinedOr(value.tunnelName)),
    );
    record = {
      version: 1,
      closedAt: now,
      hookBaseUrl: Option.match(relayUrl ?? Option.none(), {
        onNone: () => null,
        onSome: (url) =>
          relayHookBaseUrl({ relayUrl: url, tunnelName: Option.getOrUndefined(tunnelName) }),
      }),
    };
    yield* write(record);
    yield* Effect.logInfo("T3 Connect is retired; finishing webhooks it accepted before now", {
      purgeAfter: DateTime.formatIso(DateTime.makeUnsafe(now + PURGE_AFTER)),
    });
  }

  if (record.purgedAt === undefined && now >= record.closedAt + PURGE_AFTER) {
    if (now - record.closedAt > PURGE_PLAUSIBLE_WITHIN) {
      yield* Effect.logWarning("Keeping T3 Connect leftovers: the retirement time looks wrong", {
        closedAt: DateTime.formatIso(DateTime.makeUnsafe(record.closedAt)),
      });
    } else {
      const prefixed = yield* fileSystem
        .readDirectory(config.secretsDir)
        .pipe(
          Effect.map((names) =>
            names.flatMap((name) =>
              name.endsWith(".bin") &&
              HOSTED_SECRET_PREFIXES.some((prefix) => name.startsWith(prefix))
                ? [name.slice(0, -".bin".length)]
                : [],
            ),
          ),
        );
      const names = [...HOSTED_SECRETS, ...prefixed];
      yield* Effect.forEach(names, secrets.remove, { discard: true });
      record = { ...record, purgedAt: now };
      yield* write(record);
      yield* Effect.logInfo("Removed T3 Connect leftovers", { secrets: names.length });
    }
  }
  return Option.some(hooksOf(record));
});

const revokeConnectClients = Effect.fn("HostedConnectRetirement.revokeConnectClients")(
  function* () {
    const sessions = yield* SessionStore.SessionStore;
    const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
    const staleSessions = (yield* sessions.listActive()).filter(
      (session) => session.subject === CONNECT_SUBJECT,
    );
    const staleLinks = (yield* pairingLinks.listActive()).filter(
      (link) => link.subject === CONNECT_SUBJECT,
    );
    yield* Effect.forEach(staleSessions, (session) => sessions.revoke(session.sessionId), {
      discard: true,
    });
    yield* Effect.forEach(staleLinks, (link) => pairingLinks.revoke(link.id), { discard: true });
    if (staleSessions.length > 0 || staleLinks.length > 0) {
      yield* Effect.logInfo("Revoked T3 Connect clients", {
        sessions: staleSessions.length,
        pairingLinks: staleLinks.length,
      });
    }
  },
);

/**
 * Writes wait for activation, so a standby or trial server never stamps, purges, revokes or
 * stops anything. Failures only log; the next start tries again.
 */
export const layer = Layer.effect(
  HostedConnectRetirement,
  Effect.gen(function* () {
    const settledSignal = yield* Deferred.make<void>();
    // A record from an earlier start is in force immediately; a first one after activation.
    const state = yield* Ref.make(
      Option.map(yield* readRecord().pipe(Effect.orElseSucceed(Option.none)), hooksOf),
    );
    const config = yield* ServerConfig.ServerConfig;
    yield* forkParked(
      settleRetirement().pipe(
        Effect.flatMap((hooks) => Ref.set(state, hooks)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not settle T3 Connect leftovers", { cause }),
        ),
        Effect.andThen(
          revokeConnectClients().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not revoke T3 Connect clients", { cause }),
            ),
          ),
        ),
        Effect.andThen(
          reapOrphanedRelayClients(config.stateDir).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not stop leftover T3 Connect tunnel clients", { cause }),
            ),
          ),
        ),
        Effect.ensuring(Deferred.succeed(settledSignal, undefined)),
      ),
    );
    return HostedConnectRetirement.of({
      retiredHooks: Ref.get(state),
      settled: Deferred.await(settledSignal),
    });
  }),
);
