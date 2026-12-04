import type { UsageHarnessKind } from "@xcode/contracts";
import type { TranscriptUsageFormat } from "@xcode/harness-core/server/usage";
import { ompUsageFormat } from "@xcode/harness-omp/server/usage";
import { piUsageFormat } from "@xcode/harness-pi/server/usage";
import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import { museUsageFormat } from "@xcode/harness-muse/server/usage";

import { claudeUsageFormat } from "../harness/Drivers/claudeUsage.ts";
import { codexUsageFormat } from "../harness/Drivers/codexUsage.ts";

export const TEST_FORMATS: Record<
  "claude" | "codex" | "grok" | "pi" | "omp" | "muse",
  TranscriptUsageFormat<unknown>
> = {
  claude: claudeUsageFormat,
  codex: codexUsageFormat,
  grok: grokUsageFormat,
  pi: piUsageFormat,
  omp: ompUsageFormat,
  muse: museUsageFormat,
};

export const TEST_FORMAT_MAP = new Map<UsageHarnessKind, TranscriptUsageFormat<unknown>>(
  Object.entries(TEST_FORMATS) as Array<[UsageHarnessKind, TranscriptUsageFormat<unknown>]>,
);
