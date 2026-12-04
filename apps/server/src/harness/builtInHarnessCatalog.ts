import type { HarnessDriverKind, HarnessInstanceId, ServerHarness } from "@xcode/contracts";
import type * as Stream from "effect/Stream";
import type { ManagedServerHarness } from "@xcode/harness-core/server/snapshot";

export type HarnessSnapshotSource = {
  readonly instanceId: HarnessInstanceId;
  readonly driverKind: HarnessDriverKind;
  readonly getSnapshot: ManagedServerHarness["getSnapshot"];
  readonly refresh: ManagedServerHarness["refresh"];
  readonly streamChanges: Stream.Stream<ServerHarness>;
};
