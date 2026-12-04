import { HarnessDriverKind } from "@xcode/contracts";
import { defineHarnessClient } from "@xcode/harness-core/client";

import { OmpSettings } from "./settings.ts";

export const ompClient = defineHarnessClient({
  driverKind: HarnessDriverKind.make("omp"),
  label: "OMP",
  settingsSchema: OmpSettings,
});
