import {
  DEFAULT_MODEL_BY_HARNESS,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyHarnessInstanceSettings,
  brandHarnessInstanceEntries,
  deriveHarnessEntriesByEnvironment,
  deriveHarnessInstanceEntries,
  getDefaultHarnessInstanceModel,
  isHarnessInstancePickerReady,
  resolveDefaultHarnessModelSelection,
  resolveSelectableHarnessInstance,
  shouldShowInstanceBadge,
} from "./harnessInstances";

function harness(input: {
  harness: HarnessDriverKind;
  instanceId: string;
  enabled?: boolean;
  availability?: ServerHarness["availability"];
  displayName?: string;
  accentColor?: string;
  status?: ServerHarness["status"];
  models?: ServerHarness["models"];
  supportsTextGeneration?: boolean;
}): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make(input.instanceId),
    driver: input.harness,
    ...(input.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: input.supportsTextGeneration }),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: input.status ?? "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models ?? [],
    slashCommands: [],
    skills: [],
  };
}

const model = (slug: string, isCustom = false, isDefault = false) => ({
  slug,
  name: slug,
  provider: "test",
  isCustom,
  ...(isDefault ? { isDefault: true } : {}),
  capabilities: {},
});

describe("isHarnessInstancePickerReady", () => {
  it("rejects a disabled instance even while its last probe status is ready", () => {
    const [entry] = deriveHarnessInstanceEntries([
      harness({
        harness: HarnessDriverKind.make("codex"),
        instanceId: "codex",
        enabled: false,
      }),
    ]);

    expect(entry?.status).toBe("ready");
    expect(entry && isHarnessInstancePickerReady(entry)).toBe(false);
  });

  it("offers a warning provider's models on its usable providers only", () => {
    const backendModel = (slug: string, provider: string) => ({ ...model(slug), provider });
    const fx = (models: ServerHarness["models"]) => ({
      ...harness({
        harness: HarnessDriverKind.make("fx"),
        instanceId: "fx",
        status: "warning",
        models,
      }),
      providers: [
        { name: "Gateway" },
        { name: "Codex", unavailableReason: "Signed out. Run `fx login codex` on this machine." },
      ],
    });
    const ready = (snapshot: ServerHarness) =>
      deriveHarnessInstanceEntries([snapshot]).map(isHarnessInstancePickerReady)[0];

    expect(
      ready(fx([model("default", false, true), backendModel("openai/gpt-5.5", "Gateway")])),
    ).toBe(true);
    expect(ready(fx([model("default", false, true), backendModel("gpt-5.5", "Codex")]))).toBe(
      false,
    );
  });

  it("keeps offering the models a refresh retained when the catalog did not arrive in time", () => {
    const [entry] = deriveHarnessInstanceEntries([
      {
        ...harness({
          harness: HarnessDriverKind.make("codex"),
          instanceId: "codex",
          status: "warning",
          models: [model("gpt-5.5", false, true), model("gpt-5.4")],
        }),
        message: "Codex did not return its model catalog in time.",
      },
    ]);

    expect(entry && isHarnessInstancePickerReady(entry)).toBe(true);
    expect(
      entry && isHarnessInstancePickerReady({ ...entry, models: [model("bailian", true)] }),
    ).toBe(true);
    expect(entry && isHarnessInstancePickerReady({ ...entry, models: [] })).toBe(false);
  });

  it("offers a failed provider's models only while the server marks them retained", () => {
    const failed = harness({
      harness: HarnessDriverKind.make("codex"),
      instanceId: "codex",
      status: "error",
      models: [model("gpt-5.5", false, true)],
    });
    const ready = (snapshot: ServerHarness) =>
      deriveHarnessInstanceEntries([snapshot]).map(isHarnessInstancePickerReady)[0];

    expect(ready({ ...failed, modelsRetained: true })).toBe(true);
    expect(ready(failed)).toBe(false);
    expect(ready({ ...failed, status: "warning", auth: { status: "unknown" } })).toBe(false);
  });
});

