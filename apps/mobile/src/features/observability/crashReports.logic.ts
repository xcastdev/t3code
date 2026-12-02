import {
  SELF_HOSTED_RELAY_CRASH_REPORT_LIMITS,
  SELF_HOSTED_RELAY_CRASH_REPORT_MAX_BODY_BYTES,
  SELF_HOSTED_RELAY_CRASH_REPORTS_PER_REQUEST,
  SELF_HOSTED_RELAY_CRASH_REPORTS_RETENTION_MS,
  SelfHostedRelayCrashReport,
  type SelfHostedRelayCrashReportKind,
} from "@t3tools/contracts/selfHostedRelayCrashReports";
import * as Schema from "effect/Schema";

/** Reports kept on the device while it cannot send; the newest win. */
export const CRASH_REPORT_QUEUE_LIMIT = 20;
// Leaves room for the batch envelope and JSON escaping the length count does not see.
const BATCH_BUDGET = SELF_HOSTED_RELAY_CRASH_REPORT_MAX_BODY_BYTES / 2;

export type CrashReport = SelfHostedRelayCrashReport;
export type CrashReportApp = CrashReport["app"];

/** Unset means on, as before; reports have nowhere to go without a paired relay device. */
export const crashReportingActive = (input: {
  readonly enabled: boolean | undefined;
  readonly paired: boolean;
}): boolean => input.enabled !== false && input.paired;

const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

const readString = (value: unknown, key: string): string | undefined => {
  try {
    const field: unknown = Reflect.get(Object(value), key);
    return typeof field === "string" ? field : undefined;
  } catch {
    return undefined;
  }
};

/** Never throws: it runs inside the global error handler. */
export function makeCrashReport(input: {
  readonly id: string;
  readonly occurredAt: number;
  readonly kind: SelfHostedRelayCrashReportKind;
  readonly error: unknown;
  readonly componentStack?: string | undefined;
  readonly app: CrashReportApp;
}): CrashReport {
  const { error } = input;
  const isObject = typeof error === "object" && error !== null;
  let message: string;
  try {
    message = isObject ? (readString(error, "message") ?? String(error)) : String(error);
  } catch {
    message = "Unknown error";
  }
  const name = (isObject ? readString(error, "name") : undefined) || typeof error;
  const stack = isObject ? readString(error, "stack") : undefined;
  const limits = SELF_HOSTED_RELAY_CRASH_REPORT_LIMITS;
  return {
    id: input.id,
    occurredAt: Math.max(0, Math.trunc(input.occurredAt)),
    kind: input.kind,
    name: clip(name, limits.name),
    message: clip(message, limits.message),
    ...(stack ? { stack: clip(stack, limits.stack) } : {}),
    ...(input.componentStack
      ? { componentStack: clip(input.componentStack, limits.componentStack) }
      : {}),
    app: input.app,
  };
}

export const enqueueCrashReport = (
  queue: ReadonlyArray<CrashReport>,
  report: CrashReport,
): ReadonlyArray<CrashReport> => [...queue, report].slice(-CRASH_REPORT_QUEUE_LIMIT);

const isReport = Schema.is(SelfHostedRelayCrashReport);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A damaged queue file loses only the entries that no longer decode. */
export function parseCrashReportQueue(raw: string): ReadonlyArray<CrashReport> {
  const parsed = decodeJson(raw);
  if (parsed._tag === "None" || !Array.isArray(parsed.value)) return [];
  return parsed.value.filter(isReport).slice(-CRASH_REPORT_QUEUE_LIMIT);
}

const fresh = (report: CrashReport, now: number) =>
  now - report.occurredAt < SELF_HOSTED_RELAY_CRASH_REPORTS_RETENTION_MS;

/** Oldest first, within the relay's per-request count and well inside its body cap. */
export function nextCrashReportBatch(
  queue: ReadonlyArray<CrashReport>,
  now: number,
): ReadonlyArray<CrashReport> {
  const batch: CrashReport[] = [];
  let size = 0;
  for (const report of queue) {
    if (!fresh(report, now)) continue;
    const reportSize =
      report.message.length + (report.stack?.length ?? 0) + (report.componentStack?.length ?? 0);
    if (batch.length > 0 && size + reportSize > BATCH_BUDGET) break;
    batch.push(report);
    size += reportSize;
    if (batch.length === SELF_HOSTED_RELAY_CRASH_REPORTS_PER_REQUEST) break;
  }
  return batch;
}

/**
 * `sent` and `rejected` (the relay will never take it) drop the batch; `retry` keeps it for the
 * next launch or foreground. Reports older than the relay keeps them are dropped either way.
 */
export type CrashReportSendOutcome = "sent" | "rejected" | "retry";

export function settleCrashReports(
  queue: ReadonlyArray<CrashReport>,
  batch: ReadonlyArray<CrashReport>,
  outcome: CrashReportSendOutcome,
  now: number,
): ReadonlyArray<CrashReport> {
  const settled = new Set(outcome === "retry" ? [] : batch.map((report) => report.id));
  return queue.filter((report) => !settled.has(report.id) && fresh(report, now));
}

/** Maps a `SelfHostedRelayDeviceError` reason from the upload. */
export const crashReportSendOutcome = (reason: string): CrashReportSendOutcome =>
  reason === "invalid-request" ? "rejected" : "retry";
