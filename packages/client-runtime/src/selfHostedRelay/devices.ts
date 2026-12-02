import {
  SelfHostedRelayDeviceRegistration,
  SelfHostedRelayRegisterDeviceInput,
  type SelfHostedRelayDevicePush,
  type SelfHostedRelayDeviceId,
  type SelfHostedRelayId,
} from "@t3tools/contracts/selfHostedRelay";
import { SelfHostedRelayActivityView } from "@t3tools/contracts/selfHostedRelayActivity";
import {
  SelfHostedRelayCrashReportBatch,
  SelfHostedRelayCrashReportResult,
  type SelfHostedRelayCrashReport,
} from "@t3tools/contracts/selfHostedRelayCrashReports";
import {
  SelfHostedRelayRegisterLiveActivityInput,
  SelfHostedRelayRegisterLiveActivityResult,
} from "@t3tools/contracts/selfHostedRelayPush";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  SelfHostedRelayAccountStore,
  SelfHostedRelayManagementFetch,
  type StoredSelfHostedRelayAccount,
} from "./account.ts";

const API_PATH = "/api/self-hosted-relay/v1";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT = "10 seconds";
// Withdrawal holds the account fence, so it gives up quickly.
const WITHDRAW_TIMEOUT = "3 seconds";

export class SelfHostedRelayDeviceError extends Schema.TaggedError<SelfHostedRelayDeviceError>()(
  "SelfHostedRelayDeviceError",
  {
    reason: Schema.Literals([
      "storage-unavailable",
      "unavailable",
      "unauthorized",
      "forbidden",
      "not-found",
      "invalid-request",
      "invalid-response",
    ]),
  },
) {
  override get message(): string {
    return `Self-hosted relay device: ${this.reason}.`;
  }
}

const deviceError = (reason: SelfHostedRelayDeviceError["reason"]) =>
  new SelfHostedRelayDeviceError({ reason });

/** The paired device this app registers as; null until an account names its device subject. */
export interface SelfHostedRelayDeviceAccount {
  readonly relayId: SelfHostedRelayId;
  readonly deviceId: SelfHostedRelayDeviceId;
  readonly label: string;
}

interface PreparedRequest {
  readonly account: SelfHostedRelayDeviceAccount;
  readonly response: Promise<Response | null>;
}

const readAccount = Effect.fn("SelfHostedRelayDevices.readAccount")(function* () {
  const store = yield* SelfHostedRelayAccountStore;
  const record = yield* store.read.pipe(Effect.mapError(() => deviceError("storage-unavailable")));
  const account = record?.withdrawal === null ? record.account : null;
  if (!account?.metadata.deviceId) return null;
  return { account, deviceId: account.metadata.deviceId };
});

export const deviceAccount: Effect.Effect<
  SelfHostedRelayDeviceAccount | null,
  SelfHostedRelayDeviceError,
  SelfHostedRelayAccountStore
> = readAccount().pipe(
  Effect.map((current) =>
    current === null
      ? null
      : {
          relayId: current.account.metadata.relayId,
          deviceId: current.deviceId,
          label: current.account.metadata.label,
        },
  ),
);

const decodeRegistration = Schema.decodeEffect(
  Schema.fromJsonString(SelfHostedRelayDeviceRegistration),
);
const decodeLiveActivityResult = Schema.decodeEffect(
  Schema.fromJsonString(SelfHostedRelayRegisterLiveActivityResult),
);
const decodeActivityView = Schema.decodeEffect(Schema.fromJsonString(SelfHostedRelayActivityView));
const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(SelfHostedRelayRegisterDeviceInput),
);
const encodeLiveActivity = Schema.encodeEffect(
  Schema.fromJsonString(SelfHostedRelayRegisterLiveActivityInput),
);
const decodeCrashReportResult = Schema.decodeEffect(
  Schema.fromJsonString(SelfHostedRelayCrashReportResult),
);
const encodeCrashReports = Schema.encodeEffect(
  Schema.fromJsonString(SelfHostedRelayCrashReportBatch),
);

