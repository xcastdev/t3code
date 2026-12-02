import type { ErrorUtils } from "react-native";
import { Observe } from "expo-observe";

import { recordCrash } from "./crashReports";

// expo-observe reads its ingest from the build manifest and cannot authenticate, so it stays inert
// (`https://observe.invalid`); crash reports go to the paired self-hosted relay instead.
Observe.configure({ dispatchingEnabled: false });

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

if (!__DEV__) {
  const errorUtils: ErrorUtils | undefined = Reflect.get(globalThis, "ErrorUtils");
  const previous = errorUtils?.getGlobalHandler();
  errorUtils?.setGlobalHandler((error, isFatal) => {
    recordCrash(isFatal ? "fatal" : "error", error);
    previous?.(error, isFatal);
  });

  // React Native tracks unhandled rejections only in development, for LogBox.
  const hermes: PromiseRejectionTracker | undefined = Reflect.get(globalThis, "HermesInternal");
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, rejection) => recordCrash("unhandled_rejection", rejection),
  });
}
