import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyHarnessInstanceSettings,
  deriveHarnessInstanceEntries,
  getDefaultHarnessInstanceModel,
  isHarnessInstancePickerReady,
  resolveDefaultHarnessModelSelection,
  resolveHarnessInstanceInitials,
  resolveSelectableHarnessInstance,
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
  it.each([["codex", "codex", "gpt-5.6"]])(
    "uses the only available %s instance",
    (driver, instanceId, modelSlug) => {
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
    },
  );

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

describe("resolveHarnessInstanceInitials", () => {
  const acpInstance = (instanceId: string, displayName: string) =>
    harness({ harness: HarnessDriverKind.make("acpRegistry"), instanceId, displayName });

  it("tells same-logo siblings apart by the words that differ", () => {
    const entries = deriveHarnessInstanceEntries([
      acpInstance("acpRegistry_owen", "Job Harness · Owen"),
      acpInstance("acpRegistry_angel", "Job Harness · Angel"),
    ]);

    expect(entries.map((entry) => resolveHarnessInstanceInitials(entry, entries))).toEqual([
      "OW",
      "AN",
    ]);
  });

  it("gives two groups of colliding siblings different pairs", () => {
    const entries = deriveHarnessInstanceEntries([
      acpInstance("acpRegistry_job_owen", "Job Harness · Owen"),
      acpInstance("acpRegistry_job_angel", "Job Harness · Angel"),
      acpInstance("acpRegistry_build_owen", "Build Harness · Owen"),
      acpInstance("acpRegistry_build_angel", "Build Harness · Angel"),
    ]);

    expect(entries.map((entry) => resolveHarnessInstanceInitials(entry, entries))).toEqual([
      "OW",
      "AN",
      "BO",
      "BA",
    ]);
  });
});