describe("applyHarnessInstanceSettings", () => {
  it("uses settings when a streamed snapshot still reports a disabled default as enabled", () => {
    const entries = deriveHarnessInstanceEntries([
      harness({ harness: HarnessDriverKind.make("codex"), instanceId: "codex" }),
    ]);
    const [entry] = applyHarnessInstanceSettings(
      entries,
      {
        harnessInstances: {
          [HarnessInstanceId.make("codex")]: {
            driver: HarnessDriverKind.make("codex"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {},
      },
      null,
    );

    expect(entry?.enabled).toBe(false);
  });

  it.each(["constructor", "toString"])(
    "treats a removed custom instance named %s as disabled",
    (instanceId) => {
      const entries = deriveHarnessInstanceEntries([
        harness({
          harness: HarnessDriverKind.make("claudeAgent"),
          instanceId,
        }),
      ]);
      const [entry] = applyHarnessInstanceSettings(
        entries,
        {
          harnessInstances: {},
          projectSettingsOverrides: {},
        },
        null,
      );

      expect(entry?.enabled).toBe(false);
    },
  );

  // regression: #8337 provider ids matching Object.prototype keys resolved to prototype members
  it("uses settings for a configured custom instance named constructor", () => {
    const instanceId = HarnessInstanceId.make("constructor");
    const entries = deriveHarnessInstanceEntries([
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId,
      }),
    ]);
    const [entry] = applyHarnessInstanceSettings(
      entries,
      {
        harnessInstances: {
          [instanceId]: {
            driver: HarnessDriverKind.make("claudeAgent"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {},
      },
      null,
    );

    expect(entry?.enabled).toBe(false);
  });

  it("uses the driver default for an unconfigured built-in default instance", () => {
    const entries = deriveHarnessInstanceEntries([
      harness({ harness: HarnessDriverKind.make("codex"), instanceId: "codex", enabled: false }),
      harness({ harness: HarnessDriverKind.make("grok"), instanceId: "grok", enabled: true }),
    ]);
    const [codex, grok] = applyHarnessInstanceSettings(
      entries,
      {
        harnessInstances: {},
        projectSettingsOverrides: {},
      },
      null,
    );

    expect(codex?.enabled).toBe(true);
    expect(grok?.enabled).toBe(false);
  });
});

describe("deriveHarnessEntriesByEnvironment", () => {
  it("resolves registry branding from each environment's settings", () => {
    const instanceId = "custom-acp";
    const snapshot = harness({ harness: HarnessDriverKind.make("acpRegistry"), instanceId });
    const byEnvironment = deriveHarnessEntriesByEnvironment(
      ["devin", "other-agent"].map(
        (agentId) =>
          [
            agentId,
            [snapshot],
            {
              harnessInstances: {
                [instanceId]: {
                  driver: HarnessDriverKind.make("acpRegistry"),
                  enabled: true,
                  config: { agentId, registryIconUrl: `https://example.com/${agentId}.svg` },
                },
              },
              projectSettingsOverrides: {},
            },
          ] as const,
      ),
    );
    expect(byEnvironment.get("devin")?.get(instanceId)?.acpRegistryAgentId).toBe("devin");
    expect(byEnvironment.get("devin")?.get(instanceId)?.acpRegistryIconUrl).toBe(
      "https://example.com/devin.svg",
    );
    expect(byEnvironment.get("other-agent")?.get(instanceId)?.acpRegistryAgentId).toBe(
      "other-agent",
    );
  });

  // regression: #7292 sidebar provider icons resolved from the wrong environment
  it("keeps same-id default instances distinct per environment", () => {
    const byEnvironment = deriveHarnessEntriesByEnvironment([
      [
        "local",
        [
          harness({
            harness: HarnessDriverKind.make("claude"),
            instanceId: "claude",
            displayName: "Claude Local",
            accentColor: "#112233",
          }),
        ],
      ],
      [
        "remote",
        [
          harness({
            harness: HarnessDriverKind.make("claude"),
            instanceId: "claude",
            displayName: "Claude Remote",
            accentColor: "#445566",
          }),
        ],
      ],
    ]);

    expect(byEnvironment.get("local")?.get("claude")?.displayName).toBe("Claude Local");
    expect(byEnvironment.get("local")?.get("claude")?.accentColor).toBe("#112233");
    expect(byEnvironment.get("remote")?.get("claude")?.displayName).toBe("Claude Remote");
    expect(byEnvironment.get("remote")?.get("claude")?.accentColor).toBe("#445566");
  });

  it("keeps an instance a project turns on as a sibling for the instance badge", () => {
    const codex = HarnessDriverKind.make("codex");
    const byEnvironment = deriveHarnessEntriesByEnvironment([
      [
        "local",
        [
          harness({ harness: codex, instanceId: "codex" }),
          harness({ harness: codex, instanceId: "codex_work" }),
        ],
        {
          harnessInstances: {
            [HarnessInstanceId.make("codex_work")]: { driver: codex, enabled: false },
          },
          projectSettingsOverrides: {
            [ProjectId.make("project-work")]: {
              harnessInstances: { [HarnessInstanceId.make("codex_work")]: { enabled: true } },
            },
          },
        },
      ],
    ]);
    const entries = byEnvironment.get("local");
    const personal = entries?.get("codex");

    expect(personal && shouldShowInstanceBadge(personal, entries?.values() ?? [])).toBe(true);
  });
});

describe("brandHarnessInstanceEntries", () => {
  it("keeps an instance a project turns on as a sibling for the instance badge", () => {
    const codex = HarnessDriverKind.make("codex");
    const settings = {
      harnessInstances: {
        [HarnessInstanceId.make("codex_work")]: { driver: codex, enabled: false },
      },
      projectSettingsOverrides: {
        [ProjectId.make("project-work")]: {
          harnessInstances: { [HarnessInstanceId.make("codex_work")]: { enabled: true } },
        },
      },
    };
    const entries = brandHarnessInstanceEntries(
      deriveHarnessInstanceEntries([
        harness({ harness: codex, instanceId: "codex" }),
        harness({ harness: codex, instanceId: "codex_work" }),
      ]),
      settings,
    );
    const personal = entries.find((entry) => entry.instanceId === "codex");

    expect(personal && shouldShowInstanceBadge(personal, entries)).toBe(true);
  });
});

describe("resolveSelectableHarnessInstance", () => {
  it("falls back to the first enabled and available instance", () => {
    const disabled = HarnessInstanceId.make("codex");
    const fallback = HarnessInstanceId.make("claudeAgent");
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("codex"),
        instanceId: disabled,
        enabled: false,
      }),
      harness({ harness: HarnessDriverKind.make("claudeAgent"), instanceId: fallback }),
    ];

    expect(resolveSelectableHarnessInstance(harnesses, disabled)).toBe(fallback);
  });

  it("prefers a ready instance over an enabled one whose driver cannot start", () => {
    const notInstalled = HarnessInstanceId.make("codex");
    const ready = HarnessInstanceId.make("claudeAgent");
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("codex"),
        instanceId: notInstalled,
        status: "error",
      }),
      harness({ harness: HarnessDriverKind.make("claudeAgent"), instanceId: ready }),
    ];

    expect(resolveSelectableHarnessInstance(harnesses, undefined)).toBe(ready);
  });

  it("keeps a requested instance even when its probe errored", () => {
    const requested = HarnessInstanceId.make("codex");
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("codex"),
        instanceId: requested,
        status: "error",
      }),
      harness({ harness: HarnessDriverKind.make("claudeAgent"), instanceId: "claudeAgent" }),
    ];

    expect(resolveSelectableHarnessInstance(harnesses, requested)).toBe(requested);
  });

  // regression: #4117 users without Codex got a broken default provider
  it("does not invent an errored instance as a new-user default", () => {
    const notInstalled = HarnessInstanceId.make("codex");
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("codex"),
        instanceId: notInstalled,
        status: "error",
      }),
    ];

    expect(resolveSelectableHarnessInstance(harnesses, undefined)).toBeUndefined();
  });

  it("does not return disabled, unavailable, or unknown instances when none are sendable", () => {
    const disabled = HarnessInstanceId.make("codex");
    const unavailable = HarnessInstanceId.make("claudeAgent");
    const unknown = HarnessInstanceId.make("removed_instance");
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("codex"),
        instanceId: disabled,
        enabled: false,
      }),
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: unavailable,
        availability: "unavailable",
      }),
    ];

    expect(resolveSelectableHarnessInstance(harnesses, disabled)).toBeUndefined();
    expect(resolveSelectableHarnessInstance(harnesses, unavailable)).toBeUndefined();
    expect(resolveSelectableHarnessInstance(harnesses, unknown)).toBeUndefined();
  });
});