const requestInit = (
  account: StoredSelfHostedRelayAccount,
  method: "GET" | "POST",
  body: string | undefined,
  signal: AbortSignal,
): RequestInit => ({
  method,
  headers: {
    accept: "application/json",
    authorization: `Bearer ${Redacted.value(account.session).credential}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  },
  ...(body === undefined ? {} : { body }),
  redirect: "error",
  credentials: "omit",
  cache: "no-store",
  referrerPolicy: "no-referrer",
  signal,
});

// What this process last registered per device, without tokens, so a withdrawal can clear them.
const registeredIdentities = new Map<string, SelfHostedRelayDevicePush>();

const withoutTokens = (push: SelfHostedRelayDevicePush): SelfHostedRelayDevicePush => {
  if (push.platform === "android") {
    const { fcmToken: _fcmToken, ...identity } = push;
    return identity;
  }
  const { alertToken: _alertToken, pushToStartToken: _pushToStartToken, ...identity } = push;
  return identity;
};

const send = Effect.fn("SelfHostedRelayDevices.send")(
  function* <A>(input: {
    readonly method: "GET" | "POST";
    readonly path: (deviceId: SelfHostedRelayDeviceId) => string;
    readonly body?: (
      account: SelfHostedRelayDeviceAccount,
    ) => Effect.Effect<string, Schema.SchemaError>;
    readonly decode: (text: string) => Effect.Effect<A, Schema.SchemaError>;
    /** A 404 means the relay predates the route rather than an error. */
    readonly optional?: boolean;
  }) {
    const store = yield* SelfHostedRelayAccountStore;
    const managementFetch = yield* SelfHostedRelayManagementFetch;
    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    );
    // Start the request under the account fence so the credential never outlives its account.
    const prepared: PreparedRequest | null = yield* store
      .exclusive(
        Effect.gen(function* () {
          const current = yield* readAccount();
          if (current === null) return null;
          const account = {
            relayId: current.account.metadata.relayId,
            deviceId: current.deviceId,
            label: current.account.metadata.label,
          };
          const body =
            input.body === undefined
              ? undefined
              : yield* input
                  .body(account)
                  .pipe(Effect.mapError(() => deviceError("invalid-request")));
          const url =
            current.account.metadata.managementOrigin + API_PATH + input.path(account.deviceId);
          const sent = yield* Effect.try({
            try: () => ({
              response: (managementFetch ?? globalThis.fetch)(
                url,
                requestInit(current.account, input.method, body, controller.signal),
              ).catch(() => null),
            }),
            catch: () => deviceError("unavailable"),
          });
          return { account, response: sent.response };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SelfHostedRelayDeviceError" ? error : deviceError("storage-unavailable"),
        ),
      );
    if (prepared === null) return null;
    const web = yield* Effect.promise(() => prepared.response);
    if (!web || web.redirected) return yield* deviceError("unavailable");
    if (web.status === 401) return yield* deviceError("unauthorized");
    if (web.status === 403) return yield* deviceError("forbidden");
    if (web.status === 400 || web.status === 413) return yield* deviceError("invalid-request");
    if (web.status === 404) {
      if (input.optional) return { account: prepared.account, value: null };
      return yield* deviceError("not-found");
    }
    if (web.status !== 200) return yield* deviceError("unavailable");
    const mediaType = web.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (
      mediaType !== "application/json" ||
      Number(web.headers.get("content-length")) > MAX_RESPONSE_BYTES
    ) {
      return yield* deviceError("invalid-response");
    }
    const text = yield* Effect.tryPromise({
      try: () => web.text(),
      catch: () => deviceError("unavailable"),
    });
    if (text.length > MAX_RESPONSE_BYTES) return yield* deviceError("invalid-response");
    const value = yield* input
      .decode(text)
      .pipe(Effect.mapError(() => deviceError("invalid-response")));
    return { account: prepared.account, value };
  },
  (effect) =>
    Effect.scoped(effect).pipe(
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => Effect.fail(deviceError("unavailable")),
      }),
      Effect.catchDefect(() => Effect.fail(deviceError("unavailable"))),
      Effect.withTracerEnabled(false),
    ),
);

export type SelfHostedRelayDeviceRegistrationInput = Omit<
  SelfHostedRelayRegisterDeviceInput,
  "version" | "deviceId" | "label"
> & { readonly label?: string };

/**
 * `POST /devices`: registers or refreshes this device, its preferences and push identity.
 * Null when no self-hosted account with a device subject is configured.
 */
export const registerDevice = (input: SelfHostedRelayDeviceRegistrationInput) =>
  send({
    method: "POST",
    path: () => "/devices",
    body: (account) =>
      encodeRegistration({
        version: 1,
        deviceId: account.deviceId,
        label: input.label ?? account.label,
        preferences: input.preferences,
        ...(input.push === undefined ? {} : { push: input.push }),
      }),
    decode: decodeRegistration,
  }).pipe(
    Effect.flatMap((result) => {
      if (result === null || result.value === null) return Effect.succeed(null);
      const registration = result.value;
      if (
        registration.relayId !== result.account.relayId ||
        registration.deviceId !== result.account.deviceId
      ) {
        return Effect.fail(deviceError("invalid-response"));
      }
      if (input.push) registeredIdentities.set(registration.deviceId, withoutTokens(input.push));
      return Effect.succeed(registration);
    }),
  );

/** `POST /devices/:deviceId/live-activities`: hands a push-started activity's update token over. */
export const registerLiveActivity = (
  input: Omit<SelfHostedRelayRegisterLiveActivityInput, "version" | "deviceId">,
) =>
  send({
    method: "POST",
    path: (deviceId) => `/devices/${encodeURIComponent(deviceId)}/live-activities`,
    body: (account) =>
      encodeLiveActivity({
        version: 1,
        deviceId: account.deviceId,
        activityId: input.activityId,
        generation: input.generation,
        updateToken: input.updateToken,
      }),
    decode: decodeLiveActivityResult,
  }).pipe(Effect.map((result) => result?.value ?? null));

/** `POST /devices/:deviceId/crash-reports`: null without a paired device account. */
export const sendCrashReports = (reports: ReadonlyArray<SelfHostedRelayCrashReport>) =>
  send({
    method: "POST",
    path: (deviceId) => `/devices/${encodeURIComponent(deviceId)}/crash-reports`,
    body: (account) => encodeCrashReports({ version: 1, deviceId: account.deviceId, reports }),
    decode: decodeCrashReportResult,
  }).pipe(Effect.map((result) => result?.value ?? null));

/** `GET /activity`: the redacted aggregate this device may see, and its environments. */
export const activityView = send({
  method: "GET",
  path: () => "/activity",
  decode: decodeActivityView,
}).pipe(Effect.map((result) => result?.value ?? null));

/**
 * Best effort, before an account is withdrawn locally: registers every push off and, when this
 * process registered one, the push identity without tokens, so the relay stops pushing. The caller
 * holds the account fence, so this sends directly with the outgoing account.
 */
export const withdrawDevice = (
  account: StoredSelfHostedRelayAccount,
  managementFetch: typeof fetch | undefined,
): Effect.Effect<void> => {
  const deviceId = account.metadata.deviceId;
  if (deviceId === undefined) return Effect.void;
  const push = registeredIdentities.get(deviceId);
  return encodeRegistration({
    version: 1,
    deviceId,
    label: account.metadata.label,
    preferences: {
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
      alerts: { approval: false, input: false, completion: false, failure: false },
      environments: { kind: "all" },
    },
    ...(push === undefined ? {} : { push }),
  }).pipe(
    Effect.flatMap((body) =>
      Effect.acquireUseRelease(
        Effect.sync(() => new AbortController()),
        (controller) =>
          Effect.promise(() =>
            (managementFetch ?? globalThis.fetch)(
              `${account.metadata.managementOrigin}${API_PATH}/devices`,
              requestInit(account, "POST", body, controller.signal),
            ).catch(() => null),
          ),
        (controller) => Effect.sync(() => controller.abort()),
      ),
    ),
    Effect.tap(() => Effect.sync(() => registeredIdentities.delete(deviceId))),
    Effect.timeoutOrElse({ duration: WITHDRAW_TIMEOUT, orElse: () => Effect.void }),
    Effect.ignore,
    Effect.withTracerEnabled(false),
  );
};

/**
 * Best effort: revokes a session with its own credential, so a forgotten or abandoned session
 * stops working on the relay. Bounded like a withdrawal because callers may hold the fence.
 */
export const revokeSession = (
  managementOrigin: string,
  session: { readonly sessionId: string; readonly credential: string },
  managementFetch: typeof fetch | undefined,
): Effect.Effect<void> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    (controller) =>
      Effect.promise(() =>
        (managementFetch ?? globalThis.fetch)(
          `${managementOrigin}${API_PATH}/sessions/${encodeURIComponent(session.sessionId)}`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${session.credential}` },
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          },
        ).catch(() => null),
      ),
    (controller) => Effect.sync(() => controller.abort()),
  ).pipe(
    Effect.timeoutOrElse({ duration: WITHDRAW_TIMEOUT, orElse: () => Effect.void }),
    Effect.ignore,
    Effect.withTracerEnabled(false),
  );
