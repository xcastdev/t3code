// @effect-diagnostics-next-line nodeBuiltinImport:off -- Provider keys are validated with the parser that signs with them.
import * as NodeCrypto from "node:crypto";

import { RelayPushTransport, type RelayPushResult } from "@t3tools/relay-core/RelayPush";
import * as RelayPushApns from "@t3tools/relay-core/RelayPushApns";
import * as RelayPushFcm from "@t3tools/relay-core/RelayPushFcm";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  filePath,
  parseRelayJson,
  readBounded,
  SelfHostedRelayConfigError,
} from "./SelfHostedRelayForwardingConfig.ts";

const MANIFEST_BYTES = 64 * 1024;
const KEY_BYTES = 16 * 1024;
const MAX_APPS = 16;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const unique = (items: ReadonlyArray<string>) => new Set(items).size === items.length;
const appIds = (pattern: RegExp) =>
  Schema.Array(Schema.String.check(Schema.isMaxLength(155), Schema.isPattern(pattern))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_APPS),
    Schema.makeFilter(unique),
  );
const appleId = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{10}$/u));

const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.Literal(1),
    apns: Schema.optional(
      Schema.Struct({
        teamId: appleId,
        keyId: appleId,
        keyPath: filePath,
        bundleIds: appIds(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u),
      }),
    ),
    fcm: Schema.optional(
      Schema.Struct({
        serviceAccountPath: filePath,
        appIds: appIds(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u),
      }),
    ),
  }),
  { onExcessProperty: "error" },
);
// Google's downloaded key file carries more fields than the relay reads.
const decodeServiceAccount = Schema.decodeUnknownSync(
  Schema.Struct({
    type: Schema.Literal("service_account"),
    project_id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u)),
    client_email: Schema.String.check(
      Schema.isMaxLength(320),
      Schema.isPattern(/^[^\s@]+@[^\s@]+$/u),
    ),
    private_key: Schema.String.check(Schema.isMaxLength(KEY_BYTES)),
  }),
);

export interface SelfHostedRelayPushConfig {
  readonly apns?: RelayPushApns.RelayPushApnsCredentials & {
    readonly bundleIds: ReadonlyArray<string>;
  };
  readonly fcm?: RelayPushFcm.RelayPushFcmCredentials & {
    readonly appIds: ReadonlyArray<string>;
  };
}

const privateKey = (pem: string, type: "ec" | "rsa") => {
  const text = pem.trim();
  if (
    !/^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PRIVATE KEY-----$/u.test(text)
  ) {
    throw new SelfHostedRelayConfigError();
  }
  const key = NodeCrypto.createPrivateKey(text);
  if (
    key.asymmetricKeyType !== type ||
    (type === "ec" && key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
  ) {
    throw new SelfHostedRelayConfigError();
  }
  return key;
};

/** Reads the owner-only push manifest and the owner-only provider credentials it names. */
export const loadSelfHostedRelayPushConfig = Effect.fn("SelfHostedRelayPushConfig.load")(function* (
  manifestPath: string,
): Effect.fn.Return<
  SelfHostedRelayPushConfig,
  SelfHostedRelayConfigError,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const directory = path.dirname(path.resolve(manifestPath));
  const readKey = (value: string) =>
    readBounded(path.resolve(directory, value), KEY_BYTES, "owner");
  const bytes = yield* readBounded(manifestPath, MANIFEST_BYTES, "owner");
  const manifest = yield* Effect.try({
    try: () => {
      const document = decodeManifest(parseRelayJson(bytes));
      if (!document.apns && !document.fcm) throw new SelfHostedRelayConfigError();
      return document;
    },
    catch: () => new SelfHostedRelayConfigError(),
  });
  const parse = <A>(build: () => A) =>
    Effect.try({ try: build, catch: () => new SelfHostedRelayConfigError() });
  const apns =
    manifest.apns &&
    (yield* readKey(manifest.apns.keyPath).pipe(
      Effect.flatMap((pem) => parse(() => privateKey(utf8.decode(pem), "ec"))),
      Effect.map((key) => ({
        teamId: manifest.apns!.teamId,
        keyId: manifest.apns!.keyId,
        key,
        bundleIds: manifest.apns!.bundleIds,
      })),
    ));
  const fcm =
    manifest.fcm &&
    (yield* readKey(manifest.fcm.serviceAccountPath).pipe(
      Effect.flatMap((bytes) =>
        parse(() => {
          const account = decodeServiceAccount(parseRelayJson(bytes));
          return {
            projectId: account.project_id,
            clientEmail: account.client_email,
            key: privateKey(account.private_key, "rsa"),
            appIds: manifest.fcm!.appIds,
          };
        }),
      ),
    ));
  return { ...(apns ? { apns } : {}), ...(fcm ? { fcm } : {}) };
});

const refused: RelayPushResult = { status: "failed", reason: "auth" };

/**
 * Dispatches each request to its provider. A request for an app the manifest does not name is
 * refused before it leaves the relay.
 */
export const transportLayer = (config: SelfHostedRelayPushConfig) =>
  Layer.effect(
    RelayPushTransport,
    Effect.gen(function* () {
      const apns = config.apns && (yield* RelayPushApns.make(config.apns));
      const fcm = config.fcm && (yield* RelayPushFcm.make(config.fcm));
      const bundleIds = new Set(config.apns?.bundleIds);
      const androidAppIds = new Set(config.fcm?.appIds);
      return RelayPushTransport.of({
        providers: { apns: apns !== undefined, fcm: fcm !== undefined },
        supports: (app) =>
          app.provider === "apns"
            ? apns !== undefined && bundleIds.has(app.bundleId)
            : fcm !== undefined && androidAppIds.has(app.appId),
        send: Effect.fn("SelfHostedRelayPushConfig.send")(function* (request) {
          if (request.provider === "fcm") {
            return fcm && androidAppIds.has(request.appId) ? yield* fcm.send(request) : refused;
          }
          const bundleId =
            request.pushType === "liveactivity"
              ? request.topic.replace(/\.push-type\.liveactivity$/u, "")
              : request.topic;
          const topicMatches = request.pushType === "alert" || bundleId !== request.topic;
          return apns && topicMatches && bundleIds.has(bundleId)
            ? yield* apns.send(request)
            : refused;
        }),
      });
    }),
  );
