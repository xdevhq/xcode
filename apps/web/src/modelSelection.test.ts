import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@xcode/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "@xcode/shared/model";
import { resolveProjectSettings } from "@xcode/shared/projectSettings";
import { deriveEffectiveComposerModelState } from "./composerDraftStore";
import { getComposerHarnessState } from "./components/chat/composerHarnessState";
import { resolveComposerHarnessSelection } from "./components/ChatView.logic";
import {
  deriveHarnessInstanceEntries,
  NO_HARNESS_MODEL_SELECTION,
  harnessInstanceEntriesFor,
} from "./harnessInstances";
import {
  defaultModelSelectionsAreMixed,
  getAppModelOptionsForInstance,
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionForInstance,
  resolveAppModelSelectionState,
  resolveEffectiveDefaultModelSelection,
} from "./modelSelection";

function harness(input: {
  harness?: HarnessDriverKind;
  instanceId: string;
  models?: ReadonlyArray<string>;
  supportsTextGeneration?: boolean;
}): ServerHarness {
  const driver =
    input.harness ??
    (input.instanceId.startsWith("claude_")
      ? HarnessDriverKind.make("claudeAgent")
      : HarnessDriverKind.make("codex"));
  return {
    instanceId: HarnessInstanceId.make(input.instanceId),
    driver,
    ...(input.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: input.supportsTextGeneration }),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: (input.models ?? []).map((slug) => ({
      slug,
      name: slug,
      provider: "test",
      isCustom: false,
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

function settingsWithHarnessInstances(): UnifiedSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    harnessInstances: {
      [HarnessInstanceId.make("claudeAgent")]: {
        driver: HarnessDriverKind.make("claudeAgent"),
        config: { customModels: [] },
      },
      [HarnessInstanceId.make("claude_openrouter")]: {
        driver: HarnessDriverKind.make("claudeAgent"),
        config: { customModels: ["openai/gpt-5.5"] },
      },
    },
  };
}

describe("scoped default model selections", () => {
  // regression: #27997 equal automatic defaults can resolve to different providers
  it("compares automatic defaults using each environment's models", () => {
    const codex = {
      projectId: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
      harnesses: [harness({ instanceId: "codex", models: ["gpt-6-astra"] })],
    };
    const claude = {
      projectId: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
      harnesses: [
        harness({
          instanceId: "claudeAgent",
          harness: HarnessDriverKind.make("claudeAgent"),
          models: ["claude-sonnet-4-6"],
        }),
      ],
    };

    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [codex, claude])).toBe(true);
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [claude, codex])).toBe(true);
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [codex, codex])).toBe(false);
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [claude])).toBe(false);
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [])).toBe(false);
    expect(
      defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [codex, { ...codex, harnesses: [] }]),
    ).toBe(true);
    expect(
      defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [
        codex,
        { ...codex, harnesses: [harness({ instanceId: "codex", models: ["gpt-6-sol"] })] },
      ]),
    ).toBe(true);

    const projectId = ProjectId.make("claude-only");
    const project = {
      projectId,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [projectId]: {
            harnessInstances: { [HarnessInstanceId.make("codex")]: { enabled: false } },
          },
        },
      },
      harnesses: [...codex.harnesses, ...claude.harnesses],
    };
    const remoteProject = { ...claude, projectId: ProjectId.make("remote-project") };
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [project, remoteProject])).toBe(
      false,
    );
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [remoteProject, project])).toBe(
      false,
    );
    expect(
      defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [
        project,
        { ...project, projectId: ProjectId.make("other-project") },
      ]),
    ).toBe(true);

    const configured = {
      projectId: null,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        harnessModelPreferences: {
          [HarnessInstanceId.make("codex")]: {
            hiddenModels: ["gpt-6-astra"],
            modelOrder: [],
          },
        },
      },
      harnesses: [harness({ instanceId: "codex", models: ["gpt-6-astra", "gpt-6-sol"] })],
    };
    const inherited = { ...configured, settings: DEFAULT_SERVER_SETTINGS };
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [configured, inherited])).toBe(
      true,
    );
    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [inherited, configured])).toBe(
      true,
    );
    const clientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      harnessModelPreferences: configured.settings.harnessModelPreferences,
    };
    expect(defaultModelSelectionsAreMixed(clientSettings, [configured, inherited])).toBe(false);
    expect(defaultModelSelectionsAreMixed(clientSettings, [inherited, configured])).toBe(false);
    expect(
      defaultModelSelectionsAreMixed(clientSettings, [
        { ...inherited, settings: { ...DEFAULT_SERVER_SETTINGS, harnessModelPreferences: {} } },
        inherited,
      ]),
    ).toBe(true);
  });

  it("keeps automatic, explicit, and different saved options distinct", () => {
    const harnesses = [harness({ instanceId: "codex", models: ["gpt-6-astra"] })];
    const selected = {
      projectId: null,
      harnesses,
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        defaultModelSelection: createModelSelection(HarnessInstanceId.make("codex"), "gpt-6-astra"),
      },
    };
    expect(
      defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [selected, { ...selected }]),
    ).toBe(false);
    expect(
      defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [
        selected,
        { projectId: null, harnesses, settings: DEFAULT_UNIFIED_SETTINGS },
      ]),
    ).toBe(true);
    expect(
      defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, [
        selected,
        {
          ...selected,
          settings: {
            ...selected.settings,
            defaultModelSelection: {
              ...selected.settings.defaultModelSelection,
              options: [{ id: "reasoningEffort", value: "xhigh" }],
            },
          },
        },
      ]),
    ).toBe(true);
  });
});

