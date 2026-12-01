import { SELF_HOSTED_RELAY_ADMIN_BACKUP_ROUTE_PREFIX } from "@t3tools/contracts/selfHostedRelayAdmin";
import { SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER } from "@t3tools/contracts/selfHostedRelayBackup";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import * as SelfHostedRelayAdmin from "./SelfHostedRelayAdmin.ts";

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

/** Streams a backup the `relayAdmin.write` export minted; the path's token is single-use. */
export const layer = HttpRouter.add(
  "GET",
  `${SELF_HOSTED_RELAY_ADMIN_BACKUP_ROUTE_PREFIX}/:token`,
  Effect.gen(function* () {
    const { token } = yield* HttpRouter.params;
    const admin = yield* SelfHostedRelayAdmin.SelfHostedRelayAdmin;
    const download = token === undefined ? null : yield* admin.openBackupDownload(token);
    if (download === null) return HttpServerResponse.text("Not Found", { status: 404, headers });
    return HttpServerResponse.stream(download.stream, {
      contentType: "application/octet-stream",
      headers: {
        ...headers,
        "content-disposition": 'attachment; filename="relay.t3relay"',
        [SELF_HOSTED_RELAY_ARCHIVE_DIGEST_HEADER]: download.digest,
      },
    });
  }).pipe(
    Effect.catchTags({
      SelfHostedRelayAdminError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(`Relay backup failed (${error.reason}).`, {
            status: 502,
            headers,
          }),
        ),
    }),
  ),
);
