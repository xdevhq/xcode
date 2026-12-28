import { describe, expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  HarnessInstanceId,
  type ServerConfig,
} from "@xcode/contracts";

import { scheduledTaskDefaultModel } from "./scheduledTaskModel.ts";

const codex = HarnessInstanceId.make("codex");
const claude = HarnessInstanceId.make("claudeAgent");
const projectId = ProjectId.make("project");

const harness = (instanceId: HarnessInstanceId, models: ReadonlyArray<object>, extra = {}) => ({
  instanceId,
  driver: instanceId === codex ? "codex" : "claudeAgent",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: models.map((model) => ({ isCustom: false, capabilities: null, ...model })),
  ...extra,
});

describe("scheduledTaskDefaultModel", () => {
  const projectSelection = { instanceId: codex, model: "project-model" };
  const config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: codex, model: "environment-model" },
    },
    harnesses: [
      harness(codex, [
        { slug: "environment-model", name: "Environment" },
        { slug: "project-model", name: "Project" },
      ]),
    ],
  } as unknown as ServerConfig;

  it("prefers the project's configured model", () => {
    expect(
      scheduledTaskDefaultModel(config, { id: projectId, defaultModelSelection: projectSelection }),
    ).toEqual(projectSelection);
    const overridden = {
      ...config,
      settings: {
        ...config.settings,
        projectSettingsOverrides: { [projectId]: { defaultModelSelection: projectSelection } },
      },
    };
    expect(scheduledTaskDefaultModel(overridden, { id: projectId })).toEqual(projectSelection);
  });

  it("keeps a default model saved as the alias of the provider's default", () => {
    const antigravity = HarnessInstanceId.make("antigravity");
    const saved = { instanceId: antigravity, model: ANTIGRAVITY_DEFAULT_MODEL };
    const withAlias = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: saved,
        harnessInstances: { [antigravity]: { driver: "antigravity", enabled: true } },
      },
      harnesses: [
        {
          ...harness(antigravity, [
            { slug: "gemini-4-carbon", isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] },
          ]),
          driver: "antigravity",
        },
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(withAlias, null)).toEqual(saved);
  });

  // Clients drifted on these: Nitro kept a signed-out default, web offered hidden models.
  it("skips defaults and models a new task could not run or the picker hides", () => {
    const drifted = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: { instanceId: claude, model: "opus" },
        harnessModelPreferences: { [codex]: { hiddenModels: ["hidden"], modelOrder: [] } },
      },
      harnesses: [
        harness(claude, [{ slug: "opus" }], { auth: { status: "unauthenticated" } }),
        harness(codex, [
          { slug: "legacy", isLegacy: true },
          { slug: "hidden", isDefault: true },
          { slug: "listed" },
        ]),
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(drifted, null)).toEqual({
      instanceId: codex,
      model: "listed",
    });
  });

  it("skips a saved default the user hid, unless it is a custom model", () => {
    const withSavedDefault = (isCustom: boolean) =>
      ({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection: { instanceId: codex, model: "hidden" },
          harnessModelPreferences: { [codex]: { hiddenModels: ["hidden"], modelOrder: [] } },
        },
        harnesses: [
          harness(claude, [{ slug: "other-harness", isDefault: true }]),
          harness(codex, [
            { slug: "hidden", isCustom },
            { slug: "listed", isDefault: true },
          ]),
        ],
      }) as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(withSavedDefault(true), null)?.model).toBe("hidden");
    expect(scheduledTaskDefaultModel(withSavedDefault(false), null)?.model).toBe("listed");
  });

  it("keeps a hidden default saved as a custom model before the harness reports it", () => {
    const customModels = ["gpt-team"];
    const beforeRefresh = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: { instanceId: codex, model: "gpt-team" },
        harnessModelPreferences: { [codex]: { hiddenModels: ["gpt-team"], modelOrder: [] } },
        harnessInstances: {
          [codex]: { driver: "codex", enabled: true, config: { customModels } },
        },
      },
      harnesses: [harness(codex, [{ slug: "gpt-other", isDefault: true }])],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(beforeRefresh, null)?.model).toBe("gpt-team");
  });
});