describe("instance-scoped model selection", () => {
  it("keeps custom models on the provider instance that declared them", () => {
    const harnesses = [
      harness({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      harness({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const entries = deriveHarnessInstanceEntries(harnesses);
    const stock = entries.find((entry) => entry.instanceId === "claudeAgent")!;
    const openrouter = entries.find((entry) => entry.instanceId === "claude_openrouter")!;

    expect(
      getAppModelOptionsForInstance(settingsWithHarnessInstances(), stock).map(
        (option) => option.slug,
      ),
    ).not.toContain("openai/gpt-5.5");
    expect(
      getAppModelOptionsForInstance(settingsWithHarnessInstances(), openrouter).map(
        (option) => option.slug,
      ),
    ).toContain("openai/gpt-5.5");
  });

  it("preserves a custom slug that collides with a provider alias", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claude_openrouter",
        models: ["claude-opus-4-8"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithHarnessInstances(),
      harnessInstances: {
        ...settingsWithHarnessInstances().harnessInstances,
        [HarnessInstanceId.make("claude_openrouter")]: {
          driver: HarnessDriverKind.make("claudeAgent"),
          config: { customModels: ["opus"] },
        },
      },
    };
    const openrouter = deriveHarnessInstanceEntries(harnesses)[0]!;

    expect(
      getAppModelOptionsForInstance(settings, openrouter).map((option) => option.slug),
    ).toEqual(["claude-opus-4-8", "opus"]);
    expect(
      resolveAppModelSelectionForInstance(
        HarnessInstanceId.make("claude_openrouter"),
        settings,
        harnesses,
        "opus",
      ),
    ).toBe("opus");
  });

  it("offers and resolves every saved custom model, past the first 32", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claude_openrouter",
      }),
    ];
    const customModels = Array.from({ length: 40 }, (_, index) => `proxy/model-${index + 1}`);
    const settings: UnifiedSettings = {
      ...settingsWithHarnessInstances(),
      harnessInstances: {
        ...settingsWithHarnessInstances().harnessInstances,
        [HarnessInstanceId.make("claude_openrouter")]: {
          driver: HarnessDriverKind.make("claudeAgent"),
          config: { customModels },
        },
      },
    };
    const openrouter = deriveHarnessInstanceEntries(harnesses)[0]!;

    expect(
      getAppModelOptionsForInstance(settings, openrouter).map((option) => option.slug),
    ).toEqual(customModels);
    expect(
      resolveAppModelSelectionForInstance(
        HarnessInstanceId.make("claude_openrouter"),
        settings,
        harnesses,
        "proxy/model-40",
      ),
    ).toBe("proxy/model-40");
  });

  it("drops server-reported custom rows that are no longer in settings", () => {
    const baseHarness = harness({
      instanceId: "claude_openrouter",
      models: ["claude-sonnet-4-6"],
    });
    const harnesses = [
      {
        ...baseHarness,
        models: [
          ...baseHarness.models,
          {
            slug: "removed/custom",
            name: "removed/custom",
            provider: "test",
            isCustom: true,
            capabilities: {},
          },
        ],
      },
    ];
    const openrouter = deriveHarnessInstanceEntries(harnesses)[0]!;

    expect(
      getAppModelOptionsForInstance(settingsWithHarnessInstances(), openrouter).map(
        (option) => option.slug,
      ),
    ).toEqual(["claude-sonnet-4-6", "openai/gpt-5.5"]);
  });

  it("falls back when the selected model is hidden", () => {
    const harnesses = [
      harness({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithHarnessInstances(),
      harnessModelPreferences: {
        [HarnessInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };

    expect(
      resolveAppModelSelectionForInstance(
        HarnessInstanceId.make("claudeAgent"),
        settings,
        harnesses,
        "claude-opus-4-6",
      ),
    ).toBe("claude-sonnet-4-6");
    expect(
      resolveAppModelSelectionForInstance(
        HarnessInstanceId.make("claudeAgent"),
        settings,
        harnesses,
        "claude-opus-4-6",
        { preserveUnavailableSelection: true },
      ),
    ).toBe("claude-sonnet-4-6");
  });

  it("falls back instead of resolving a custom slug against the wrong instance", () => {
    const harnesses = [
      harness({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      harness({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];

    expect(
      resolveAppModelSelectionForInstance(
        HarnessInstanceId.make("claudeAgent"),
        settingsWithHarnessInstances(),
        harnesses,
        "openai/gpt-5.5",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  describe.each([
    {
      driverName: "pi",
      availableModel: "default",
      missingModel: "anthropic/claude-sonnet-4",
    },
    {
      driverName: "acpRegistry",
      availableModel: "default",
      missingModel: "gateway/chosen-model",
    },
    {
      driverName: "opencode",
      availableModel: "opencode/big-pickle",
      missingModel: "opencode/kimi-k3",
    },
    {
      driverName: "antigravity",
      availableModel: "gemini-3.1-pro",
      missingModel: "gemini-3.1-pro-high",
    },
    {
      driverName: "cursor",
      availableModel: "auto-smart",
      missingModel: "claude-opus-5-5",
    },
  ])("$driverName catalog gaps", ({ driverName, availableModel, missingModel }) => {
    it("preserves a selected model when a catalog refresh no longer contains it", () => {
      const harnesses = [
        harness({
          harness: HarnessDriverKind.make(driverName),
          instanceId: driverName,
          models: [availableModel],
        }),
      ];

      expect(
        resolveAppModelSelectionForInstance(
          HarnessInstanceId.make(driverName),
          settingsWithHarnessInstances(),
          harnesses,
          missingModel,
          { preserveUnavailableSelection: true },
        ),
      ).toBe(missingModel);
      expect(
        resolveAppModelSelectionForInstance(
          HarnessInstanceId.make(driverName),
          settingsWithHarnessInstances(),
          harnesses,
          missingModel,
        ),
      ).toBe(availableModel);
    });

    it("adds the selected missing model as an unavailable option", () => {
      const harnesses = [
        harness({
          harness: HarnessDriverKind.make(driverName),
          instanceId: driverName,
          models: [availableModel],
        }),
      ];
      const entry = deriveHarnessInstanceEntries(harnesses)[0]!;

      expect(
        getAppModelOptionsForInstance(settingsWithHarnessInstances(), entry, missingModel),
      ).toEqual([
        expect.objectContaining({ slug: availableModel }),
        expect.objectContaining({
          slug: missingModel,
          name: missingModel,
          isUnavailable: true,
        }),
      ]);
    });

    it("does not resurrect a hidden model when the raw catalog omits it", () => {
      const instanceId = HarnessInstanceId.make(driverName);
      const driver = HarnessDriverKind.make(driverName);
      const settings: UnifiedSettings = {
        ...settingsWithHarnessInstances(),
        harnessModelPreferences: {
          [instanceId]: {
            hiddenModels: [missingModel],
            modelOrder: [],
          },
        },
      };
      const harnesses = [harness({ harness: driver, instanceId, models: [] })];
      const entry = deriveHarnessInstanceEntries(harnesses)[0]!;

      expect(getAppModelOptionsForInstance(settings, entry, missingModel)).toEqual([]);
      expect(
        resolveAppModelSelectionForInstance(instanceId, settings, harnesses, missingModel, {
          preserveUnavailableSelection: true,
        }),
      ).toBeNull();
    });
  });

  it("keeps an unavailable selection on an instance named constructor without model preferences", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("opencode"),
        instanceId: "constructor",
        models: [],
      }),
    ];
    const entry = deriveHarnessInstanceEntries(harnesses)[0]!;
    expect(
      getAppModelOptionsForInstance(settingsWithHarnessInstances(), entry, "opencode/kimi-k3"),
    ).toEqual([expect.objectContaining({ slug: "opencode/kimi-k3", isUnavailable: true })]);
  });

  it("falls back from an explicit draft with a missing model on a static catalog", () => {
    const instanceId = HarnessInstanceId.make("claudeAgent");
    const driver = HarnessDriverKind.make("claudeAgent");
    const harnesses = [harness({ harness: driver, instanceId, models: ["claude-opus-5-5"] })];
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeHarness: instanceId,
        modelSelectionByHarness: {
          [instanceId]: createModelSelection(instanceId, "claude-missing", [
            { id: "effort", value: "max" },
          ]),
        },
      },
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: null,
      projectModelSelection: null,
      settings: settingsWithHarnessInstances(),
    });
    const dispatch = getComposerHarnessState({
      harness: driver,
      model: state.selectedModel,
      models: harnesses[0]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });

    expect(state.selectedModel).toBe("claude-opus-5-5");
    expect(dispatch.modelOptionsForDispatch).toBeUndefined();
  });

  it("sends a Cursor thread's stored model and options when the catalog lacks them", () => {
    const instanceId = HarnessInstanceId.make("cursor");
    const driver = HarnessDriverKind.make("cursor");
    const stored = createModelSelection(instanceId, "claude-opus-5-5", [
      { id: "effort", value: "medium" },
    ]);
    const harnesses = [harness({ harness: driver, instanceId, models: ["auto-smart"] })];
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: null,
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: stored,
      projectModelSelection: null,
      settings: settingsWithHarnessInstances(),
    });
    const dispatch = getComposerHarnessState({
      harness: driver,
      model: state.selectedModel,
      models: harnesses[0]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });

    expect(
      createModelSelection(instanceId, state.selectedModel, dispatch.modelOptionsForDispatch),
    ).toEqual(stored);
  });

  it("keeps a Codex thread's stored model when a catalog refresh omits it", () => {
    const instanceId = HarnessInstanceId.make("codex");
    const driver = HarnessDriverKind.make("codex");
    const stored = createModelSelection(instanceId, "gpt-6.2-sol", [
      { id: "effort", value: "high" },
    ]);
    const codex = harness({ harness: driver, instanceId, models: ["gpt-6-astra"] });
    const harnesses = [
      { ...codex, models: codex.models.map((model) => ({ ...model, isDefault: true })) },
    ];
    const state = deriveEffectiveComposerModelState({
      threadStarted: true,
      draft: null,
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: stored,
      projectModelSelection: null,
      settings: settingsWithHarnessInstances(),
    });

    expect(state.selectedModel).toBe("gpt-6.2-sol");
  });

  it("preserves an explicit draft OpenCode selection while the catalog is empty", () => {
    const instanceId = HarnessInstanceId.make("opencode_work");
    const driver = HarnessDriverKind.make("opencode");
    const draftSelection = createModelSelection(instanceId, "openrouter/kimi-k3", [
      { id: "variant", value: "max" },
      { id: "agent", value: "build" },
    ]);
    const harnesses = [harness({ harness: driver, instanceId, models: [] })];
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeHarness: instanceId,
        modelSelectionByHarness: { [instanceId]: draftSelection },
      },
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: null,
      projectModelSelection: null,
      settings: settingsWithHarnessInstances(),
    });

    expect(state.selectedModel).toBe("openrouter/kimi-k3");
    expect(state.modelOptions?.[instanceId]).toEqual(draftSelection.options);
  });

  it("preserves the Antigravity model in drafts and existing threads after sign-out", () => {
    const instanceId = HarnessInstanceId.make("antigravity_work");
    const driver = HarnessDriverKind.make("antigravity");
    const saved = createModelSelection(instanceId, "gemini-3.1-pro-high");
    const harnesses = [
      {
        ...harness({ harness: driver, instanceId, models: [] }),
        status: "error" as const,
        auth: { status: "unauthenticated" as const },
      },
    ];
    for (const draft of [
      null,
      { activeHarness: instanceId, modelSelectionByHarness: { [instanceId]: saved } },
    ]) {
      const state = deriveEffectiveComposerModelState({
        threadStarted: false,
        draft,
        harnesses,
        selectedHarness: driver,
        selectedInstanceId: instanceId,
        threadModelSelection: saved,
        projectModelSelection: null,
        settings: settingsWithHarnessInstances(),
      });
      expect(state.selectedModel).toBe(saved.model);
    }
  });

  it("does not borrow a default model while a new Antigravity account has no catalog", () => {
    const driver = HarnessDriverKind.make("antigravity");
    const instanceId = HarnessInstanceId.make("antigravity_work");
    const harnesses = [
      harness({ instanceId: "codex", models: ["gpt-5.6-sol"] }),
      harness({ harness: driver, instanceId: "antigravity", models: ["gemini-other-account"] }),
      harness({ harness: driver, instanceId, models: [] }),
    ];

    const otherAccountId = HarnessInstanceId.make("antigravity");
    for (const draft of [
      null,
      {
        activeHarness: instanceId,
        modelSelectionByHarness: {
          [otherAccountId]: createModelSelection(otherAccountId, "gemini-other-account"),
        },
      },
    ]) {
      const state = deriveEffectiveComposerModelState({
        threadStarted: false,
        draft,
        harnesses,
        selectedHarness: driver,
        selectedInstanceId: instanceId,
        threadModelSelection: null,
        projectModelSelection: createModelSelection(HarnessInstanceId.make("codex"), "gpt-5.6-sol"),
        settings: settingsWithHarnessInstances(),
      });
      expect(state.selectedModel).toBe("");
    }
  });

  it("offers only account catalog models for Antigravity despite custom model settings", () => {
    const driver = HarnessDriverKind.make("antigravity");
    const customId = HarnessInstanceId.make("antigravity_work");
    const nativeModel = "gemini-3.1-pro";
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [HarnessInstanceId.make("antigravity")]: {
          driver,
          config: { customModels: ["api-only-model"] },
        },
        [customId]: { driver, config: { customModels: ["unknown-model"] } },
      },
    };
    const entries = deriveHarnessInstanceEntries([
      harness({ harness: driver, instanceId: "antigravity", models: [nativeModel] }),
      harness({ harness: driver, instanceId: customId, models: [nativeModel] }),
    ]);

    for (const entry of entries) {
      expect(getAppModelOptionsForInstance(settings, entry).map((model) => model.slug)).toEqual([
        nativeModel,
      ]);
    }
  });

  it.each([
    { driver: "antigravity", marker: ANTIGRAVITY_DEFAULT_MODEL, nativeModel: "gemini-3.1-pro" },
    { driver: "acpRegistry", marker: "default", nativeModel: "agent-model" },
  ])(
    "resolves the $driver default marker without creating an unavailable model",
    ({ driver, marker, nativeModel }) => {
      const instanceId = HarnessInstanceId.make(`${driver}_work`);
      const base = harness({
        harness: HarnessDriverKind.make(driver),
        instanceId,
        models: [nativeModel],
      });
      const liveHarness = {
        ...base,
        models: base.models.map((model) => ({
          ...model,
          isDefault: true,
          ...(driver === "antigravity" ? { aliases: [marker] } : {}),
        })),
      };
      const settings = settingsWithHarnessInstances();

      expect(
        getAppModelOptionsForInstance(
          settings,
          deriveHarnessInstanceEntries([liveHarness])[0]!,
          marker,
        ).map((model) => model.slug),
      ).toEqual([nativeModel]);
      expect(
        resolveAppModelSelectionForInstance(instanceId, settings, [liveHarness], marker, {
          preserveUnavailableSelection: true,
        }),
      ).toBe(nativeModel);

      const hiddenSettings: UnifiedSettings = {
        ...settings,
        harnessModelPreferences: {
          [instanceId]: { hiddenModels: [nativeModel], modelOrder: [] },
        },
      };
      expect(
        resolveAppModelSelectionForInstance(instanceId, hiddenSettings, [liveHarness], marker, {
          preserveUnavailableSelection: true,
        }),
      ).toBeNull();
      expect(
        getAppModelOptionsForInstance(
          settings,
          deriveHarnessInstanceEntries([{ ...base, models: [] }])[0]!,
          marker,
        ),
      ).toEqual([]);
    },
  );

  it("preserves saved options through dispatch when the model is absent from the catalog", () => {
    const instanceId = HarnessInstanceId.make("opencode");
    const driver = HarnessDriverKind.make("opencode");
    const harnesses = [harness({ harness: driver, instanceId, models: ["opencode/big-pickle"] })];
    const saved = createModelSelection(instanceId, "opencode/kimi-k3", [
      { id: "variant", value: "max" },
      { id: "agent", value: "build" },
    ]);
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: null,
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: saved,
      projectModelSelection: null,
      settings: settingsWithHarnessInstances(),
    });
    const dispatch = getComposerHarnessState({
      harness: driver,
      model: state.selectedModel,
      models: harnesses[0]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });

    expect(
      createModelSelection(instanceId, state.selectedModel, dispatch.modelOptionsForDispatch),
    ).toEqual(saved);
  });

  describe("composer model option precedence", () => {
    const instanceId = HarnessInstanceId.make("claudeAgent");
    const driver = HarnessDriverKind.make("claudeAgent");
    const base = harness({ harness: driver, instanceId, models: ["claude-opus-5-5"] });
    const harnesses = [
      {
        ...base,
        models: base.models.map((model) => ({
          ...model,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select" as const,
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "medium",
              },
            ],
          },
        })),
      },
    ];
    const settingsDefault = createModelSelection(instanceId, "claude-opus-5-5", [
      { id: "effort", value: "high" },
    ]);
    const dispatchedSelection = (
      threadModelSelection: ReturnType<typeof createModelSelection> | null,
    ) => {
      const state = deriveEffectiveComposerModelState({
        threadStarted: false,
        draft: null,
        harnesses,
        selectedHarness: driver,
        selectedInstanceId: instanceId,
        threadModelSelection,
        projectModelSelection: settingsDefault,
        settings: settingsWithHarnessInstances(),
      });
      const dispatch = getComposerHarnessState({
        harness: driver,
        model: state.selectedModel,
        models: harnesses[0]!.models,
        modelOptions: state.modelOptions?.[instanceId],
      });
      return createModelSelection(
        instanceId,
        state.selectedModel,
        dispatch.modelOptionsForDispatch,
      );
    };

    it("does not inherit settings options for an optionless existing thread", () => {
      const threadSelection = createModelSelection(instanceId, "claude-opus-5-5");
      expect(dispatchedSelection(threadSelection)).toEqual(threadSelection);
    });

    it("keeps the options it was saved with", () => {
      const threadSelection = createModelSelection(instanceId, "claude-opus-5-5", [
        { id: "effort", value: "medium" },
      ]);
      expect(dispatchedSelection(threadSelection)).toEqual(threadSelection);
    });

    it("leaves the settings default's options in place before a thread exists", () => {
      expect(dispatchedSelection(null)).toEqual(settingsDefault);
    });
  });

  it("keeps a custom-instance draft model while dropping unsupported options", () => {
    const instanceId = HarnessInstanceId.make("claude_openrouter");
    const driver = HarnessDriverKind.make("claudeAgent");
    const harnesses = [
      harness({ harness: driver, instanceId: "claudeAgent", models: ["claude-opus-5"] }),
      harness({ harness: driver, instanceId, models: ["claude-opus-5"] }),
    ];
    const threadSelection = createModelSelection(instanceId, "claude-opus-5", [
      { id: "effort", value: "high" },
    ]);
    const draftSelection = createModelSelection(instanceId, "openai/gpt-5.5", [
      { id: "effort", value: "max" },
    ]);
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeHarness: instanceId,
        modelSelectionByHarness: { [instanceId]: draftSelection },
      },
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: threadSelection,
      projectModelSelection: null,
      settings: settingsWithHarnessInstances(),
    });
    const dispatch = getComposerHarnessState({
      harness: driver,
      model: state.selectedModel,
      models: harnesses[1]!.models,
      modelOptions: state.modelOptions?.[instanceId],
    });

    expect(
      createModelSelection(instanceId, state.selectedModel, dispatch.modelOptionsForDispatch),
    ).toEqual(createModelSelection(instanceId, "openai/gpt-5.5"));
  });

  it("keeps a thread's stored options while the draft holds options for another provider", () => {
    const codex = HarnessInstanceId.make("codex");
    const claude = HarnessInstanceId.make("claudeAgent");
    const harnesses = [
      harness({ instanceId: "codex", models: ["gpt-5.5", "gpt-5.4"] }),
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: ["claude-opus-5-5"],
      }),
    ];
    const stored = createModelSelection(codex, "gpt-5.5", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const claudePick = createModelSelection(claude, "claude-opus-5-5", [
      { id: "effort", value: "max" },
    ]);
    const optionsFor = (
      draftSelections: Record<string, ReturnType<typeof createModelSelection>>,
      threadModelSelection = stored,
    ) =>
      deriveEffectiveComposerModelState({
        threadStarted: true,
        draft: {
          activeHarness: codex,
          modelSelectionByHarness: draftSelections,
          modelSelectionExplicit: true,
        },
        harnesses,
        selectedHarness: HarnessDriverKind.make("codex"),
        selectedInstanceId: codex,
        requestedInstanceId: claude,
        threadModelSelection,
        projectModelSelection: null,
        settings: DEFAULT_UNIFIED_SETTINGS,
      }).modelOptions;

    expect(
      optionsFor({ [claude]: claudePick, [codex]: createModelSelection(codex, "gpt-5.5") }),
    ).toEqual({ [claude]: claudePick.options, [codex]: stored.options });
    // Claude turned off after an unsent pick: the composer is back on the thread's instance.
    expect(optionsFor({ [claude]: claudePick })?.[codex]).toEqual(stored.options);
    const fastOff = createModelSelection(codex, "gpt-5.5", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: false },
    ]);
    expect(optionsFor({ [claude]: claudePick, [codex]: fastOff })?.[codex]).toEqual(
      fastOff.options,
    );
    // A stored alias of the shown model still counts as that model.
    const storedAlias = createModelSelection(codex, "gpt-5-codex", stored.options);
    expect(optionsFor({ [claude]: claudePick }, storedAlias)?.[codex]).toEqual(stored.options);
    const storedOtherModel = createModelSelection(codex, "gpt-5.4", stored.options);
    expect(
      optionsFor(
        { [claude]: claudePick, [codex]: createModelSelection(codex, "gpt-5.5") },
        storedOtherModel,
      )?.[codex],
    ).toBeUndefined();
  });

  it("keeps the default instance's draft model off a custom instance of the same driver", () => {
    const driver = HarnessDriverKind.make("opencode");
    const defaultInstanceId = HarnessInstanceId.make("opencode");
    const kimiInstanceId = HarnessInstanceId.make("kimi_api");
    const kimiModel = "kimi-code-plan-global/k3.1-pro";
    const harnesses = [
      harness({
        harness: driver,
        instanceId: defaultInstanceId,
        models: ["opencode-go/kimi-k3.1-pro"],
      }),
      harness({ harness: driver, instanceId: kimiInstanceId, models: [kimiModel] }),
    ];
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: {
        activeHarness: kimiInstanceId,
        modelSelectionByHarness: {
          [defaultInstanceId]: createModelSelection(defaultInstanceId, "opencode-go/kimi-k3.1-pro"),
        },
      },
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: kimiInstanceId,
      threadModelSelection: null,
      projectModelSelection: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    });

    expect(state.selectedModel).toBe(kimiModel);
  });

  it("self-heals a persisted selection pointing at a text-generation-incapable instance", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("acpRegistry"),
        instanceId: "acp_gemini",
        models: ["default"],
        supportsTextGeneration: false,
      }),
      harness({
        instanceId: "codex",
        models: ["gpt-5.6-luna"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithHarnessInstances(),
      textGenerationModelSelection: {
        instanceId: HarnessInstanceId.make("acp_gemini"),
        model: "default",
      },
    };

    expect(resolveAppModelSelectionState(settings, harnesses).instanceId).toBe(
      HarnessInstanceId.make("codex"),
    );
  });
  it("falls back to the text generation default, not the chat default, for a removed model", () => {
    const codex = harness({ instanceId: "codex", models: ["gpt-6-astra", "gpt-6-luna"] });
    const harnesses = [
      { ...codex, models: codex.models.map((m, i) => (i === 0 ? { ...m, isDefault: true } : m)) },
    ];
    const settings: UnifiedSettings = {
      ...settingsWithHarnessInstances(),
      textGenerationModelSelection: createModelSelection(
        HarnessInstanceId.make("codex"),
        "gpt-5.6-luna",
      ),
    };

    expect(resolveAppModelSelectionState(settings, harnesses).model).toBe(
      DEFAULT_TEXT_GENERATION_MODEL,
    );
  });

  it("does not select a provider that cannot generate system text", () => {
    const instanceId = HarnessInstanceId.make("antigravity");
    const unsupported = {
      ...harness({
        harness: HarnessDriverKind.make("antigravity"),
        instanceId,
        models: ["gemini-3.1-pro"],
      }),
      supportsTextGeneration: false,
    };
    const supported = harness({ instanceId: "codex", models: ["gpt-5.6-sol"] });
    const settings = {
      ...settingsWithHarnessInstances(),
      textGenerationModelSelection: createModelSelection(instanceId, "gemini-3.1-pro"),
    };

    expect(resolveAppModelSelectionState(settings, [unsupported, supported])).toEqual(
      createModelSelection(supported.instanceId, "gpt-5.6-sol"),
    );
    expect(resolveAppModelSelectionState(settings, [unsupported])).toEqual(
      NO_HARNESS_MODEL_SELECTION,
    );
  });

  it("excludes customized extension models while preserving unknown custom and thread models", () => {
    const pi = harness({
      harness: HarnessDriverKind.make("pi"),
      instanceId: "pi",
      models: ["default", "demo/demo-model"],
    });
    const harnesses = [
      {
        ...pi,
        models: pi.models.map((model) =>
          model.slug === "demo/demo-model" ? { ...model, supportsTextGeneration: false } : model,
        ),
      },
    ];
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [pi.instanceId]: {
          driver: HarnessDriverKind.make("pi"),
          config: {
            customModels: [
              { slug: "demo/demo-model", name: "My extension model" },
              { slug: "unknown/model", name: "My custom model" },
            ],
          },
        },
      },
      textGenerationModelSelection: createModelSelection(pi.instanceId, "demo/demo-model"),
    };
    const supported = harnesses.filter((harness) => harness.supportsTextGeneration !== false);
    expect(
      getTextGenerationModelOptionsByInstance(settings, supported, pi.instanceId, "demo/demo-model")
        .get(pi.instanceId)
        ?.map((option) => option.slug),
    ).toEqual(["default", "unknown/model"]);
    expect(resolveAppModelSelectionState(settings, supported)).toEqual(
      createModelSelection(pi.instanceId, "default"),
    );
    expect(
      resolveAppModelSelectionState(
        {
          ...settings,
          textGenerationModelSelection: createModelSelection(pi.instanceId, "unknown/model"),
        },
        supported,
      ).model,
    ).toBe("unknown/model");
    expect(
      getCustomModelOptionsByInstance(settings, harnesses)
        .get(pi.instanceId)
        ?.map((option) => option.slug),
    ).toEqual(["default", "demo/demo-model", "unknown/model"]);
  });
});

