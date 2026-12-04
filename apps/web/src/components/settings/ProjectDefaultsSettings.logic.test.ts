import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@xcode/contracts/settings";
import { createModelSelection } from "@xcode/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { harnessInstanceEntriesFor } from "../../harnessInstances";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";

const claudeId = HarnessInstanceId.make("claudeAgent");
const high = [{ id: "effort", value: "high" }];
const savedClaude = createModelSelection(claudeId, "claude-opus-4-8", high);
function harness(input: {
  instanceId: string;
  driver: string;
  enabled?: boolean;
  availability?: ServerHarness["availability"];
  models: ReadonlyArray<string>;
}): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make(input.instanceId),
    driver: HarnessDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((slug, index) => ({
      slug,
      name: slug,
      provider: "test",
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

const claudeAndCodex = [
  harness({ instanceId: "codex", driver: "codex", models: ["gpt-5.6"] }),
  harness({ instanceId: "claudeAgent", driver: "claudeAgent", models: ["claude-opus-4-8"] }),
];

function present(
  harnesses: ReadonlyArray<ServerHarness>,
  overrides: Partial<UnifiedSettings> = {},
) {
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultModelSelection: savedClaude,
    ...overrides,
  };
  return resolveDefaultModelSettingsPresentation({
    entries: harnessInstanceEntriesFor(harnesses, settings, null),
    harnesses,
    settings,
    projectId: null,
  });
}

const claudeOff: Partial<UnifiedSettings> = {
  harnessInstances: {
    [claudeId]: { driver: HarnessDriverKind.make("claudeAgent"), enabled: false },
  },
};

describe("resolveDefaultModelSettingsPresentation", () => {
  it("keeps the saved model and explains why when its provider cannot run", () => {
    const withoutClaude = claudeAndCodex.filter((entry) => entry.instanceId !== claudeId);
    const claudeUnavailable = claudeAndCodex.map((entry) =>
      entry.instanceId === claudeId ? { ...entry, availability: "unavailable" as const } : entry,
    );
    // Settings turn Claude off before the server snapshot reflects it.
    expect(present(claudeAndCodex, claudeOff)).toEqual({
      selection: savedClaude,
      harnessNote: "Claude is turned off.",
    });
    expect(present(claudeUnavailable)).toEqual({
      selection: savedClaude,
      harnessNote: "Claude is unavailable.",
    });
    expect(present(withoutClaude)).toEqual({
      selection: savedClaude,
      harnessNote: "This harness is not available on this environment.",
    });
  });

  it("leaves effort editable when the saved provider can run", () => {
    expect(present(claudeAndCodex)).toEqual({ selection: savedClaude, harnessNote: null });
  });

  it("still follows a hidden model on the same provider", () => {
    const row = present(
      [
        harness({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: ["claude-sonnet-5", "claude-opus-4-8"],
        }),
      ],
      {
        harnessModelPreferences: {
          [claudeId]: { hiddenModels: ["claude-opus-4-8"], modelOrder: [] },
        },
      },
    );
    expect(row.harnessNote).toBeNull();
    expect(row.selection).toMatchObject({ instanceId: claudeId, model: "claude-sonnet-5" });
  });
});
