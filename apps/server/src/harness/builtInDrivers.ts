import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@xcode/harness-acp-registry/server/driver";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CursorDriver, type CursorDriverEnv } from "@xcode/harness-cursor/server";
import { FxDriver, type FxDriverEnv } from "@xcode/harness-fx/server";
import { OmpDriver, type OmpAdapterV2DriverEnv } from "@xcode/harness-omp/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@xcode/harness-opencode/server/driver";
import { MuseDriver, type MuseDriverEnv } from "@xcode/harness-muse/server/driver";
import { PiDriver, type PiDriverEnv } from "@xcode/harness-pi/server/driver";
import type { AnyHarnessDriver, HarnessUsageReaderEnv } from "@xcode/harness-core/server/driver";
import { KiroDriver, type KiroDriverEnv } from "@xcode/harness-kiro/server";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CursorDriverEnv
  | FxDriverEnv
  | KiroDriverEnv
  | OpenCodeDriverEnv
  | OmpAdapterV2DriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyHarnessDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  CursorDriver,
  FxDriver,
  OpenCodeDriver,
  AntigravityDriver,
  KiroDriver,
  PiDriver,
  OmpDriver,
  MuseDriver,
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | HarnessUsageReaderEnv<typeof ClaudeDriver>
  | HarnessUsageReaderEnv<typeof CodexDriver>
  | HarnessUsageReaderEnv<typeof OpenCodeDriver>
  | HarnessUsageReaderEnv<typeof AntigravityDriver>
  | HarnessUsageReaderEnv<typeof CursorDriver>
  | HarnessUsageReaderEnv<typeof OmpDriver>
  | HarnessUsageReaderEnv<typeof PiDriver>
  | HarnessUsageReaderEnv<typeof MuseDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyHarnessDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  PiDriver,
  OmpDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
  CursorDriver,
];
