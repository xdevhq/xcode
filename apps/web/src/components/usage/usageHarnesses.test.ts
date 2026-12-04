import { describe, expect, it } from "vite-plus/test";

import { rankHarnessesByMetric } from "./usageHarnesses";

describe("rankHarnessesByMetric", () => {
  it("ranks by the selected metric, highest first", () => {
    const totals = [
      { harness: "codex" as const, totalTokens: 100, costUsd: 20 },
      { harness: "claude" as const, totalTokens: 200, costUsd: 10 },
    ];
    const harnesses = ["codex", "claude"] as const;

    expect(rankHarnessesByMetric(harnesses, totals, "tokens")).toEqual(["claude", "codex"]);
    expect(rankHarnessesByMetric(harnesses, totals, "cost")).toEqual(["codex", "claude"]);
  });

  it("keeps ties in input order without reordering the shared provider list", () => {
    const totals = [
      { harness: "codex" as const, totalTokens: 10, costUsd: 1 },
      { harness: "claude" as const, totalTokens: 10, costUsd: 1 },
      { harness: "grok" as const, totalTokens: 20, costUsd: 2 },
    ];
    const harnesses = ["claude", "codex", "grok"] as const;

    expect(rankHarnessesByMetric(harnesses, totals, "tokens")).toEqual(["grok", "claude", "codex"]);
    expect(harnesses).toEqual(["claude", "codex", "grok"]);
  });
});
