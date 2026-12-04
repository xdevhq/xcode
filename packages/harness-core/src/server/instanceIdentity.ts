import type { HarnessDriverKind, ServerHarness } from "@xcode/contracts";

import type { HarnessInstance } from "@xcode/harness-core/server/driver";
import type { ServerHarnessDraft } from "@xcode/harness-core/server/snapshotProbe";

export const withInstanceIdentity =
  (input: {
    readonly instanceId: HarnessInstance["instanceId"];
    readonly driverKind: HarnessDriverKind;
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerHarnessDraft): ServerHarness => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: input.driverKind,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });
