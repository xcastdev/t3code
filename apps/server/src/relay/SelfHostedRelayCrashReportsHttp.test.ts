// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import { SelfHostedRelayDeviceId } from "@t3tools/contracts/selfHostedRelay";
import * as RelayDiagnostics from "@t3tools/relay-core/RelayDiagnostics";
import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import { RelayStore } from "@t3tools/relay-core/RelayStore";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";

import * as SelfHostedRelayCrashReportsHttp from "./SelfHostedRelayCrashReportsHttp.ts";

const deviceA = SelfHostedRelayDeviceId.make("device-a");
const deviceB = SelfHostedRelayDeviceId.make("device-b");

let sequence = 0;
const report = (overrides: object = {}) => {
  sequence += 1;
  return {
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    occurredAt: 1_700_000_000_000,
    kind: "error",
    name: "Error",
    message: "boom",
    stack: "Error: boom\n    at render (index.bundle:1:2)",
    app: { platform: "android", osVersion: "35", appVersion: "1.2.3", buildNumber: "45" },
    ...overrides,
  };
};

it.effect("accepts crash reports only from the device they name, within the size cap", () =>
  Effect.gen(function* () {
    const homeDirectory = yield* Effect.acquireRelease(
      Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-crash-reports-http-")),
      ),
      (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
    );
    const context = yield* Layer.build(
      HttpRouter.serve(SelfHostedRelayCrashReportsHttp.layer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(RelayDiagnostics.layer),
        Layer.provideMerge(relayRuntimeLayer({ homeDirectory })),
      ),
    );
    const relay = Context.get(context, RelayRuntime);
    const { sql } = Context.get(context, RelayStore);
    const owner = yield* relay.bootstrapOwner();
    const pair = Effect.fn("SelfHostedRelayCrashReportsHttpTest.pair")(function* (
      deviceId: SelfHostedRelayDeviceId,
    ) {
      const pairing = yield* relay.issuePairing(owner.credential, {
        version: 1,
        subject: { kind: "device", deviceId },
        scope: { permissions: ["device.manageSelf"], environments: { kind: "all" } },
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      return (yield* relay.redeemPairing(pairing.credential)).credential;
    });
    const phoneA = yield* pair(deviceA);
    const phoneB = yield* pair(deviceB);
    const client = Context.get(context, HttpClient.HttpClient);
    const post = Effect.fn("SelfHostedRelayCrashReportsHttpTest.post")(function* (input: {
      readonly credential?: string;
      readonly path?: string;
      readonly deviceId?: string;
      readonly reports?: ReadonlyArray<object>;
    }) {
      const request = HttpClientRequest.post(
        `/api/self-hosted-relay/v1/devices/${input.path ?? deviceA}/crash-reports`,
      ).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          version: 1,
          deviceId: input.deviceId ?? deviceA,
          reports: input.reports ?? [report()],
        }),
      );
      const response = yield* client.execute(
        input.credential === undefined
          ? request
          : HttpClientRequest.bearerToken(request, input.credential),
      );
      const text = yield* response.text;
      return {
        status: response.status,
        retryAfter: response.headers["retry-after"],
        body: text ? (JSON.parse(text) as unknown) : undefined,
      };
    });
    const storedCount = sql<{ total: number }>`
      SELECT count(*) AS total FROM relay_crash_reports`.pipe(Effect.map(([row]) => row?.total));

    assert.equal((yield* post({})).status, 401);
    assert.equal((yield* post({ credential: "not-a-credential" })).status, 401);
    // The credential is checked before the body is read or decoded.
    const oversized = [report({ stack: "y".repeat(256 * 1024) })];
    assert.equal(
      (yield* post({ credential: "not-a-credential", reports: [report({ extra: 1 })] })).status,
      401,
    );
    assert.equal((yield* post({ credential: "not-a-credential", reports: oversized })).status, 401);
    assert.equal((yield* post({ credential: phoneB, reports: oversized })).status, 403);
    // Another device's credential, and the owner's, cannot write for this device.
    assert.equal((yield* post({ credential: phoneB })).status, 403);
    assert.equal((yield* post({ credential: owner.credential })).status, 403);
    assert.equal(
      (yield* post({ credential: phoneB, path: deviceA, deviceId: deviceB })).status,
      403,
    );
    assert.equal(
      (yield* post({ credential: phoneA, path: deviceA, deviceId: deviceB })).status,
      400,
    );
    assert.equal(
      (yield* post({ credential: phoneA, reports: [report({ extra: 1 })] })).status,
      400,
    );
    assert.equal((yield* post({ credential: phoneA, reports: oversized })).status, 413);
    assert.equal(yield* storedCount, 0);

    const accepted = report();
    assert.deepEqual(yield* post({ credential: phoneA, reports: [accepted] }), {
      status: 200,
      retryAfter: undefined,
      body: { version: 1, accepted: 1 },
    });
    const [row] = yield* sql<{ device_id: string; report_json: string }>`
      SELECT device_id, report_json FROM relay_crash_reports`;
    assert.equal(row?.device_id, deviceA);
    assert.deepEqual(JSON.parse(row?.report_json ?? "null"), accepted);

    for (let batch = 0; batch < 2; batch += 1) {
      const reports = Array.from({ length: 10 }, () => report());
      assert.equal((yield* post({ credential: phoneA, reports })).status, 200);
    }
    const limited = yield* post({
      credential: phoneA,
      reports: Array.from({ length: 10 }, () => report()),
    });
    assert.deepEqual(limited, {
      status: 429,
      retryAfter: "3600",
      body: { version: 1, error: "rate_limited" },
    });
    assert.equal(yield* storedCount, 21);
  }),
);
