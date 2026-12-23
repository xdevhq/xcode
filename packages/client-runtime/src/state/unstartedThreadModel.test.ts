import { HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveUnstartedThreadModelSelection } from "./unstartedThreadModel.ts";

const codex = { instanceId: HarnessInstanceId.make("codex"), model: "gpt-5.4" };
const claude = { instanceId: HarnessInstanceId.make("claudeAgent"), model: "claude-opus-4-6" };
const unstarted = { modelSelection: codex, latestRun: null, itemCount: 0, runtime: null };

function codexHarness(fields: Partial<ServerHarness>): ServerHarness {
  return {
    instanceId: codex.instanceId,
    enabled: true,
    installed: false,
    status: "error",
    auth: { status: "unknown" },
    ...fields,
  } as ServerHarness;
}

describe("resolveUnstartedThreadModelSelection", () => {
  it("replaces an unstarted thread's seed whose agent is not installed", () => {
    expect(resolveUnstartedThreadModelSelection(unstarted, [codexHarness({})], () => claude)).toBe(
      claude,
    );
  });

  it("replaces an unstarted thread's seed whose agent is disabled", () => {
    const disabled = [codexHarness({ enabled: false, status: "disabled" })];
    expect(resolveUnstartedThreadModelSelection(unstarted, disabled, () => claude)).toBe(claude);
  });

  it("keeps the seed while its agent is still being checked, or once the thread started", () => {
    const checking = [codexHarness({ status: "warning" })];
    expect(resolveUnstartedThreadModelSelection(unstarted, checking, () => claude)).toBe(codex);
    const started = { ...unstarted, itemCount: 1 };
    expect(resolveUnstartedThreadModelSelection(started, [codexHarness({})], () => claude)).toBe(
      codex,
    );
  });

  it("replaces a seed whose provider instance was removed", () => {
    const custom = { instanceId: HarnessInstanceId.make("codex-custom"), model: "gpt-5.4" };
    const seeded = { ...unstarted, modelSelection: custom };
    const loaded = [codexHarness({ installed: true, status: "ready" })];
    const resolveDefault = vi.fn(() => claude);
    expect(resolveUnstartedThreadModelSelection(seeded, loaded, resolveDefault)).toBe(claude);
    expect(resolveDefault).toHaveBeenCalledTimes(1);
    expect(resolveUnstartedThreadModelSelection(seeded, [], resolveDefault)).toBe(custom);
    expect(resolveDefault).toHaveBeenCalledTimes(1);
    expect(resolveUnstartedThreadModelSelection(seeded, loaded, () => null)).toBe(custom);
  });
});
