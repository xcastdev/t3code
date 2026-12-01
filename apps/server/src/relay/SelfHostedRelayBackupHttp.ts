// @effect-diagnostics-next-line nodeBuiltinImport:off -- The archive file streams straight from disk to the response.
import * as NodeFS from "node:fs";

import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER,
  SELF_HOSTED_RELAY_MOVE_NONCE_HEADER,
  SelfHostedRelayArchiveRequest,
} from "@t3tools/contracts/selfHostedRelayBackup";
import * as RelayArchive from "@t3tools/relay-core/RelayArchive";
import * as RelayMove from "@t3tools/relay-core/RelayMove";
import { RelayRuntime } from "@t3tools/relay-core/RelayRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { authenticatedRoute, errorResponse, readJson } from "./SelfHostedRelayHttp.ts";

/** Operator manifests whose files travel with an online export or move. */
export class BackupConfig extends Context.Reference<{
  readonly forwardingConfigPath?: string;
  readonly pushConfigPath?: string;
}>("t3/relay/SelfHostedRelayBackupHttp/BackupConfig", { defaultValue: () => ({}) }) {}

const archiveHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-disposition": 'attachment; filename="relay.t3relay"',
};

const streamFile = (path: string) =>
  NodeStream.fromReadable<Uint8Array>({ evaluate: () => NodeFS.createReadStream(path) });

const archiveFailed = () => Effect.succeed(errorResponse(500, "archive_failed"));

export const layer = Layer.mergeAll(
  authenticatedRoute("POST", "/backup/export", (credential) =>
    Effect.gen(function* () {
      const relay = yield* RelayRuntime;
      yield* relay.authorize(credential, [{ kind: "backup.export" }]);
      const { passphrase } = yield* readJson(SelfHostedRelayArchiveRequest);
      const config = yield* BackupConfig;
      return yield* RelayArchive.exportArchive({ passphrase, kind: "backup", ...config }).pipe(
        Effect.map(({ digest, path }) =>
          HttpServerResponse.stream(
            streamFile(path).pipe(
              Stream.ensuring(Effect.promise(() => NodeFS.promises.rm(path, { force: true }))),
            ),
            {
              contentType: "application/octet-stream",
              headers: { ...archiveHeaders, [SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER]: digest },
            },
          ),
        ),
        Effect.catchTags({ RelayArchiveError: archiveFailed }),
      );
    }),
  ),
  authenticatedRoute("POST", "/move/begin", (credential) =>
    Effect.gen(function* () {
      const relay = yield* RelayRuntime;
      yield* relay.authorize(credential, [{ kind: "backup.export" }]);
      const { passphrase } = yield* readJson(SelfHostedRelayArchiveRequest);
      const config = yield* BackupConfig;
      return yield* RelayMove.beginMove({ passphrase, ...config }).pipe(
        Effect.map(({ archiveDigest, nonce, path }) =>
          // The archive stays in `<home>/move` so a dropped download can be copied from disk.
          HttpServerResponse.stream(streamFile(path), {
            contentType: "application/octet-stream",
            headers: {
              ...archiveHeaders,
              [SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER]: archiveDigest,
              [SELF_HOSTED_RELAY_MOVE_NONCE_HEADER]: nonce,
            },
          }),
        ),
        Effect.catchTags({
          RelayArchiveError: archiveFailed,
          RelayStorageError: (error) =>
            error.reason === "moving"
              ? Effect.succeed(errorResponse(409, "relay_moving"))
              : Effect.fail(error),
        }),
      );
    }),
  ),
  // The way out of an online move begin, before the source is stopped and finalized.
  authenticatedRoute("POST", "/move/abort", (credential) =>
    Effect.gen(function* () {
      const relay = yield* RelayRuntime;
      yield* relay.authorize(credential, [{ kind: "backup.export" }]);
      return yield* RelayMove.abortMove().pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ version: 1, state: "aborted" })),
        Effect.catchTags({
          RelayArchiveError: archiveFailed,
          RelayMoveError: (error) =>
            Effect.succeed(
              errorResponse(409, error.reason === "finalized" ? "move_finalized" : "not_moving"),
            ),
        }),
      );
    }),
  ),
);
