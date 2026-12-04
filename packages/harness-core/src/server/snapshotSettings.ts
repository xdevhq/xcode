import type { ServerSettings, ServerSettingsError } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import * as HarnessHost from "./HarnessHost.ts";

export interface HarnessSnapshotSettings<Settings> {
  readonly harness: Settings;
  readonly enableHarnessUpdateChecks: boolean;
}

function makeHarnessSnapshotSettings<Settings>(
  harness: Settings,
  settings: ServerSettings,
): HarnessSnapshotSettings<Settings> {
  return {
    harness,
    enableHarnessUpdateChecks: settings.enableHarnessUpdateChecks,
  };
}

export function haveHarnessSnapshotSettingsChanged<Settings>(
  previous: HarnessSnapshotSettings<Settings>,
  next: HarnessSnapshotSettings<Settings>,
): boolean {
  return !Equal.equals(previous, next);
}

export const makeHarnessSnapshotSettingsSource = Effect.fn(
  "snapshotSettings.makeHarnessSnapshotSettingsSource",
)(function* <Settings>(harness: Settings): Effect.fn.Return<
  {
    readonly getSettings: Effect.Effect<HarnessSnapshotSettings<Settings>, ServerSettingsError>;
    readonly streamSettings: Stream.Stream<HarnessSnapshotSettings<Settings>>;
  },
  never,
  HarnessHost.HarnessHost
> {
  const { settings } = yield* HarnessHost.HarnessHost;
  const mapSettings = (current: ServerSettings) => makeHarnessSnapshotSettings(harness, current);
  return {
    getSettings: settings.get.pipe(Effect.map(mapSettings)),
    streamSettings: settings.changes.pipe(Stream.map(mapSettings)),
  };
});
