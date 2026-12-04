import type { UsageProviderKind } from "@xcode/contracts";
import type { TranscriptUsageFormat } from "@xcode/provider-core/server/usage";
import { ompUsageFormat } from "@xcode/provider-omp/server/usage";
import { piUsageFormat } from "@xcode/provider-pi/server/usage";
import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import { museUsageFormat } from "@xcode/provider-muse/server/usage";

import { claudeUsageFormat } from "../provider/Drivers/claudeUsage.ts";
import { codexUsageFormat } from "../provider/Drivers/codexUsage.ts";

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

export const TEST_FORMAT_MAP = new Map<UsageProviderKind, TranscriptUsageFormat<unknown>>(
  Object.entries(TEST_FORMATS) as Array<[UsageProviderKind, TranscriptUsageFormat<unknown>]>,
);
