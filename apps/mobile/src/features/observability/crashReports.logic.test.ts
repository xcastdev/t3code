import { describe, expect, it } from "vite-plus/test";

import {
  CRASH_REPORT_QUEUE_LIMIT,
  type CrashReport,
  crashReportingActive,
  crashReportSendOutcome,
  enqueueCrashReport,
  makeCrashReport,
  nextCrashReportBatch,
  parseCrashReportQueue,
  settleCrashReports,
} from "./crashReports.logic";

const day = 24 * 60 * 60 * 1_000;
const app = { platform: "ios", osVersion: "18.2", appVersion: "1.2.3" } as const;
const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const report = (index: number, overrides: Partial<CrashReport> = {}): CrashReport => ({
  ...makeCrashReport({
    id: id(index),
    occurredAt: index,
    kind: "error",
    error: new Error("x"),
    app,
  }),
  ...overrides,
});

describe("crash report enablement", () => {
  it.each([
    [undefined, true, true],
    [true, true, true],
    [false, true, false],
    [undefined, false, false],
    [true, false, false],
  ])("enabled %s, paired %s: %s", (enabled, paired, active) => {
    expect(crashReportingActive({ enabled, paired })).toBe(active);
  });
});

describe("crash report queue", () => {
  it("normalizes thrown values without throwing and clips long fields", () => {
    // No prototype, so String() throws too.
    const hostile: unknown = Object.defineProperty(Object.create(null), "message", {
      get: () => {
        throw new Error("getter");
      },
    });
    expect(
      makeCrashReport({ id: id(1), occurredAt: 1, kind: "fatal", error: hostile, app }),
    ).toMatchObject({ name: "object", message: "Unknown error" });
    expect(
      makeCrashReport({
        id: id(2),
        occurredAt: 2,
        kind: "unhandled_rejection",
        error: "nope",
        app,
      }),
    ).toMatchObject({ name: "string", message: "nope" });
    const long = makeCrashReport({
      id: id(3),
      occurredAt: 3,
      kind: "render",
      error: Object.assign(new Error("m".repeat(10_000)), { stack: "s".repeat(50_000) }),
      componentStack: "c".repeat(50_000),
      app,
    });
    expect([long.message.length, long.stack?.length, long.componentStack?.length]).toEqual([
      4_096, 16_384, 8_192,
    ]);
  });

  it("keeps the newest reports and survives a damaged file", () => {
    let queue: ReadonlyArray<CrashReport> = [];
    for (let index = 1; index <= CRASH_REPORT_QUEUE_LIMIT + 5; index += 1) {
      queue = enqueueCrashReport(queue, report(index));
    }
    expect(queue.map((entry) => entry.occurredAt)).toEqual(
      Array.from({ length: CRASH_REPORT_QUEUE_LIMIT }, (_, index) => index + 6),
    );
    const stored = JSON.stringify([report(1), { id: "not-a-report" }, report(2)]);
    expect(parseCrashReportQueue(stored).map((entry) => entry.id)).toEqual([id(1), id(2)]);
    expect(parseCrashReportQueue("{truncated")).toEqual([]);
  });
});

describe("crash report sending", () => {
  it("batches oldest first within the request count and size budget, skipping expired reports", () => {
    const now = 40 * day;
    const queue = [
      report(1, { occurredAt: 0 }),
      ...Array.from({ length: 12 }, (_, index) => report(index + 2, { occurredAt: now })),
    ];
    expect(nextCrashReportBatch(queue, now).map((entry) => entry.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => id(index + 2)),
    );
    const large = Array.from({ length: 10 }, (_, index) =>
      report(index + 20, {
        occurredAt: now,
        stack: "s".repeat(16_384),
        message: "m".repeat(4_096),
      }),
    );
    expect(nextCrashReportBatch(large, now).length).toBe(6);
  });

  it("drops a sent or rejected batch, keeps it for a retry, and keeps reports recorded meanwhile", () => {
    const now = 1_000;
    const batch = [report(1), report(2)];
    const queue = [...batch, report(3)];
    expect(settleCrashReports(queue, batch, "sent", now).map((entry) => entry.id)).toEqual([id(3)]);
    expect(settleCrashReports(queue, batch, "rejected", now).map((entry) => entry.id)).toEqual([
      id(3),
    ]);
    expect(settleCrashReports(queue, batch, "retry", now)).toEqual(queue);
    expect(settleCrashReports(queue, batch, "retry", 31 * day)).toEqual([]);
  });

  it.each([
    ["invalid-request", "rejected"],
    ["unavailable", "retry"],
    ["unauthorized", "retry"],
    ["forbidden", "retry"],
    ["not-found", "retry"],
  ] as const)("treats a %s failure as %s", (reason, outcome) => {
    expect(crashReportSendOutcome(reason)).toBe(outcome);
  });
});