describe("resolveAppModelSelectionState in a project scope", () => {
  it("skips a provider the project turned off", () => {
    const projectId = ProjectId.make("project");
    const codex = HarnessInstanceId.make("codex");
    const lab = HarnessInstanceId.make("lab");
    // The registry's shape for a provider it could not start.
    const unavailableClaude: ServerHarness = {
      ...harness({ harness: HarnessDriverKind.make("claudeAgent"), instanceId: "claudeAgent" }),
      enabled: false,
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      availability: "unavailable",
    };
    const harnesses = [
      harness({ instanceId: "codex", models: ["gpt-6-luna"] }),
      unavailableClaude,
      harness({ instanceId: "lab", models: ["gpt-6-sol"] }),
    ];
    const environmentSettings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: { [lab]: { driver: HarnessDriverKind.make("codex"), enabled: true } },
      projectSettingsOverrides: {
        [projectId]: { harnessInstances: { [codex]: { enabled: false } } },
      },
      textGenerationModelSelection: createModelSelection(codex, "gpt-6-luna"),
    };
    // What Settings → Threads receives for the project scope.
    const settings = {
      ...environmentSettings,
      textGenerationModelSelection: resolveProjectSettings(environmentSettings, projectId).settings
        .textGenerationModelSelection,
    };

    expect(
      resolveAppModelSelectionState(
        settings,
        harnesses,
        harnessInstanceEntriesFor(harnesses, settings, projectId),
      ),
    ).toEqual(createModelSelection(lab, "gpt-6-sol"));
  });
});

