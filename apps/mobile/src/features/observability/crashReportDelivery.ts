import {
  SelfHostedRelayAccountStore,
  SelfHostedRelayDevices,
  SelfHostedRelayManagementFetch,
} from "@t3tools/client-runtime/self-hosted-relay";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { fetch as fetchManagement } from "expo/fetch";

import * as RelayAccountStore from "../../connection/selfHostedRelayAccountStore";
import { runtime } from "../../lib/runtime";
import type { CrashReport } from "./crashReports.logic";

// Loaded lazily by crashReports.ts, so the error handlers installed at startup stay light.
const storeEffect = Effect.cached(RelayAccountStore.make()).pipe(Effect.runSync);

const runDevices = <A, E>(effect: Effect.Effect<A, E, SelfHostedRelayAccountStore>) =>
  runtime.runPromise(
    storeEffect.pipe(
      Effect.flatMap((store) =>
        effect.pipe(
          Effect.provideService(SelfHostedRelayAccountStore, store),
          Effect.provideService(SelfHostedRelayManagementFetch, fetchManagement),
        ),
      ),
    ),
  );

export const deviceAccount = () => runDevices(SelfHostedRelayDevices.deviceAccount);

export type CrashReportDelivery =
  | { readonly ok: true; readonly sent: boolean }
  | { readonly ok: false; readonly reason: string };

/** `sent: false` means no paired relay device to send to. */
export const send = (reports: ReadonlyArray<CrashReport>) =>
  runDevices(
    SelfHostedRelayDevices.sendCrashReports(reports).pipe(
      Effect.map((result): CrashReportDelivery => ({ ok: true, sent: result !== null })),
      Effect.catchTags({
        SelfHostedRelayDeviceError: ({ reason }) =>
          Effect.succeed<CrashReportDelivery>({ ok: false, reason }),
      }),
    ),
  );

export const onAccountChange = (listener: () => void) =>
  runtime.runFork(
    storeEffect.pipe(
      Effect.flatMap((store) => Stream.runForEach(store.changes, () => Effect.sync(listener))),
    ),
  );
