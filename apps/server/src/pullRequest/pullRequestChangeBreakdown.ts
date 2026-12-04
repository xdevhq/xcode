import type { PullRequestChangeBreakdown } from "@xcode/contracts";
import { summarizeChangedFiles } from "@xcode/shared/changedFileKind";
import type { ProviderFileStats } from "@xcode/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
