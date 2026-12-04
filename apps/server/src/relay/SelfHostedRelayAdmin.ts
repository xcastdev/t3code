import { ExternalNotificationTestResult } from "@t3tools/contracts";
import {
  formatSelfHostedRelayPairingLink,
  SelfHostedRelayGrant,
  SelfHostedRelayId,
  SelfHostedRelayPairingCredential,
  SelfHostedRelayRuntimeStatus,
  SelfHostedRelaySessionCredential,
} from "@t3tools/contracts/selfHostedRelay";
import {
  isLoopbackHost,
  parseSelfHostedRelayAdminLink,
  SELF_HOSTED_RELAY_ADMIN_BACKUP_ROUTE_PREFIX,
  SelfHostedRelayAdminError,
  type SelfHostedRelayAdminErrorReason,
  type SelfHostedRelayAdminIssuePairingInput,
  type SelfHostedRelayAdminLink,
  type SelfHostedRelayAdminRead,
  type SelfHostedRelayAdminReadResult,
  type SelfHostedRelayAdminUpdate,
  type SelfHostedRelayAdminWrite,
  type SelfHostedRelayAdminWriteResult,
  SelfHostedRelayDeviceList,
  SelfHostedRelayGrantList,
  SelfHostedRelayHookPolicyList,
} from "@t3tools/contracts/selfHostedRelayAdmin";
import { SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER } from "@t3tools/contracts/selfHostedRelayBackup";
import {
  SelfHostedRelayDiagnostics,
  SelfHostedRelayExternalDestinationList,
} from "@t3tools/contracts/selfHostedRelayNotifications";
import { SelfHostedRelayPushStatus } from "@t3tools/contracts/selfHostedRelayPush";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";

const LINK_SECRET = "self-hosted-relay-admin-link";
const PREFIX = "/api/self-hosted-relay/v1";
const REQUEST_TIMEOUT = "15 seconds";
const EXPORT_TIMEOUT = "5 minutes";
const DOWNLOAD_TOKEN_TTL_MS = 60_000;

/** The environment's relay administration grant; lives only in the secret store. */
const StoredLink = Schema.Struct({
  version: Schema.Literal(1),
  managementOrigin: Schema.String,
  relayId: SelfHostedRelayId,
  sessionId: SelfHostedRelaySessionCredential.fields.sessionId,
  credential: Schema.String,
  /** Reaches this server's in-process relay, at whatever port it listens on now. */
  embedded: Schema.Boolean,
  /** The owner this environment bootstrapped for that relay. */
  bootstrapped: Schema.optionalKey(Schema.Literal(true)),
});
type StoredLink = typeof StoredLink.Type;
const StoredLinkJson = Schema.fromJsonString(StoredLink);
const decodeStoredLink = Schema.decodeUnknownEffect(StoredLinkJson);
const encodeStoredLink = Schema.encodeEffect(StoredLinkJson);

const fail = (reason: SelfHostedRelayAdminErrorReason) =>
  Effect.fail(new SelfHostedRelayAdminError({ reason }));

const reasonForStatus = (status: number, code: string): SelfHostedRelayAdminErrorReason => {
  if (status === 401) return "invalid_credential";
  if (status === 403) return "access_denied";
  if (status === 400 || status === 404) return "invalid_request";
  if (status === 409) return code === "relay_moving" ? "moving" : "conflict";
  return "unavailable";
};

/** Management requests leave the machine only over https; http is for this machine's relay. */
const allowedOrigin = (origin: string) => {
  const url = URL.parse(origin);
  return (
    url !== null &&
    url.origin === origin &&
    (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)))
  );
};

export interface EmbeddedRelay {
  readonly origin: string;
  readonly relayId: SelfHostedRelayId;
  readonly state: "uninitialized" | "ready";
}

export class SelfHostedRelayAdmin extends Context.Service<
  SelfHostedRelayAdmin,
  {
    /** Reads through the stored link; the overview also works with no link. */
    readonly read: (
      input: SelfHostedRelayAdminRead,
    ) => Effect.Effect<SelfHostedRelayAdminReadResult, SelfHostedRelayAdminError>;
    /** Links, unlinks, or forwards one write to the relay with the stored grant. */
    readonly write: (
      input: SelfHostedRelayAdminWrite,
    ) => Effect.Effect<SelfHostedRelayAdminWriteResult, SelfHostedRelayAdminError>;
    /**
     * Called each time the in-process relay listens. Remembers where it is, and bootstraps its
     * owner as this environment's link when the relay is new and no link exists yet.
     */
    readonly attachEmbedded: (
      relay: EmbeddedRelay,
      bootstrapOwner: Effect.Effect<SelfHostedRelaySessionCredential, Error>,
    ) => Effect.Effect<void, SelfHostedRelayAdminError>;
    /** Redeems a download token `write({ kind: "exportBackup" })` minted; null when unknown. */
    readonly openBackupDownload: (token: string) => Effect.Effect<
      {
        readonly stream: Stream.Stream<Uint8Array, SelfHostedRelayAdminError>;
        readonly digest: string;
      } | null,
      SelfHostedRelayAdminError
    >;
  }
