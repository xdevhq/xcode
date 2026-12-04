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
  withStoredThreadModelOptions,
  type ModelOption,
} from "./modelOptions";
import { groupModelsByProvider } from "@xcode/client-runtime/harnessProviders";

describe("mobile model options", () => {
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

  it("groups fx's models under its backends, keeping a signed-out backend", () => {
    const providers = [
      { name: "Codex subscription" },
      { name: "Grok subscription", unavailableReason: "Signed out." },
    ];
    const config = {
      harnesses: [
        {
          instanceId: "fx",
          driver: "fx",
          displayName: "fx",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          providers,
          models: [
            {
              slug: "default",
              name: "Default (gpt-5.5)",
              provider: "test",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "codex:gpt-5.5",
              name: "gpt-5.5",
              provider: "Codex subscription",
              isCustom: false,
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;

    const [group] = groupByHarness(buildModelOptions(config, null, undefined, null));
    expect(group?.providers).toEqual(providers);
    const { ungrouped, groups } = groupModelsByProvider(
      group?.models ?? [],
      group?.providers ?? [],
      (option) => option.subtitle,
    );
    expect(ungrouped.map((option) => option.key)).toEqual(["fx:default"]);
    expect(groups.map(({ provider, models }) => [provider.name, models.length])).toEqual([
      ["Codex subscription", 1],
      ["Grok subscription", 0],
    ]);
  });

  it("does not materialize catalog defaults for missing stored options", () => {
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
              slug: "gpt-test",
              name: "GPT Test",
              provider: "test",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "serviceTier",
                    label: "Service Tier",
                    type: "select",
                    options: [
                      { id: "default", label: "Standard", isDefault: true },
                      { id: "priority", label: "Fast" },
                    ],
                    currentValue: "default",
                  },
                ],
              },
            },
          ],
        },
      ],
    } as unknown as ServerConfig;

    const [option] = buildModelOptions(
      config,
      {
        instanceId: HarnessInstanceId.make("codex"),
        model: "gpt-test",
      },
      undefined,
      null,
    );

    expect(option?.capabilities?.optionDescriptors?.[0]?.id).toBe("serviceTier");
    expect(option?.selection.options).toBeUndefined();

    const [emptyOption] = buildModelOptions(
      config,
      {
        instanceId: HarnessInstanceId.make("codex"),
        model: "gpt-test",
        options: [],
      },
      undefined,
      null,
    );
    expect(emptyOption?.selection).toEqual(option?.selection);

    const [explicitOption] = buildModelOptions(
      config,
      {
        instanceId: HarnessInstanceId.make("codex"),
        model: "gpt-test",
        options: [{ id: "serviceTier", value: "priority" }],
      },
      undefined,
      null,
    );
    expect(explicitOption?.selection.options).toEqual([{ id: "serviceTier", value: "priority" }]);
  });

  it("carries a thread's stored options onto an optionless pick of its own model", () => {
    const claude = HarnessInstanceId.make("claudeAgent");
    const stored: ModelSelection = {
      instanceId: claude,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    };
    expect(
      withStoredThreadModelOptions({ instanceId: claude, model: stored.model }, stored),
    ).toEqual(stored);
    const remembered: ModelSelection = { ...stored, options: [{ id: "effort", value: "low" }] };
    expect(withStoredThreadModelOptions(remembered, stored)).toBe(remembered);
    const otherInstance: ModelSelection = {
      instanceId: HarnessInstanceId.make("claude_work"),
      model: stored.model,
    };
    expect(withStoredThreadModelOptions(otherInstance, stored)).toBe(otherInstance);
    const otherModel: ModelSelection = { instanceId: claude, model: "claude-sonnet-5-5" };
    expect(withStoredThreadModelOptions(otherModel, stored)).toBe(otherModel);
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

  it("matches the web driver fallback without moving unknown Antigravity history", () => {
    const config = {
      harnesses: [
        { instanceId: "codex", driver: "codex" },
        { instanceId: "codex_work", driver: "codex" },
        { instanceId: "google", driver: "antigravity" },
        { instanceId: "google_work", driver: "antigravity" },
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
    expect(
      buildModelOptions(config, null, HarnessInstanceId.make("google"), null).map(
        (option) => option.harnessKey,
      ),
    ).toEqual(["google"]);
  });

  it("carries account badges into catalog and saved fallback models", () => {
    const config = {
      harnesses: [
        { instanceId: "codex", driver: "codex", displayName: "Personal" },
        { instanceId: "codex_work", driver: "codex", displayName: "Work", accentColor: "#123456" },
      ].map((harness) => ({
        ...harness,
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test", name: "Test", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    const selection = { instanceId: HarnessInstanceId.make("codex_work"), model: "saved" };
    const options = buildModelOptions(config, selection, undefined, null);
    expect(options[0]?.harnessBadge).toEqual({ displayName: "Personal", showBadge: true });
    expect(options[1]?.harnessBadge).toEqual({
      displayName: "Work",
      accentColor: "#123456",
      showBadge: true,
    });
    expect(options[2]?.harnessBadge).toEqual(options[1]?.harnessBadge);
    expect(
      buildModelOptions(
        { ...config, harnesses: config.harnesses.slice(0, 1) },
        null,
        undefined,
        null,
      )[0]?.harnessBadge?.showBadge,
    ).toBe(false);
  });

  it("only badges ACP accounts that share the same agent", () => {
    const config = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        harnessInstances: {
          acp_one: { driver: "acpRegistry", enabled: true, config: { agentId: "one" } },
          acp_two: { driver: "acpRegistry", enabled: true, config: { agentId: "two" } },
        },
      },
      harnesses: ["acp_one", "acp_two"].map((instanceId) => ({
        instanceId,
        driver: "acpRegistry",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test", name: "Test", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    expect(
      buildModelOptions(config, null, undefined, null).map(
        (option) => option.harnessBadge?.showBadge,
      ),
    ).toEqual([false, false]);
    const shared = {
      ...config,
      settings: {
        ...config.settings,
        harnessInstances: {
          ...config.settings.harnessInstances,
          acp_two: config.settings.harnessInstances[HarnessInstanceId.make("acp_one")]!,
        },
      },
    };
    expect(
      buildModelOptions(shared, null, undefined, null).map(
        (option) => option.harnessBadge?.showBadge,
      ),
    ).toEqual([true, true]);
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

  describe("Antigravity selections", () => {
    const selection = {
      instanceId: HarnessInstanceId.make("google_work"),
      model: "gemini-3.1-pro-high",
      options: [{ id: "native-option", value: "saved/opaque-choice" }],
    };
    const model = {
      slug: selection.model,
      name: "Gemini 3.1 Pro High",
      provider: "Google",
      isCustom: false,
      isDefault: true,
      isLegacy: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "native-option",
            label: "Native option",
            type: "select",
            options: [{ id: "current/default", label: "Default", isDefault: true }],
            currentValue: "current/default",
          },
        ],
      },
    };
    const config = {
      harnesses: [
        {
          instanceId: selection.instanceId,
          driver: "antigravity",
          displayName: "Google Work",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [model],
        },
      ],
    } as unknown as ServerConfig;

    it.each([
      ["disabled", { enabled: false }],
      ["signed out", { auth: { status: "unauthenticated" } }],
    ] as const)("keeps a %s provider's selection and known model details", (_state, update) => {
      const unavailableConfig = {
        ...config,
        harnesses: config.harnesses.map((harness) => ({ ...harness, ...update })),
      };

      expect(resolveSelectableModelSelection(unavailableConfig, selection, null)).toBe(selection);
      expect(resolveDefaultableModelSelection(unavailableConfig, selection, null)).toBe(selection);
      expect(isModelSelectionUnavailable(unavailableConfig, selection, null)).toBe(true);
      expect(buildModelOptions(unavailableConfig, null, undefined, null)).toEqual([]);
      const [option] = buildModelOptions(unavailableConfig, selection, undefined, null);
      expect(option).toMatchObject({
        key: `google_work:${selection.model}`,
        label: model.name,
        subtitle: "Google",
        harnessKey: "google_work",
        harnessLabel: "Google Work",
        harnessDriver: "antigravity",
        isDefault: false,
        isLegacy: true,
        isUnavailable: true,
        capabilities: model.capabilities,
      });
      expect(option?.selection).toBe(selection);
    });

    it("keeps an exact selection when its model leaves and returns to the catalog", () => {
      const changedConfig = {
        ...config,
        harnesses: config.harnesses.map((harness) => ({
          ...harness,
          models: harness.models.map((model) => ({ ...model, slug: "gemini-3.1-pro-low" })),
        })),
      };

      expect(resolveDefaultableModelSelection(changedConfig, selection, null)).toBe(selection);
      expect(isModelSelectionUnavailable(changedConfig, selection, null)).toBe(true);
      const options = buildModelOptions(changedConfig, selection, undefined, null);
      const missing = options.find((option) => option.selection.model === selection.model);
      expect(missing).toMatchObject({
        label: selection.model,
        harnessLabel: "Google Work",
        harnessDriver: "antigravity",
        isUnavailable: true,
        capabilities: null,
      });
      expect(missing?.selection).toBe(selection);
      expect(
        resolveNewTaskModelSelection({
          draftSelection: null,
          projectDefaultSelection: resolveDefaultableModelSelection(changedConfig, selection, null),
          stickySelection: null,
          modelOptions: options,
        }),
      ).toBe(selection);

      const [restored] = buildModelOptions(config, selection, undefined, null);
      expect(isModelSelectionUnavailable(config, selection, null)).toBe(false);
      expect(restored?.isUnavailable).not.toBe(true);
      expect(restored?.selection).toBe(selection);
      expect(resolveDefaultableModelSelection(config, selection, null)).toBe(selection);
      expect(
        buildModelOptions(config, null, undefined, null)[0]?.selection.options,
      ).toBeUndefined();
    });

    it("uses configured instance metadata when provider status is missing", () => {
      const missingStatusConfig = {
        harnesses: [],
        settings: {
          harnessInstances: {
            [selection.instanceId]: { driver: "antigravity", displayName: "Google Work" },
          },
        },
      } as unknown as ServerConfig;

      expect(resolveDefaultableModelSelection(missingStatusConfig, selection, null)).toBe(
        selection,
      );
      expect(isModelSelectionUnavailable(missingStatusConfig, selection, null)).toBe(true);
      expect(buildModelOptions(missingStatusConfig, selection, undefined, null)).toMatchObject([
        {
          harnessDriver: "antigravity",
          harnessLabel: "Google Work",
          isUnavailable: true,
          selection,
        },
      ]);
    });

    it("keeps offline selections without assuming that an unknown instance is Antigravity", () => {
      const unknownConfig = { ...config, harnesses: [] };

      expect(resolveDefaultableModelSelection(null, selection, null)).toBe(selection);
      expect(isModelSelectionUnavailable(null, selection, null)).toBe(false);
      expect(buildModelOptions(null, selection, undefined, null)[0]?.selection).toBe(selection);
      expect(buildModelOptions(null, selection, undefined, null)[0]?.isUnavailable).not.toBe(true);
      expect(isModelSelectionUnavailable(unknownConfig, selection, null)).toBe(false);
      expect(resolveSelectableModelSelection(unknownConfig, selection, null)).toBeNull();
    });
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

    it("hides a machine-disabled instance for a project with no override, even though another project's keep-alive left it running", () => {
      const otherProjectId = ProjectId.make("project-b");
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        harnessInstances: {
          [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: false },
        },
        projectSettingsOverrides: {
          [otherProjectId]: { harnessInstances: { [instanceId]: { enabled: true } } },
        },
      };

      expect(buildModelOptions(configWith(settings), null, undefined, projectId)).toEqual([]);
    });

    it("refuses to send an instance the project merely inherits as disabled, not just an explicit override", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        harnessInstances: {
          [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: false },
        },
      };
      const selection = { instanceId, model: "model-a" };

      expect(isModelSelectionUnavailable(configWith(settings), selection, projectId)).toBe(true);
      expect(
        describeUnavailableModelSelection(configWith(settings), selection, projectId).title,
      ).toBe("Model turned off for this project");
      expect(isModelSelectionUnavailable(configWith(settings), selection, null)).toBe(true);
    });

    it("marks a project-disabled instance's fallback selection unavailable instead of reviving it", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        harnessInstances: {
          [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: true },
        },
        projectSettingsOverrides: {
          [projectId]: { harnessInstances: { [instanceId]: { enabled: false } } },
        },
      };
      const fallback = { instanceId, model: "model-a" };

      const options = buildModelOptions(configWith(settings), fallback, undefined, projectId);

      expect(options).toHaveLength(1);
      expect(options[0]).toMatchObject({ selection: fallback, isUnavailable: true });
    });

    it("rejects a project-disabled antigravity instance's selection instead of keeping it", () => {
      const antigravityInstanceId = HarnessInstanceId.make("antigravity_work");
      const config = {
        harnesses: [
          {
            instanceId: antigravityInstanceId,
            driver: "antigravity",
            displayName: "Antigravity Work",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            availability: "available",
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
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          harnessInstances: {
            [antigravityInstanceId]: {
              driver: HarnessDriverKind.make("antigravity"),
              enabled: true,
            },
          },
          projectSettingsOverrides: {
            [projectId]: { harnessInstances: { [antigravityInstanceId]: { enabled: false } } },
          },
        },
      } as unknown as ServerConfig;
      const selection = { instanceId: antigravityInstanceId, model: "model-a" };

      expect(resolveSelectableModelSelection(config, selection, projectId)).toBeNull();
      expect(resolveSelectableModelSelection(config, selection, null)).toBe(selection);
      expect(
        resolveSelectableModelSelection({ ...config, harnesses: [] }, selection, projectId),
      ).toBeNull();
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

  it("exposes hidden built-ins for management without offering custom visibility controls", () => {
    const options = buildModelOptions(
      config,
      { instanceId: harness, model: "hidden" },
      harness,
      null,
      true,
    );
    expect(options.map((option) => option.selection.model)).toEqual([
      "second",
      "first",
      "hidden",
      "custom",
    ]);
    expect(options.find((option) => option.selection.model === "hidden")).toMatchObject({
      isHidden: true,
      canHide: true,
    });
    expect(options.find((option) => option.selection.model === "custom")).toMatchObject({
      isHidden: false,
      canHide: false,
    });
  });

  it.each(["hidden", "missing"])("does not resurrect the hidden fallback %s", (model) => {
    expect(
      buildModelOptions(config, { instanceId: harness, model }, harness, null).map(
        (option) => option.selection.model,
      ),
    ).toEqual(["second", "first", "custom"]);
  });

  // regression: #16816 sync model favorites and visibility across clients
  it("keeps custom models visible and restores built-in models when the server clears hidden models", () => {
    expect(
      buildModelOptions(config, { instanceId: harness, model: "custom" }, harness, null).map(
        (option) => option.selection.model,
      ),
    ).toContain("custom");
    const cleared = { ...config, settings: { ...config.settings, harnessModelPreferences: {} } };
    expect(
      buildModelOptions(cleared, null, harness, null).map((option) => option.selection.model),
    ).toEqual(["hidden", "first", "second", "custom"]);
  });

  it("offers the fallback on an instance named constructor without model preferences", () => {
    const instanceId = HarnessInstanceId.make("constructor");
    const named = {
      ...config,
      settings: {
        ...config.settings,
        harnessInstances: {
          [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: true },
        },
      },
      harnesses: [{ ...config.harnesses[0], instanceId }],
    } as unknown as ServerConfig;
    expect(
      buildModelOptions(named, { instanceId, model: "fallback" }, instanceId, null).map(
        (option) => option.selection.model,
      ),
    ).toContain("fallback");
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