describe("resolveAppModelSelectionState with the opencode plan agent", () => {
  const instanceId = HarnessInstanceId.make("opencode");
  const model = "opencode/gpt-5.4";
  const opencode: ServerHarness = {
    ...harness({ harness: HarnessDriverKind.make("opencode"), instanceId: "opencode" }),
    models: [
      {
        slug: model,
        name: model,
        provider: "test",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "agent",
              label: "Agent",
              type: "select",
              options: [
                { id: "build", label: "Build", isDefault: true },
                { id: "plan", label: "Plan" },
              ],
              currentValue: "build",
            },
          ],
        },
      },
    ],
  };
  const settings: UnifiedSettings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    textGenerationModelSelection: createModelSelection(instanceId, model, [
      { id: "agent", value: "plan" },
    ]),
  };

  it("keeps a stored plan agent this device did not pick", () => {
    expect(resolveAppModelSelectionState(settings, [opencode])).toEqual(
      createModelSelection(instanceId, model, [{ id: "agent", value: "plan" }]),
    );
  });
});

describe("default model settings and new-thread composer parity", () => {
  it.each([
    ["hidden", "claudeAgent", "claude-opus-5", "claude-opus-5-5", "medium"],
    ["visible", "claudeAgent", "claude-opus-5", "claude-opus-5", "max"],
    ["unavailable", "opencode", "openrouter/kimi-k3", "openrouter/kimi-k3", null],
  ] as const)(
    "resolves the %s default and its traits",
    (visibility, kind, model, expectedModel, effort) => {
      const driver = HarnessDriverKind.make(kind);
      const instanceId = HarnessInstanceId.make(`${kind}_work`);
      const snapshot = harness({ harness: driver, instanceId });
      const models: ServerHarness["models"] = ["claude-opus-5-5", "claude-opus-5"].map(
        (slug, index) => ({
          slug,
          name: slug,
          provider: "test",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: (index === 0 ? ["medium", "high"] : ["high", "max"]).map(
                  (id, optionIndex) => ({ id, label: id, isDefault: optionIndex === 0 }),
                ),
              },
            ],
          },
        }),
      );
      const harnesses = [{ ...snapshot, models }];
      const stored = createModelSelection(instanceId, model, [{ id: "effort", value: "max" }]);
      const settings: UnifiedSettings = {
        ...settingsWithHarnessInstances(),
        harnessModelPreferences: {
          [instanceId]: { hiddenModels: visibility === "hidden" ? [model] : [], modelOrder: [] },
        },
      };
      // ChatView builds the local draft with the project default as its thread selection.
      const composer = deriveEffectiveComposerModelState({
        threadStarted: false,
        draft: null,
        harnesses,
        selectedHarness: driver,
        selectedInstanceId: instanceId,
        threadModelSelection: stored,
        projectModelSelection: stored,
        settings,
      });
      const effective = resolveEffectiveDefaultModelSelection(settings, harnesses, stored);
      const traits = (model: string, modelOptions: typeof stored.options) =>
        getComposerHarnessState({
          harness: driver,
          model,
          models,
          modelOptions,
        });
      const composerTraits = traits(composer.selectedModel, composer.modelOptions?.[instanceId]);

      expect(composer.selectedModel).toBe(expectedModel);
      expect(traits(effective.model, effective.options)).toEqual(composerTraits);
      expect(effective).toEqual({ ...stored, model: composer.selectedModel });
      expect(composerTraits.promptEffort).toBe(effort);
    },
  );
});

