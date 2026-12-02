// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { SelfHostedRelayDeviceId } from "@t3tools/contracts/selfHostedRelay";
import type { SelfHostedRelayCrashReport } from "@t3tools/contracts/selfHostedRelayCrashReports";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as RelayCrashReports from "./RelayCrashReports.ts";
import * as RelayDiagnostics from "./RelayDiagnostics.ts";
import * as RelayRuntime from "./RelayRuntime.ts";
import { RelayStore } from "./RelayStore.ts";

const deviceA = SelfHostedRelayDeviceId.make("device-a");
const deviceB = SelfHostedRelayDeviceId.make("device-b");
const extraDevices = ["device-c", "device-d", "device-e"].map((id) =>
  SelfHostedRelayDeviceId.make(id),
);
const hour = 60 * 60 * 1_000;
const day = 24 * hour;

const layer = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-crash-reports-"))),
  (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
).pipe(
  Effect.map((homeDirectory) =>
    RelayCrashReports.layer.pipe(
      Layer.provideMerge(RelayDiagnostics.layer),
      Layer.provideMerge(RelayRuntime.relayRuntimeLayer({ homeDirectory })),
    ),
  ),
);

let sequence = 0;
const report = (): SelfHostedRelayCrashReport => {
  sequence += 1;
  return {
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    occurredAt: 0,
    kind: "fatal",
    name: "TypeError",
    message: "undefined is not a function",
    app: { platform: "ios", osVersion: "18.2", appVersion: "1.2.3" },
  };
};
const reports = (count: number) => Array.from({ length: count }, report);

const pairDevice = Effect.fn("RelayCrashReportsTest.pairDevice")(function* (
  ownerCredential: string,
  deviceId: SelfHostedRelayDeviceId,
) {
  const relay = yield* RelayRuntime.RelayRuntime;
  const pairing = yield* relay.issuePairing(ownerCredential, {
    version: 1,
    subject: { kind: "device", deviceId },
    scope: { permissions: ["device.manageSelf"], environments: { kind: "all" } },
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
  return (yield* relay.redeemPairing(pairing.credential)).credential;
});

it.effect("stores a device's reports once and limits new reports per device and hour", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const relay = yield* RelayRuntime.RelayRuntime;
      const crashReports = yield* RelayCrashReports.RelayCrashReports;
      const diagnostics = yield* RelayDiagnostics.RelayDiagnostics;
      const owner = yield* relay.bootstrapOwner();
      const phoneA = yield* pairDevice(owner.credential, deviceA);
      const phoneB = yield* pairDevice(owner.credential, deviceB);
      const ingest = (
        credential: string,
        deviceId: typeof deviceA,
        batch: SelfHostedRelayCrashReport[],
      ) =>
        crashReports.ingest(
          credential,
          deviceId,
          Effect.succeed({ version: 1 as const, deviceId, reports: batch }),
        );

      const first = reports(10);
      assert.deepEqual(yield* ingest(phoneA, deviceA, first), { version: 1, accepted: 10 });
      // A retried upload is already stored and costs nothing.
      assert.deepEqual(yield* ingest(phoneA, deviceA, first), { version: 1, accepted: 0 });
      yield* ingest(phoneA, deviceA, reports(10));
      yield* ingest(phoneA, deviceA, reports(10));
      assert.deepInclude(yield* Effect.flip(ingest(phoneA, deviceA, reports(1))), {
        _tag: "RelayCrashReportRateLimitedError",
      });
      // The allowance is per device.
      assert.equal((yield* ingest(phoneB, deviceB, reports(1))).accepted, 1);
      yield* TestClock.adjust(hour);
      assert.equal((yield* ingest(phoneA, deviceA, reports(1))).accepted, 1);

      assert.equal(
        (yield* Effect.flip(ingest(phoneB, deviceA, reports(1))))._tag,
        "RelayAccessDeniedError",
      );
      assert.equal(
        (yield* Effect.flip(ingest(owner.credential, deviceA, reports(1))))._tag,
        "RelayAccessDeniedError",
      );

      const history = yield* diagnostics.list(owner.credential);
      assert.deepEqual(
        history.entries.slice(0, 2).map(({ kind, deviceId }) => ({ kind, deviceId })),
        [
          { kind: "crash_report.received", deviceId: deviceA },
          { kind: "crash_report.received", deviceId: deviceB },
        ],
      );
      assert.equal(history.entries.length, 5);
    }).pipe(Effect.provide(yield* layer));
  }),
);

it.effect("prunes reports to thirty days, fifty per device and two hundred in all on write", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const relay = yield* RelayRuntime.RelayRuntime;
      const crashReports = yield* RelayCrashReports.RelayCrashReports;
      const { sql } = yield* RelayStore;
      const owner = yield* relay.bootstrapOwner();
      const phones = new Map<SelfHostedRelayDeviceId, string>();
      for (const deviceId of [deviceA, deviceB, ...extraDevices]) {
        phones.set(deviceId, yield* pairDevice(owner.credential, deviceId));
      }
      const ingest = (deviceId: SelfHostedRelayDeviceId, count: number) =>
        crashReports.ingest(
          phones.get(deviceId)!,
          deviceId,
          Effect.succeed({
            version: 1,
            deviceId,
            reports: reports(count),
          }),
        );
      const stored = (deviceId?: SelfHostedRelayDeviceId) =>
        sql<{ total: number; oldest: number }>`
          SELECT count(*) AS total, min(received_at) AS oldest FROM relay_crash_reports
          WHERE ${deviceId === undefined ? sql`1 = 1` : sql`device_id = ${deviceId}`}`.pipe(
          Effect.map(([row]) => row),
        );

      yield* ingest(deviceA, 5);
      yield* TestClock.adjust(31 * day);
      yield* ingest(deviceA, 1);
      assert.deepEqual(yield* stored(), { total: 1, oldest: 31 * day });

      yield* ingest(deviceB, 10);
      for (let batch = 0; batch < 21; batch += 1) {
        yield* TestClock.adjust(hour);
        yield* ingest(deviceA, 10);
      }
      // A busy device drops its own oldest reports, never another device's.
      assert.deepEqual(yield* stored(deviceA), { total: 50, oldest: 31 * day + 17 * hour });
      assert.deepEqual(yield* stored(deviceB), { total: 10, oldest: 31 * day });

      for (const deviceId of extraDevices) {
        for (let batch = 0; batch < 5; batch += 1) {
          yield* TestClock.adjust(hour);
          yield* ingest(deviceId, 10);
        }
      }
      // Past the overall cap the oldest reports go first, whichever device sent them.
      assert.equal((yield* stored())?.total, 200);
      assert.equal((yield* stored(deviceB))?.total, 0);
    }).pipe(Effect.provide(yield* layer));
  }),
);
