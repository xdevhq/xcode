import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ModelSelection,
  type ServerConfig,
  type ServerSettings,
} from "@xcode/contracts";

import {
  buildModelOptions,
  describeUnavailableModelSelection,
  groupByHarness,
  isModelSelectionUnavailable,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
  resolveSelectableModelSelection,
  type ModelOption,
} from "./modelOptions";

describe("mobile model options", () => {
  it("reuses options for the same config and rebuilds them for a pushed one", () => {
    const harness = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-6", name: "GPT-6", isCustom: false, capabilities: null }],
    };
    const config = { harnesses: [harness] } as unknown as ServerConfig;
    const selection = { instanceId: HarnessInstanceId.make("codex"), model: "gpt-6" };

    const options = buildModelOptions(config, selection, undefined, null);
    expect(buildModelOptions(config, { ...selection }, undefined, null)).toBe(options);
    expect(buildModelOptions(config, null, undefined, null)).not.toBe(options);

    const pushed = {
      harnesses: [{ ...harness, models: [{ ...harness.models[0], slug: "gpt-7", name: "GPT-7" }] }],
    } as unknown as ServerConfig;
    expect(buildModelOptions(pushed, null, undefined, null).map((option) => option.label)).toEqual([
      "GPT-7",
    ]);
  });

  it("distinguishes same-name OpenCode models without changing their routing", () => {
    const sources = [
      { id: "anthropic", label: "Anthropic" },
      { id: "github-copilot", label: "GitHub Copilot" },
      { id: "opencode", label: "OpenCode Zen" },
    ];
    const config = {
      harnesses: [
        {
          instanceId: "opencode_work",
          driver: "opencode",
          displayName: "OpenCode Work",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: sources.map((source) => ({
            slug: `${source.id}/claude-fable-5`,
            name: "Claude Fable 5",
            provider: source.label,
            isCustom: false,
            capabilities: null,
          })),
        },
      ],
    } as unknown as ServerConfig;
    const selection = {
      instanceId: HarnessInstanceId.make("opencode_work"),
      model: "github-copilot/claude-fable-5",
    };

    const options = buildModelOptions(config, selection, undefined, null);

    expect(options).toMatchObject(
      sources.map((source) => ({
        key: `opencode_work:${source.id}/claude-fable-5`,
        label: "Claude Fable 5",
        subtitle: source.label,
        harnessLabel: "OpenCode Work",
        selection: {
          instanceId: "opencode_work",
          model: `${source.id}/claude-fable-5`,
        },
      })),
    );
    expect(groupByHarness(options)).toEqual([
      { harnessKey: "opencode_work", harnessLabel: "OpenCode Work", models: options },
    ]);
  });

  it("limits existing threads to their provider while new tasks keep every provider", () => {
    const harnesses = ["codex", "claudeAgent"].map((instanceId) => ({
      instanceId,
      driver: instanceId,
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "test", name: instanceId, capabilities: null }],
    }));
    const config = { harnesses } as unknown as ServerConfig;
    const selection = { instanceId: HarnessInstanceId.make("codex"), model: "test" };

    expect(
      buildModelOptions(config, selection, undefined, null).map((option) => option.harnessKey),
    ).toEqual(["codex", "claudeAgent"]);
    expect(buildModelOptions(config, selection, selection.instanceId, null)).toEqual(
      buildModelOptions(config, selection, undefined, null).filter(
        (option) => option.harnessKey === "codex",
      ),
    );
  });

  it("names two accounts of one provider apart when the server gives both the driver's name", () => {
    const config = {
      harnesses: ["antigravity", "antigravity_2"].map((instanceId) => ({
        instanceId,
        driver: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        availability: "available",
        auth: { status: "authenticated" },
        models: [{ slug: "gemini", name: "Gemini", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    const groups = groupByHarness(buildModelOptions(config, null, undefined, null));

    expect(groups.map((group) => group.harnessLabel)).toEqual(["Antigravity", "Antigravity 2"]);
    expect(groups.map((group) => group.models[0]?.harnessBadge?.showBadge)).toEqual([true, true]);
  });

  it("keeps accounts in the continuation group and excludes other providers", () => {
    const config = {
      harnesses: [
        { instanceId: "codex", driver: "codex", continuation: { groupKey: "shared" } },
        { instanceId: "codex_work", driver: "codex", continuation: { groupKey: "shared" } },
        { instanceId: "codex_other", driver: "codex", continuation: { groupKey: "other" } },
        { instanceId: "claude", driver: "claudeAgent", continuation: { groupKey: "shared" } },
      ].map((harness) => ({
        ...harness,
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test", name: "Test", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    expect(
      buildModelOptions(config, null, HarnessInstanceId.make("codex"), null).map(
        (option) => option.harnessKey,
      ),
    ).toEqual(["codex", "codex_work"]);
  });

  it.each(["disabled", "unavailable", "missing"] as const)(
    "retains the selected %s provider's fallback in a filtered catalog",
    (state) => {
      const selection = {
        instanceId: HarnessInstanceId.make("google_work"),
        model: "saved-model",
        options: [{ id: "native-option", value: "saved-choice" }],
      };
      const harness = {
        instanceId: selection.instanceId,
        driver: "antigravity",
        displayName: "Google Work",
        enabled: state !== "disabled",
        installed: true,
        availability: state === "unavailable" ? "unavailable" : "available",
        auth: { status: "authenticated" },
        models: [{ slug: selection.model, name: "Saved model", capabilities: null }],
      };
      const config = {
        harnesses: state === "missing" ? [] : [harness],
        settings: { harnessInstances: { google_work: { driver: "antigravity" } } },
      } as unknown as ServerConfig;
      const options = buildModelOptions(config, selection, selection.instanceId, null);
      expect(options).toEqual(buildModelOptions(config, selection, undefined, null));
      expect(options).toHaveLength(1);
      expect(options[0]).toMatchObject({ selection, isUnavailable: true });
    },
  );

  it("rejects stored selections whose provider is not usable", () => {
    const config = {
      harnesses: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [],
        },
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: false,
          installed: true,
          auth: { status: "authenticated" },
          models: [],
        },
      ],
    } as unknown as ServerConfig;

    const usable = {
      instanceId: HarnessInstanceId.make("codex"),
      model: "gpt-5.6-sol",
    };
    const disabled = {
      instanceId: HarnessInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5",
    };
    const removed = {
      instanceId: HarnessInstanceId.make("codex_personal"),
      model: "gpt-5.6-sol",
    };

    expect(resolveSelectableModelSelection(config, usable, null)).toBe(usable);
    expect(resolveSelectableModelSelection(config, disabled, null)).toBeNull();
    expect(resolveSelectableModelSelection(config, removed, null)).toBeNull();
    expect(isModelSelectionUnavailable(config, disabled, null)).toBe(true);
    expect(isModelSelectionUnavailable(config, removed, null)).toBe(false);
    expect(resolveSelectableModelSelection(null, disabled, null)).toBe(disabled);
  });

  it("keeps legacy models out of implicit defaults", () => {
    const config = {
      harnesses: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            {
              slug: "gpt-5.6-sol",
              name: "GPT-5.6 Sol",
              provider: "test",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "gpt-5.4",
              name: "GPT-5.4",
              provider: "test",
              isCustom: false,
              isLegacy: true,
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;

    const current = { instanceId: HarnessInstanceId.make("codex"), model: "gpt-5.6-sol" };
    const legacy = { instanceId: HarnessInstanceId.make("codex"), model: "gpt-5.4" };

    expect(resolveDefaultableModelSelection(config, current, null)).toBe(current);
    expect(resolveDefaultableModelSelection(config, legacy, null)).toBeNull();
    expect(resolveDefaultableModelSelection(null, legacy, null)).toBe(legacy);
  });

  it("resolves new tasks from draft, project, sticky, then provider defaults", () => {
    const draft = { instanceId: HarnessInstanceId.make("codex"), model: "draft" };
    const project = { instanceId: HarnessInstanceId.make("codex"), model: "project" };
    const sticky = { instanceId: HarnessInstanceId.make("codex"), model: "sticky" };
    const harnessDefault = {
      selection: { instanceId: HarnessInstanceId.make("codex"), model: "default" },
      isDefault: true,
    } as ModelOption;
    const resolve = (
      draftSelection: ModelSelection | null,
      projectDefaultSelection: ModelSelection | null,
      stickySelection: ModelSelection | null,
    ) =>
      resolveNewTaskModelSelection({
        draftSelection,
        projectDefaultSelection,
        stickySelection,
        modelOptions: [harnessDefault],
      });

    expect(resolve(draft, project, sticky)).toBe(draft);
    expect(resolve(null, project, sticky)).toBe(project);
    expect(resolve(null, null, sticky)).toBe(sticky);
    expect(resolve(null, null, null)).toBe(harnessDefault.selection);

    const unavailable = { ...harnessDefault, isUnavailable: true };
    expect(
      resolveNewTaskModelSelection({
        draftSelection: null,
        projectDefaultSelection: null,
        stickySelection: null,
        modelOptions: [unavailable],
      }),
    ).toBeNull();
  });

  describe("project-aware enablement", () => {
    const projectId = ProjectId.make("project-a");
    const instanceId = HarnessInstanceId.make("codex_work");

    function configWith(settings: ServerSettings): ServerConfig {
      return {
        harnesses: [
          {
            instanceId,
            driver: "codex",
            displayName: "Codex Work",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            models: [
              {
                slug: "model-a",
                name: "Model A",
                provider: "test",
                isCustom: false,
                capabilities: null,
              },
            ],
          },
        ],
        settings,
      } as unknown as ServerConfig;
    }

    it("refuses to send a non-Antigravity model the project turned off", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        harnessInstances: {
          [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: true },
        },
        projectSettingsOverrides: {
          [projectId]: { harnessInstances: { [instanceId]: { enabled: false } } },
        },
      };
      const selection = { instanceId, model: "model-a" };

      expect(isModelSelectionUnavailable(configWith(settings), selection, projectId)).toBe(true);
      expect(isModelSelectionUnavailable(configWith(settings), selection, null)).toBe(false);
    });

    it("hides an instance the project disables even though the machine enables it", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        harnessInstances: {
          [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: true },
        },
        projectSettingsOverrides: {
          [projectId]: { harnessInstances: { [instanceId]: { enabled: false } } },
        },
      };

      expect(buildModelOptions(configWith(settings), null, undefined, projectId)).toEqual([]);
    });
  });
});

describe("synchronized mobile model visibility", () => {
  const harness = HarnessInstanceId.make("codex_work");
  const other = HarnessInstanceId.make("codex_personal");
  const models = [
    { slug: "hidden", name: "Hidden", provider: "test", isCustom: false, capabilities: null },
    { slug: "first", name: "First", provider: "test", isCustom: false, capabilities: null },
    { slug: "second", name: "Second", provider: "test", isCustom: false, capabilities: null },
    { slug: "custom", name: "Custom", provider: "test", isCustom: true, capabilities: null },
  ];
  const config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      harnessInstances: {
        [harness]: { driver: HarnessDriverKind.make("codex"), enabled: true },
        [other]: { driver: HarnessDriverKind.make("codex"), enabled: true },
      },
      harnessModelPreferences: {
        [harness]: {
          hiddenModels: ["hidden", "custom", "missing"],
          modelOrder: ["second", "first"],
        },
      },
    },
    harnesses: [harness, other].map((instanceId) => ({
      instanceId,
      continuation: { groupKey: instanceId },
      driver: "codex",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models,
    })),
  } as unknown as ServerConfig;

  it("applies server visibility and ordering independently to each provider instance", () => {
    const options = buildModelOptions(config, null, undefined, null);
    expect(
      options
        .filter((option) => option.harnessKey === harness)
        .map((option) => option.selection.model),
    ).toEqual(["second", "first", "custom"]);
    expect(
      options
        .filter((option) => option.harnessKey === other)
        .map((option) => option.selection.model),
    ).toEqual(["hidden", "first", "second", "custom"]);
  });

  it("keeps a hidden model out of implicit new-thread defaults", () => {
    const remembered = { instanceId: harness, model: "hidden" };
    const visible = { instanceId: harness, model: "first" };

    expect(resolveDefaultableModelSelection(config, visible, null)).toEqual(visible);
    expect(resolveDefaultableModelSelection(config, remembered, null)).toBeNull();
    expect(resolveSelectableModelSelection(config, remembered, null)).toBeNull();
  });

  it("keeps a saved default alias on its catalog row and hides that row by its slug", () => {
    const saved = {
      instanceId: harness,
      model: "antigravity-default",
      options: [{ id: "thought_level", value: "high" }],
    };
    const withHidden = (hiddenModels: ReadonlyArray<string>) =>
      ({
        ...config,
        settings: {
          ...config.settings,
          harnessModelPreferences: { [harness]: { hiddenModels, modelOrder: [] } },
        },
        harnesses: config.harnesses.map((entry) => ({
          ...entry,
          driver: "antigravity",
          models: models.map((model) =>
            model.slug === "first" ? { ...model, isDefault: true, aliases: [saved.model] } : model,
          ),
        })),
      }) as unknown as ServerConfig;
    const slugs = (config: ServerConfig, includeHidden = false) =>
      buildModelOptions(config, saved, harness, null, includeHidden).map((row) => row.slug);

    const shown = withHidden([]);
    expect(isModelSelectionUnavailable(shown, saved, null)).toBe(false);
    expect(slugs(shown)).toEqual(["hidden", "first", "second", "custom"]);
    expect(buildModelOptions(shown, saved, harness, null)[1]).toMatchObject({
      isDefault: true,
      selection: saved,
    });

    const hidden = withHidden(["first"]);
    expect(slugs(hidden)).toEqual(["hidden", "second", "custom"]);
    expect(buildModelOptions(hidden, saved, harness, null, true)[1]).toMatchObject({
      slug: "first",
      isHidden: true,
      selection: saved,
    });
  });

  describe("managed provider policy", () => {
    const config = {
      harnesses: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            {
              slug: "gpt-5.6-sol",
              name: "GPT",
              provider: "test",
              isCustom: false,
              capabilities: null,
            },
          ],
        },
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            {
              slug: "claude-sonnet-5",
              name: "Sonnet",
              provider: "test",
              isCustom: false,
              capabilities: null,
            },
          ],
        },
      ],
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { harnesses: { allowedDrivers: [HarnessDriverKind.make("codex")] } },
      },
    } as unknown as ServerConfig;
    const disallowed = {
      instanceId: HarnessInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5",
    };

    it("leaves drivers the policy does not allow out of the picker", () => {
      expect(
        buildModelOptions(config, null, undefined, null).map((option) => option.harnessKey),
      ).toEqual(["codex"]);
    });

    it("marks a thread's selection on a disallowed driver unavailable with the policy reason", () => {
      expect(
        buildModelOptions(config, disallowed, undefined, null).find(
          (option) => option.harnessKey === "claudeAgent",
        )?.isUnavailable,
      ).toBe(true);
      expect(isModelSelectionUnavailable(config, disallowed, null)).toBe(true);
      expect(describeUnavailableModelSelection(config, disallowed, null)).toEqual({
        title: "Harness not allowed",
        detail: "Example Corp's policy does not allow the Claude harness. Choose another model.",
      });
    });
  });
});
