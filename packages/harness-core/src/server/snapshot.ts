import type {
  HarnessUsageLimitsUpdate,
  ServerHarness,
  ServerSettingsError,
} from "@xcode/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { HarnessMaintenanceCapabilities } from "./maintenance.ts";

/** authLabel names the plan, for drivers whose usage report carries it. */
export type HarnessUsageLimitsReport = HarnessUsageLimitsUpdate & {
  readonly checkedAt: string;
  readonly authLabel?: string;
  /** A full reading replaces sparse windows and clears a previous probe failure. */
  readonly complete?: boolean;
};

export interface ManagedServerHarness {
  /** Cached; pass { fresh: true } before executing updates. */
  readonly resolveMaintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<HarnessMaintenanceCapabilities>;
  readonly getSnapshot: Effect.Effect<ServerHarness>;
  /** True while getSnapshot still returns the placeholder from before the first completed check. */
  readonly isAwaitingFirstCheck?: Effect.Effect<boolean>;
  readonly refresh: Effect.Effect<ServerHarness>;
  readonly refreshUsage?: Effect.Effect<void, ServerSettingsError>;
  readonly streamChanges: Stream.Stream<ServerHarness>;
  /** Merge windows by ID and set any authLabel; an update with no window leaves the snapshot untouched. */
  readonly applyUsageLimits: (update: HarnessUsageLimitsReport) => Effect.Effect<void>;
}
