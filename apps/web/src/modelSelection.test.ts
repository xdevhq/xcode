import {
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@xcode/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "@xcode/shared/model";
import { resolveProjectSettings } from "@xcode/shared/projectSettings";
import { deriveEffectiveComposerModelState } from "./composerDraftStore";
import { getComposerHarnessState } from "./components/chat/composerHarnessState";
import { resolveComposerHarnessSelection } from "./components/ChatView.logic";
import { NO_HARNESS_MODEL_SELECTION, harnessInstanceEntriesFor } from "./harnessInstances";
import { resolveModelPickerSelectedModel } from "./components/chat/ModelPickerContent";
import { deriveHarnessInstanceEntries } from "./harnessInstances";
import {
  getAppModelOptionsForInstance,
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

describe("instance-scoped model selection", () => {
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

  it("keeps a started thread's saved model after the user hides it", () => {
    const instanceId = HarnessInstanceId.make("codex");
    const driver = HarnessDriverKind.make("codex");
    const stored = createModelSelection(instanceId, "gpt-6.1-sol", [
      { id: "effort", value: "xhigh" },
    ]);
    const codex = harness({
      harness: driver,
      instanceId,
      models: ["gpt-6.1-sol", "gpt-6-astra"],
    });
    const harnesses = [
      {
        ...codex,
        models: codex.models.map((model) => ({
          ...model,
          isDefault: model.slug === "gpt-6-astra",
        })),
      },
    ];
    const settings: UnifiedSettings = {
      ...settingsWithHarnessInstances(),
      harnessModelPreferences: {
        [instanceId]: { hiddenModels: ["gpt-6.1-sol"], modelOrder: [] },
      },
    };
    const state = deriveEffectiveComposerModelState({
      threadStarted: true,
      draft: null,
      harnesses,
      selectedHarness: driver,
      selectedInstanceId: instanceId,
      threadModelSelection: stored,
      projectModelSelection: null,
      settings,
    });

    expect(state.selectedModel).toBe("gpt-6.1-sol");
    expect(state.modelOptions?.[instanceId]).toEqual(stored.options);
    // ChatComposer builds the picker's options this way; the trigger label reads them.
    const entry = deriveHarnessInstanceEntries(harnesses)[0]!;
    const pickerLabel = resolveModelPickerSelectedModel({
      driverKind: driver,
      model: state.selectedModel,
      options: getAppModelOptionsForInstance(settings, entry, state.selectedModel, {
        keepHiddenSelection: true,
      }),
    });
    expect(pickerLabel?.slug).toBe("gpt-6.1-sol");
    // A thread that has not picked the hidden model does not see it.
    expect(
      getAppModelOptionsForInstance(settings, entry, "gpt-6-astra", {
        keepHiddenSelection: true,
      }).map((option) => option.slug),
    ).toEqual(["gpt-6-astra"]);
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
});