describe("getDefaultHarnessInstanceModel", () => {
  it("uses the instance's own models, not the default instance of the kind", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claude_openrouter",
        models: [model("openai/gpt-5.5", true), model("claude-opus-4-8")],
      }),
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-sonnet-5")],
      }),
    ];

    expect(
      getDefaultHarnessInstanceModel(harnesses, HarnessInstanceId.make("claude_openrouter")),
    ).toBe("claude-opus-4-8");
  });

  it("falls back to the driver default when the instance reports no models", () => {
    const harnesses = [
      harness({ harness: HarnessDriverKind.make("claudeAgent"), instanceId: "claudeAgent" }),
    ];

    const resolved = getDefaultHarnessInstanceModel(
      harnesses,
      HarnessInstanceId.make("claudeAgent"),
    );
    expect(resolved).toBe(DEFAULT_MODEL_BY_HARNESS[HarnessDriverKind.make("claudeAgent")]);
  });

  it("honors the instance's declared default before model-list order", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-sonnet-5"), model("claude-opus-4-8", false, true)],
      }),
    ];

    expect(getDefaultHarnessInstanceModel(harnesses, HarnessInstanceId.make("claudeAgent"))).toBe(
      "claude-opus-4-8",
    );
  });
});

describe("resolveDefaultHarnessModelSelection", () => {
  // regression: #4117 users without Codex got a broken default provider
  it.each([
    ["codex", "codex", "gpt-5.6"],
    ["claudeAgent", "claudeAgent", "claude-fable-5"],
    ["cursor", "cursor", "composer-2"],
  ])("uses the only available %s instance", (driver, instanceId, modelSlug) => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make(driver),
        instanceId,
        models: [model(modelSlug, false, true)],
      }),
    ];

    expect(resolveDefaultHarnessModelSelection(harnesses, null)).toEqual({
      instanceId,
      model: modelSlug,
    });
  });

  it("preserves a valid stored selection including its options", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-opus-4-8")],
      }),
    ];
    const stored = {
      instanceId: HarnessInstanceId.make("claudeAgent"),
      model: "custom-model",
      options: [{ id: "effort", value: "high" }],
    };

    expect(resolveDefaultHarnessModelSelection(harnesses, stored)).toBe(stored);
  });

  it("replaces a stale stored instance with the first ready instance and its model", () => {
    const harnesses = [
      harness({
        harness: HarnessDriverKind.make("codex"),
        instanceId: "codex",
        status: "warning",
        models: [model("gpt-5.6")],
      }),
      harness({
        harness: HarnessDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-opus-4-8", false, true)],
      }),
    ];

    expect(
      resolveDefaultHarnessModelSelection(harnesses, {
        instanceId: HarnessInstanceId.make("removed-harness"),
        model: "stale-model",
      }),
    ).toEqual({ instanceId: "claudeAgent", model: "claude-opus-4-8" });
  });

  // regression: #4117 users without Codex got a broken default provider
  it.each([{ enabled: false }, { availability: "unavailable" as const }])(
    "replaces an unavailable stored instance deterministically",
    (requestedState) => {
      const harnesses = [
        harness({
          harness: HarnessDriverKind.make("codex"),
          instanceId: "codex",
          models: [model("gpt-5.6")],
          ...requestedState,
        }),
        harness({
          harness: HarnessDriverKind.make("claudeAgent"),
          instanceId: "claudeAgent",
          models: [model("claude-opus-4-8", false, true)],
        }),
      ];

      expect(
        resolveDefaultHarnessModelSelection(harnesses, {
          instanceId: HarnessInstanceId.make("codex"),
          model: "gpt-5.6",
        }),
      ).toEqual({ instanceId: "claudeAgent", model: "claude-opus-4-8" });
    },
  );

  it("returns no selection for empty, disabled, unavailable, or error-only profiles", () => {
    expect(resolveDefaultHarnessModelSelection([], null)).toBeNull();
    expect(
      resolveDefaultHarnessModelSelection(
        [
          harness({
            harness: HarnessDriverKind.make("codex"),
            instanceId: "codex",
            enabled: false,
          }),
        ],
        null,
      ),
    ).toBeNull();
    expect(
      resolveDefaultHarnessModelSelection(
        [
          harness({
            harness: HarnessDriverKind.make("codex"),
            instanceId: "codex",
            availability: "unavailable",
          }),
        ],
        null,
      ),
    ).toBeNull();
    expect(
      resolveDefaultHarnessModelSelection(
        [
          harness({
            harness: HarnessDriverKind.make("codex"),
            instanceId: "codex",
            status: "error",
          }),
        ],
        null,
      ),
    ).toBeNull();
  });
});

