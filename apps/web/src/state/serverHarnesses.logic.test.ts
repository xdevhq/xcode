import type { ServerHarness } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { reuseHarnessesIgnoringCheckedAt } from "./serverHarnesses.logic";

const models = [{ slug: "opus", name: "Opus" }];
const harness = (instanceId: string, checkedAt: string, status = "ready") =>
  ({
    instanceId,
    status,
    checkedAt,
    models,
    versionAdvisory: { status: "current", checkedAt },
  }) as unknown as ServerHarness;

describe("reuseHarnessesIgnoringCheckedAt", () => {
  it("keeps the previous list when a push only restamps checkedAt", () => {
    const previous = [harness("claude", "a"), harness("codex", "a")];
    const next = [harness("claude", "b"), harness("codex", "b")];
    expect(reuseHarnessesIgnoringCheckedAt(previous, next)).toBe(previous);
  });

  it("takes the new list when providers are added or reordered", () => {
    const previous = [harness("claude", "a"), harness("codex", "a")];
    const reordered = [harness("codex", "b"), harness("claude", "b")];
    const merged = reuseHarnessesIgnoringCheckedAt(previous, reordered);
    expect(merged.map((entry) => entry.instanceId)).toEqual(["codex", "claude"]);
    expect(merged[0]).toBe(previous[1]);
    const added = reuseHarnessesIgnoringCheckedAt(previous, [...previous, harness("cursor", "b")]);
    expect(added).toHaveLength(3);
  });
});