>()("t3/relay/SelfHostedRelayAdmin") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const config = yield* ServerConfig;
  const client = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const embeddedRelay = config.selfHostedRelay !== undefined;
  // Where the in-process relay listens this run; its port can change between runs.
  let liveEmbedded: EmbeddedRelay | null = null;
  // Link changes read, then write, the one stored link.
  const linkLock = yield* Semaphore.make(1);
  const downloads = new Map<string, { readonly passphrase: string; readonly expiresAt: number }>();

  const readLink = secrets.get(LINK_SECRET).pipe(
    Effect.mapError(() => new SelfHostedRelayAdminError({ reason: "storage" })),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(null),
        onSome: (bytes) =>
          decodeStoredLink(new TextDecoder().decode(bytes)).pipe(
            Effect.mapError(() => new SelfHostedRelayAdminError({ reason: "storage" })),
          ),
      }),
    ),
  );
  const requireLink = readLink.pipe(
    Effect.filterOrFail(
      (link): link is StoredLink => link !== null,
      () => new SelfHostedRelayAdminError({ reason: "not_linked" }),
    ),
  );
  const writeLink = (link: StoredLink) =>
    encodeStoredLink(link).pipe(
      Effect.flatMap((json) => secrets.set(LINK_SECRET, new TextEncoder().encode(json))),
      Effect.mapError(() => new SelfHostedRelayAdminError({ reason: "storage" })),
    );

  const send = (
    origin: string,
    credential: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: {
      readonly body?: unknown;
      readonly timeout?: typeof REQUEST_TIMEOUT | typeof EXPORT_TIMEOUT;
    } = {},
  ): Effect.Effect<HttpClientResponse.HttpClientResponse, SelfHostedRelayAdminError> => {
    let request = HttpClientRequest.make(method)(`${origin}${PREFIX}${path}`).pipe(
      HttpClientRequest.bearerToken(credential),
      HttpClientRequest.acceptJson,
    );
    if (options.body !== undefined)
      request = HttpClientRequest.bodyJsonUnsafe(request, options.body);
    return client.execute(request).pipe(
      // Credentials ride in headers and bodies; no span records these requests.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(options.timeout ?? REQUEST_TIMEOUT),
      Effect.mapError(() => new SelfHostedRelayAdminError({ reason: "unreachable" })),
      Effect.filterOrElse(
        (response) => response.status >= 200 && response.status < 300,
        (response) =>
          response.json.pipe(
            Effect.map((body) =>
              typeof body === "object" && body !== null && "error" in body
                ? String(body.error)
                : "",
            ),
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((code) => fail(reasonForStatus(response.status, code))),
          ),
      ),
    );
  };

  const decode =
    <A, I>(schema: Schema.Codec<A, I>) =>
    (response: HttpClientResponse.HttpClientResponse) =>
      response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(() => new SelfHostedRelayAdminError({ reason: "unavailable" })),
      );

  /**
   * Where the stored grant may be sent. An embedded link follows the live relay and is used only
   * while that relay has the same identity, so the bearer never reaches whatever took its port.
   */
  const target = (link: StoredLink) => {
    if (!link.embedded) return Effect.succeed(link.managementOrigin);
    return liveEmbedded !== null && liveEmbedded.relayId === link.relayId
      ? Effect.succeed(liveEmbedded.origin)
      : fail("unavailable");
  };
  const sendLinked = (
    link: StoredLink,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: Parameters<typeof send>[4] = {},
  ) =>
    Effect.flatMap(target(link), (origin) => send(origin, link.credential, method, path, options));

  const call = <A, I>(
    schema: Schema.Codec<A, I>,
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
  ) =>
    Effect.flatMap(requireLink, (link) =>
      sendLinked(link, method, path, { body }).pipe(Effect.flatMap(decode(schema))),
    );
  const callVoid = (method: "POST" | "PUT" | "DELETE", path: string, body?: unknown) =>
    Effect.flatMap(requireLink, (link) =>
      sendLinked(link, method, path, { body }).pipe(Effect.asVoid),
    );

  const overview = Effect.fn("SelfHostedRelayAdmin.overview")(function* () {
    const stored = yield* readLink;
    if (stored === null) return { embeddedRelay, link: null };
    const get = <A, I>(schema: Schema.Codec<A, I>, path: string) =>
      sendLinked(stored, "GET", path).pipe(Effect.flatMap(decode(schema)));
    const [grant, status, push] = yield* Effect.all(
      [
        Effect.result(get(SelfHostedRelayGrant, "/session")),
        Effect.option(get(SelfHostedRelayRuntimeStatus, "/status")),
        Effect.option(get(SelfHostedRelayPushStatus, "/push/status")),
      ],
      { concurrency: "unbounded" },
    );
    const health =
      grant._tag === "Success"
        ? "ok"
        : grant.failure.reason === "unreachable" || grant.failure.reason === "invalid_credential"
          ? grant.failure.reason
          : "unavailable";
    return {
      embeddedRelay,
      link: {
        managementOrigin:
          stored.embedded && liveEmbedded !== null ? liveEmbedded.origin : stored.managementOrigin,
        relayId: stored.relayId,
        embedded: stored.embedded,
        grant:
          grant._tag === "Success"
            ? {
                grantId: grant.success.grantId,
                subject: grant.success.subject,
                scope: grant.success.scope,
              }
            : null,
        health,
        status: Option.getOrNull(status),
        push: Option.getOrNull(push),
        bootstrappedOwner: stored.bootstrapped === true,
      } satisfies SelfHostedRelayAdminLink,
    };
  });

  const link = Effect.fn("SelfHostedRelayAdmin.link")(function* (pairingLink: string) {
    const parsed = parseSelfHostedRelayAdminLink(pairingLink);
    if (parsed === null || !allowedOrigin(parsed.managementOrigin))
      return yield* fail("invalid_link");
    if ((yield* readLink) !== null) return yield* fail("conflict");
    const session = yield* send(
      parsed.managementOrigin,
      parsed.credential,
      "POST",
      "/pairings/redeem",
    ).pipe(Effect.flatMap(decode(SelfHostedRelaySessionCredential)));
    if (session.relayId !== parsed.relayId) {
      // Not the relay the link named: give back the session rather than keep or leak it.
      yield* send(
        parsed.managementOrigin,
        session.credential,
        "DELETE",
        `/sessions/${encodeURIComponent(session.sessionId)}`,
      ).pipe(Effect.ignore);
      return yield* fail("invalid_link");
    }
    const url = new URL(parsed.managementOrigin);
    yield* writeLink({
      version: 1,
      managementOrigin: parsed.managementOrigin,
      relayId: session.relayId,
      sessionId: session.sessionId,
      credential: session.credential,
      embedded:
        isLoopbackHost(url.hostname) &&
        liveEmbedded !== null &&
        liveEmbedded.relayId === session.relayId,
    });
  }, linkLock.withPermits(1));

  const unlink = Effect.fn("SelfHostedRelayAdmin.unlink")(function* () {
    const stored = yield* requireLink;
    // Only an offline `xcode-cli relay recover-owner` could replace this owner, so keep it while its
    // relay runs here; an owner of a relay that is gone may be forgotten.
    if (stored.bootstrapped && liveEmbedded?.relayId === stored.relayId) {
      return yield* fail("conflict");
    }
    // An unreachable relay must not block forgetting it.
    yield* sendLinked(stored, "DELETE", `/sessions/${encodeURIComponent(stored.sessionId)}`).pipe(
      Effect.ignore,
    );
    yield* secrets
      .remove(LINK_SECRET)
      .pipe(Effect.mapError(() => new SelfHostedRelayAdminError({ reason: "storage" })));
  }, linkLock.withPermits(1));

  const attachEmbedded = Effect.fn("SelfHostedRelayAdmin.attachEmbedded")(function* (
    relay: EmbeddedRelay,
    bootstrapOwner: Effect.Effect<SelfHostedRelaySessionCredential, Error>,
  ) {
    if (!allowedOrigin(relay.origin) || !isLoopbackHost(new URL(relay.origin).hostname)) {
      return yield* fail("invalid_link");
    }
    liveEmbedded = { origin: relay.origin, relayId: relay.relayId, state: relay.state };
    // A link already here keeps the relay uninitialized for the CLI or a pasted link to decide.
    if (relay.state !== "uninitialized" || (yield* readLink) !== null) return;
    const session = yield* bootstrapOwner.pipe(
      Effect.mapError(() => new SelfHostedRelayAdminError({ reason: "unavailable" })),
    );
    yield* writeLink({
      version: 1,
      managementOrigin: relay.origin,
      relayId: session.relayId,
      sessionId: session.sessionId,
      credential: session.credential,
      embedded: true,
      bootstrapped: true,
    });
  }, linkLock.withPermits(1));

  const issuePairing = Effect.fn("SelfHostedRelayAdmin.issuePairing")(function* (
    input: SelfHostedRelayAdminIssuePairingInput,
  ) {
    const stored = yield* requireLink;
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(now + input.expiresInMinutes * 60_000),
    );
    const origin = yield* target(stored);
    const pairing = yield* send(origin, stored.credential, "POST", "/pairings", {
      body: {
        version: 1,
        subject: input.subject,
        scope: { permissions: input.permissions, environments: input.environments },
        expiresAt,
        ...(input.label === undefined ? {} : { label: input.label }),
      },
    }).pipe(Effect.flatMap(decode(SelfHostedRelayPairingCredential)));
    // A loopback link only links another environment on this machine; devices need https.
    const link =
      pairing.link ??
      (new URL(origin).protocol === "http:" && input.subject.kind === "operator"
        ? formatSelfHostedRelayPairingLink({
            managementOrigin: origin,
            relayId: pairing.relayId,
            credential: pairing.credential,
          })
        : undefined);
    return {
      pairingId: pairing.pairingId,
      credential: pairing.credential,
      expiresAt: pairing.expiresAt,
      ...(link === undefined ? {} : { link }),
    };
  });

  const saveDestinations = Effect.fn("SelfHostedRelayAdmin.saveDestinations")(function* (
    input: Extract<SelfHostedRelayAdminUpdate, { kind: "saveDestinations" }>,
  ) {
    const path = (id: string) => `/notifications/destinations/${encodeURIComponent(id)}`;
    const steps = [
      ...input.destinations.map((destination) =>
        callVoid("PUT", path(destination.id), { version: 1, destination }),
      ),
      ...input.deleted.map((id) => callVoid("DELETE", path(id))),
    ];
    let applied = 0;
    for (const step of steps) {
      yield* step.pipe(
        Effect.mapError((error) =>
          applied === 0 ? error : new SelfHostedRelayAdminError({ reason: "partial" }),
        ),
      );
      applied += 1;
    }
  });

  const update = Effect.fn("SelfHostedRelayAdmin.update")(function* (
    input: SelfHostedRelayAdminUpdate,
  ) {
    switch (input.kind) {
      case "revokeGrant":
        return yield* callVoid(
          "DELETE",
          `/${input.grant === "pairing" ? "pairings" : "sessions"}/${encodeURIComponent(input.grantId)}`,
        );
      case "setForwarding":
        return yield* callVoid(
          "PUT",
          `/environments/${encodeURIComponent(input.environmentId)}/forwarding`,
          { version: 1, environmentId: input.environmentId, enabled: input.enabled },
        );
      case "setGuestAccess":
        return yield* callVoid(
          "PUT",
          `/environments/${encodeURIComponent(input.environmentId)}/guest-access`,
          { version: 1, environmentId: input.environmentId, enabled: input.enabled },
        );
      case "revokeEnvironment":
        return yield* callVoid(
          "DELETE",
          `/environments/${encodeURIComponent(input.environmentId)}`,
        );
      case "setDeviceEntitlement":
        return yield* callVoid("POST", "/devices/entitlements", {
          version: 1,
          deviceId: input.deviceId,
          environments: input.environments,
        });
      case "revokeDevice":
        return yield* callVoid("DELETE", `/devices/${encodeURIComponent(input.deviceId)}`);
      case "setHookPolicy":
        return yield* callVoid(
          "PUT",
          `/hooks/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.hookId)}`,
          {
            version: 1,
            environmentId: input.environmentId,
            hookId: input.hookId,
            enabled: input.enabled,
            holdEnabled: input.holdEnabled,
          },
        );
      case "saveDestinations":
        return yield* saveDestinations(input);
    }
  });

  // The archive streams over HTTP: one WebSocket message would stall other requests and can
  // exceed relayed transports' frame limits.
  const exportBackup = Effect.fn("SelfHostedRelayAdmin.exportBackup")(function* (input: {
    readonly passphrase: string;
  }) {
    yield* requireLink;
    const now = yield* Clock.currentTimeMillis;
    for (const [token, entry] of downloads) if (entry.expiresAt <= now) downloads.delete(token);
    const token = Base64Url.encode(yield* random.randomBytes(32).pipe(Effect.orDie));
    const expiresAt = now + DOWNLOAD_TOKEN_TTL_MS;
    downloads.set(token, { passphrase: input.passphrase, expiresAt });
    return { relativeUrl: `${SELF_HOSTED_RELAY_ADMIN_BACKUP_ROUTE_PREFIX}/${token}`, expiresAt };
  });

  const openBackupDownload = Effect.fn("SelfHostedRelayAdmin.openBackupDownload")(function* (
    token: string,
  ) {
    const entry = downloads.get(token);
    downloads.delete(token);
    if (entry === undefined || entry.expiresAt <= (yield* Clock.currentTimeMillis)) return null;
    const stored = yield* requireLink;
    const response = yield* sendLinked(stored, "POST", "/backup/export", {
      body: { version: 1, passphrase: entry.passphrase },
      timeout: EXPORT_TIMEOUT,
    });
    return {
      digest: response.headers[SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER] ?? "",
      stream: response.stream.pipe(
        Stream.mapError(() => new SelfHostedRelayAdminError({ reason: "unreachable" })),
      ),
    };
  });

  const diagnosticsPath = (input: { readonly before?: number; readonly limit?: number }) => {
    const query = new URLSearchParams();
    if (input.before !== undefined) query.set("before", String(input.before));
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    return query.size === 0 ? "/diagnostics" : `/diagnostics?${query}`;
  };

  const read = Effect.fn("SelfHostedRelayAdmin.read")(function* (
    input: SelfHostedRelayAdminRead,
  ): Effect.fn.Return<SelfHostedRelayAdminReadResult, SelfHostedRelayAdminError> {
    yield* Effect.annotateCurrentSpan({ "relay_admin.read": input.kind });
    switch (input.kind) {
      case "overview":
        return { kind: "overview", overview: yield* overview() };
      case "grants": {
        const { grants } = yield* call(SelfHostedRelayGrantList, "GET", "/grants");
        return { kind: "grants", grants };
      }
      case "devices": {
        const { devices } = yield* call(SelfHostedRelayDeviceList, "GET", "/devices");
        return { kind: "devices", devices };
      }
      case "hookPolicies": {
        const path = `/hooks/${encodeURIComponent(input.environmentId)}`;
        const { policies } = yield* call(SelfHostedRelayHookPolicyList, "GET", path);
        return { kind: "hookPolicies", policies };
      }
      case "destinations": {
        const { destinations } = yield* call(
          SelfHostedRelayExternalDestinationList,
          "GET",
          "/notifications/destinations",
        );
        return { kind: "destinations", destinations };
      }
      case "diagnostics": {
        const { entries } = yield* call(SelfHostedRelayDiagnostics, "GET", diagnosticsPath(input));
        return { kind: "diagnostics", entries };
      }
    }
  });

  const done = { kind: "done" } as const;
  const write = Effect.fn("SelfHostedRelayAdmin.write")(function* (
    input: SelfHostedRelayAdminWrite,
  ): Effect.fn.Return<SelfHostedRelayAdminWriteResult, SelfHostedRelayAdminError> {
    yield* Effect.annotateCurrentSpan({ "relay_admin.write": input.kind });
    switch (input.kind) {
      case "link":
        return yield* Effect.as(link(input.pairingLink), done);
      case "unlink":
        return yield* Effect.as(unlink(), done);
      case "issuePairing":
        return { kind: "pairing", pairing: yield* issuePairing(input) };
      case "testDestination": {
        const path = `/notifications/destinations/${encodeURIComponent(input.destinationId)}/test`;
        const result = yield* call(ExternalNotificationTestResult, "POST", path, {
          version: 1,
          environmentId: input.environmentId,
        });
        return { kind: "test", result };
      }
      case "exportBackup":
        return { kind: "export", ...(yield* exportBackup(input)) };
      default:
        return yield* Effect.as(update(input), done);
    }
  });

  return SelfHostedRelayAdmin.of({ read, write, attachEmbedded, openBackupDownload });
});

export const layer = Layer.effect(SelfHostedRelayAdmin, make);