describe("provider icon metadata", () => {
  it("clears stale registry branding when an instance switches to a local command", () => {
    const instanceId = HarnessInstanceId.make("custom-acp");
    const driver = HarnessDriverKind.make("acpRegistry");
    const iconUrl = "https://cdn.agentclientprotocol.com/registry/icons/swe-agent.svg";
    const snapshots = deriveHarnessInstanceEntries([
      { ...harness({ harness: driver, instanceId }), iconUrl },
    ]);
    const registryConfig = { agentId: "swe-agent", registryIconUrl: iconUrl };
    const brandedEntries = applyHarnessInstanceSettings(
      snapshots,
      {
        harnessInstances: { [instanceId]: { driver, enabled: true, config: registryConfig } },
        projectSettingsOverrides: {},
      },
      null,
    );
    expect(brandedEntries[0]?.acpRegistryAgentId).toBe("swe-agent");
    expect(brandedEntries[0]?.acpRegistryIconUrl).toBe(iconUrl);

    const [localEntry] = applyHarnessInstanceSettings(
      brandedEntries,
      {
        harnessInstances: {
          [instanceId]: {
            driver,
            enabled: false,
            config: { ...registryConfig, source: "local", commandPath: "dsh" },
          },
        },
        projectSettingsOverrides: {},
      },
      null,
    );
    expect(localEntry?.acpRegistryAgentId).toBeUndefined();
    expect(localEntry?.acpRegistryIconUrl).toBeUndefined();
    expect(localEntry?.enabled).toBe(false);
    expect(localEntry?.snapshot).toBe(snapshots[0]?.snapshot);

    const [restoredEntry] = applyHarnessInstanceSettings(
      localEntry ? [localEntry] : [],
      {
        harnessInstances: { [instanceId]: { driver, enabled: true, config: registryConfig } },
        projectSettingsOverrides: {},
      },
      null,
    );
    expect(restoredEntry?.acpRegistryAgentId).toBe("swe-agent");
    expect(restoredEntry?.acpRegistryIconUrl).toBe(iconUrl);
    expect(restoredEntry?.enabled).toBe(true);
  });
});