describe("composer fallback to another instance of the same driver", () => {
  const claude = HarnessDriverKind.make("claudeAgent");
  const codex = HarnessDriverKind.make("codex");
  const disabled = HarnessInstanceId.make("claudeAgent");
  const fallback = HarnessInstanceId.make("claude_team");
  const effortModels: ServerHarness["models"] = [
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      provider: "test",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: ["medium", "high", "xhigh"].map((id) => ({
              id,
              label: id,
              isDefault: id === "medium",
            })),
          },
        ],
      },
    },
  ];
  const harnesses: ReadonlyArray<ServerHarness> = [
    {
      ...harness({ harness: claude, instanceId: disabled }),
      enabled: false,
      models: effortModels,
    },
    { ...harness({ harness: claude, instanceId: fallback }), models: effortModels },
  ];
  const picked = createModelSelection(disabled, "claude-opus-5-5", [
    { id: "effort", value: "xhigh" },
  ]);

  // The same steps useComposerHarnessModel takes, without the draft store.
  function composerFor(input: {
    readonly harnesses: ReadonlyArray<ServerHarness>;
    readonly draft?: Parameters<typeof deriveEffectiveComposerModelState>[0]["draft"];
    readonly threadModelSelection: ReturnType<typeof createModelSelection>;
    readonly customModels?: Partial<Record<string, ReadonlyArray<string>>>;
  }) {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: Object.fromEntries(
        input.harnesses.map((harness) => [
          harness.instanceId,
          {
            driver: harness.driver,
            enabled: harness.enabled,
            config: {
              customModels: (input.customModels?.[harness.instanceId] ?? []).map((slug) => ({
                slug,
                name: slug,
                capabilities: null,
              })),
            },
          },
        ]),
      ),
    };
    const selection = resolveComposerHarnessSelection({
      entries: harnessInstanceEntriesFor(input.harnesses, settings, null),
      candidateInstanceIds: [input.threadModelSelection.instanceId],
      lockedHarness: null,
      lockedInstanceId: undefined,
    });
    const selectedInstanceId = selection.selectedHarnessEntry!.instanceId;
    const selectedHarness = selection.selectedHarnessEntry!.driverKind;
    const state = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: input.draft ?? null,
      harnesses: input.harnesses,
      selectedHarness,
      selectedInstanceId,
      requestedInstanceId: selection.requestedInstanceId,
      threadModelSelection: input.threadModelSelection,
      projectModelSelection: null,
      settings,
    });
    const traits = getComposerHarnessState({
      harness: selectedHarness,
      model: state.selectedModel,
      models: selection.selectedHarnessEntry!.models,
      modelOptions: state.modelOptions?.[selectedInstanceId],
    });
    return { selectedInstanceId, state, traits };
  }

  it("keeps the requested instance's effort on the fallback instance", () => {
    const { selectedInstanceId, state, traits } = composerFor({
      harnesses,
      threadModelSelection: picked,
    });

    expect(selectedInstanceId).toBe(fallback);
    expect(state.selectedModel).toBe("claude-opus-5-5");
    expect(traits.promptEffort).toBe("xhigh");
    expect(
      createModelSelection(fallback, state.selectedModel, traits.modelOptionsForDispatch),
    ).toEqual(
      createModelSelection(fallback, "claude-opus-5-5", [{ id: "effort", value: "xhigh" }]),
    );
  });

  it("keeps options the fallback instance already has", () => {
    const { traits } = composerFor({
      harnesses,
      threadModelSelection: picked,
      draft: {
        activeHarness: disabled,
        modelSelectionByHarness: {
          [disabled]: picked,
          [fallback]: createModelSelection(fallback, "claude-opus-5-5", [
            { id: "effort", value: "high" },
          ]),
        },
      },
    });

    expect(traits.promptEffort).toBe("high");
  });

  it("does not carry options picked with another model", () => {
    // An optionless draft pick takes its options from the thread, which holds another model.
    const { state, traits } = composerFor({
      harnesses,
      threadModelSelection: createModelSelection(disabled, "claude-sonnet-4-6", [
        { id: "effort", value: "high" },
      ]),
      draft: {
        activeHarness: disabled,
        modelSelectionByHarness: { [disabled]: createModelSelection(disabled, "claude-opus-5-5") },
      },
    });

    expect(state.selectedModel).toBe("claude-opus-5-5");
    expect(traits.promptEffort).toBe("medium");
    expect(traits.modelOptionsForDispatch).toBeUndefined();
  });

  describe("with model aliases", () => {
    const reasoningModel = (
      slug: string,
      id: string,
      extra: Partial<ServerHarness["models"][number]> = {},
    ): ServerHarness["models"][number] => ({
      slug,
      name: slug,
      provider: "test",
      isCustom: false,
      ...extra,
      capabilities: {
        optionDescriptors: [
          {
            id,
            label: id,
            type: "select",
            options: ["medium", "high", "xhigh"].map((value) => ({
              id: value,
              label: value,
              isDefault: value === "medium",
            })),
          },
        ],
      },
    });

    it.each([
      ["5.4", "gpt-5.4"],
      ["gpt-5-codex", "gpt-5.4"],
      ["gpt-5.4", "5.4"],
    ])("keeps the effort from %s on fallback %s", (savedModel, fallbackModel) => {
      const disabledCodex = HarnessInstanceId.make("codex");
      const fallbackCodex = HarnessInstanceId.make("codex_team");
      const models = [reasoningModel(fallbackModel, "reasoningEffort")];
      const { selectedInstanceId, state, traits } = composerFor({
        harnesses: [
          { ...harness({ harness: codex, instanceId: disabledCodex }), enabled: false, models },
          { ...harness({ harness: codex, instanceId: fallbackCodex }), models },
        ],
        threadModelSelection: createModelSelection(disabledCodex, savedModel, [
          { id: "reasoningEffort", value: "xhigh" },
        ]),
      });

      expect(selectedInstanceId).toBe(fallbackCodex);
      expect(state.selectedModel).toBe(fallbackModel);
      expect(traits.promptEffort).toBe("xhigh");
    });

    it.each([
      {
        // A disabled Codex instance reports only its custom models.
        state: "disabled",
        requested: {
          enabled: false,
          models: [reasoningModel("5.4", "reasoningEffort", { isCustom: true })],
        },
      },
      {
        // An unavailable instance reports no models; its custom models are only in settings.
        state: "unavailable",
        requested: { enabled: false, availability: "unavailable" as const, models: [] },
      },
    ])(
      "does not alias-expand a custom model named 5.4 when the requested instance is $state",
      ({ requested }) => {
        const disabledCodex = HarnessInstanceId.make("codex");
        const { state, traits } = composerFor({
          harnesses: [
            { ...harness({ harness: codex, instanceId: disabledCodex }), ...requested },
            {
              ...harness({ harness: codex, instanceId: "codex_team" }),
              models: [reasoningModel("gpt-5.4", "reasoningEffort")],
            },
          ],
          customModels: { [disabledCodex]: ["5.4"] },
          threadModelSelection: createModelSelection(disabledCodex, "5.4", [
            { id: "reasoningEffort", value: "xhigh" },
          ]),
        });

        expect(state.selectedModel).toBe("gpt-5.4");
        expect(traits.modelOptionsForDispatch).toBeUndefined();
      },
    );

    it("does not alias-expand the fallback instance's custom model", () => {
      const { state, traits } = composerFor({
        harnesses: [
          { ...harness({ harness: codex, instanceId: "codex" }), enabled: false },
          {
            ...harness({ harness: codex, instanceId: "codex_team" }),
            models: [reasoningModel("5.4", "reasoningEffort", { isCustom: true })],
          },
        ],
        customModels: { codex_team: ["5.4"] },
        threadModelSelection: createModelSelection(HarnessInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "xhigh" },
        ]),
      });

      expect(state.selectedModel).toBe("5.4");
      expect(traits.modelOptionsForDispatch).toBeUndefined();
    });

    it("does not carry options through an alias that names another model per instance", () => {
      // "antigravity-default" is each Antigravity instance's current model.
      const antigravity = HarnessDriverKind.make("antigravity");
      const disabledAntigravity = HarnessInstanceId.make("antigravity");
      const current = { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] };
      const { state, traits } = composerFor({
        harnesses: [
          {
            ...harness({ harness: antigravity, instanceId: disabledAntigravity }),
            enabled: false,
            models: [reasoningModel("gemini-3-pro", "thinking", current)],
          },
          {
            ...harness({ harness: antigravity, instanceId: "antigravity_work" }),
            models: [reasoningModel("claude-sonnet-4-6", "thinking", current)],
          },
        ],
        threadModelSelection: createModelSelection(disabledAntigravity, ANTIGRAVITY_DEFAULT_MODEL, [
          { id: "thinking", value: "high" },
        ]),
      });

      expect(state.selectedModel).toBe("claude-sonnet-4-6");
      expect(traits.modelOptionsForDispatch).toBeUndefined();
    });
  });

  it("does not carry options to another driver", () => {
    const codexOnly: ReadonlyArray<ServerHarness> = [
      {
        ...harness({ harness: claude, instanceId: disabled }),
        enabled: false,
        models: effortModels,
      },
      harness({ harness: codex, instanceId: "codex", models: ["gpt-6-astra"] }),
    ];
    const { selectedInstanceId, state } = composerFor({
      harnesses: codexOnly,
      threadModelSelection: picked,
    });

    expect(selectedInstanceId).toBe(HarnessInstanceId.make("codex"));
    expect(state.modelOptions?.[selectedInstanceId]).toBeUndefined();
  });
});
