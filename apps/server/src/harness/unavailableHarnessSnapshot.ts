import { HarnessDriverKind, type HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { buildServerHarness } from "@xcode/harness-core/server/snapshotProbe";

export interface UnavailableHarnessSnapshotInput {
  readonly driverKind: HarnessDriverKind | string;
  readonly instanceId: HarnessInstanceId;
  readonly displayName?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly reason: string;
  readonly checkedAt?: string;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const buildUnavailableHarnessSnapshot = Effect.fn(
  "unavailableHarnessSnapshot.buildUnavailableHarnessSnapshot",
)(function* (input: UnavailableHarnessSnapshotInput): Effect.fn.Return<ServerHarness> {
  const checkedAt = input.checkedAt ?? (yield* nowIso);
  const displayName = input.displayName?.trim() || (input.driverKind as string);

  // No driver ran, so its setup capabilities are still unknown.
  const { setup: _setup, ...base } = buildServerHarness({
    presentation: { displayName },
    enabled: false,
    checkedAt,
    models: [],
    skills: [],
    probe: {
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: input.reason,
    },
  });

  return {
    ...base,
    instanceId: input.instanceId,
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    driver:
      typeof input.driverKind === "string"
        ? HarnessDriverKind.make(input.driverKind)
        : input.driverKind,
    availability: "unavailable",
    unavailableReason: input.reason,
  };
});
