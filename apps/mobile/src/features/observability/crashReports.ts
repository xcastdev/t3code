import type { SelfHostedRelayCrashReportKind } from "@t3tools/contracts/selfHostedRelayCrashReports";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { File, Paths } from "expo-file-system";
import * as Updates from "expo-updates";
import { AppState, Platform } from "react-native";

import { uuidv4 } from "../../lib/uuid";
import {
  type CrashReport,
  type CrashReportApp,
  type CrashReportSendOutcome,
  crashReportingActive,
  crashReportSendOutcome,
  enqueueCrashReport,
  makeCrashReport,
  nextCrashReportBatch,
  parseCrashReportQueue,
  settleCrashReports,
} from "./crashReports.logic";

// Written synchronously, so a report survives the fatal error that is about to end the process.
const queueFile = () => new File(Paths.document, "crash-reports.json");
const MAX_BATCHES_PER_FLUSH = 3;

// Until the first flush reads the setting and the relay account, capture and decide later.
let capturing = true;

function readQueue(): ReadonlyArray<CrashReport> {
  try {
    const file = queueFile();
    return file.exists ? parseCrashReportQueue(file.textSync()) : [];
  } catch {
    return [];
  }
}

function writeQueue(queue: ReadonlyArray<CrashReport>): void {
  try {
    const file = queueFile();
    if (queue.length === 0) {
      if (file.exists) file.delete();
      return;
    }
    file.writeSync(JSON.stringify(queue));
  } catch {
    // Before first unlock the document directory is unwritable; the report is lost.
  }
}

function appIdentity(): CrashReportApp | null {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  const label = (value: string | null | undefined) =>
    value ? value.slice(0, 128) || undefined : undefined;
  const build = label(Application.nativeBuildVersion);
  const updateId = label(Updates.updateId);
  return {
    platform: Platform.OS,
    osVersion: label(String(Platform.Version)) ?? "unknown",
    appVersion: label(Constants.expoConfig?.version) ?? "0.0.0",
    ...(build ? { buildNumber: build } : {}),
    ...(updateId ? { updateId } : {}),
  };
}

/** Queues one report for the paired relay. Never throws: it runs inside error handlers. */
export function recordCrash(
  kind: SelfHostedRelayCrashReportKind,
  error: unknown,
  componentStack?: string,
): void {
  if (!capturing) return;
  try {
    const app = appIdentity();
    if (app === null) return;
    const report = makeCrashReport({
      id: uuidv4(),
      occurredAt: Date.now(),
      kind,
      error,
      componentStack,
      app,
    });
    writeQueue(enqueueCrashReport(readQueue(), report));
  } catch {
    // Reporting must never turn one error into another.
  }
}

async function flushOnce(): Promise<void> {
  const [{ loadPreferences }, delivery] = await Promise.all([
    import("../../persistence/imperative"),
    import("./crashReportDelivery"),
  ]);
  const [preferences, account] = await Promise.all([loadPreferences(), delivery.deviceAccount()]);
  capturing = crashReportingActive({
    enabled: preferences.crashReportsEnabled,
    paired: account !== null,
  });
  if (!capturing) {
    writeQueue([]);
    return;
  }
  for (let round = 0; round < MAX_BATCHES_PER_FLUSH; round += 1) {
    const batch = nextCrashReportBatch(readQueue(), Date.now());
    if (batch.length === 0) break;
    const outcome: CrashReportSendOutcome | "off" = await delivery.send(batch).then(
      (result) =>
        result.ok ? (result.sent ? "sent" : "off") : crashReportSendOutcome(result.reason),
      () => "retry",
    );
    if (outcome === "off") {
      capturing = false;
      writeQueue([]);
      return;
    }
    // Re-read: reports recorded during the upload stay queued.
    writeQueue(settleCrashReports(readQueue(), batch, outcome, Date.now()));
    if (outcome === "retry") return;
  }
  writeQueue(settleCrashReports(readQueue(), [], "retry", Date.now()));
}

let flushing: Promise<void> | null = null;
let flushAgain = false;

/** Sends queued reports when reporting is on and a relay device is paired; otherwise clears them. */
export function flushCrashReports(): Promise<void> {
  if (flushing) {
    flushAgain = true;
    return flushing;
  }
  flushing = (async () => {
    do {
      flushAgain = false;
      await flushOnce().catch((error: unknown) => {
        if (__DEV__) console.warn("[crash-reports] flush failed", error);
      });
    } while (flushAgain);
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** Stops capture at once when turned off; turning on waits for the flush to confirm a relay. */
export function setCrashReportsEnabled(enabled: boolean): Promise<void> {
  if (!enabled) {
    capturing = false;
    writeQueue([]);
  }
  return flushCrashReports();
}

let started = false;

/** Flushes on launch, on every foreground, and whenever the relay account changes. */
export function startCrashReports(): void {
  if (started || __DEV__) return;
  started = true;
  void flushCrashReports();
  AppState.addEventListener("change", (state) => {
    if (state === "active") void flushCrashReports();
  });
  void import("./crashReportDelivery").then(({ onAccountChange }) =>
    onAccountChange(() => void flushCrashReports()),
  );
}
