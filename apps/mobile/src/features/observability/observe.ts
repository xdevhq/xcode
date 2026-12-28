import type { ErrorUtils } from "react-native";

import { recordCrash } from "./crashReports";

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
