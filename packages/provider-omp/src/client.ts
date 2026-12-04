import { ProviderDriverKind } from "@xcode/contracts";
import { defineProviderClient } from "@xcode/provider-core/client";

import { OmpSettings } from "./settings.ts";

export const ompClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("omp"),
  label: "OMP",
  settingsSchema: OmpSettings,
});
