import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_HARNESS,
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  type ModelCapabilities,
  type HarnessInstanceId,
  type ServerHarness,
  type ServerHarnessModel,
} from "@xcode/contracts";
import { createModelCapabilities, resolveSelectableModel } from "@xcode/shared/model";

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});
const DEFAULT_DRIVER_KIND = HarnessDriverKind.make("codex");
const RUNTIME_MODEL_CATALOG_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "opencode",
  "antigravity",
  "cursor",
  "pi",
  "acpRegistry",
]);

// These drivers discover models at runtime, so a refresh can briefly omit a model the user chose.
export function hasRuntimeModelCatalog(harness: HarnessDriverKind): boolean {
  return RUNTIME_MODEL_CATALOG_DRIVERS.has(harness);
}

// These markers follow the session's current model rather than naming an unavailable model.
export function isRuntimeModelDefaultAlias(
  harness: HarnessDriverKind,
  model: string | null | undefined,
): boolean {
  return (
    (harness === "antigravity" || harness === "acpRegistry") &&
    model === DEFAULT_MODEL_BY_HARNESS[harness]
  );
}

// Antigravity lists its default model only as an alias, which a slug lookup would call missing.
export function keepsUnavailableModelOptions(
  harness: HarnessDriverKind,
  model: string | null | undefined,
): boolean {
  return (
    harness !== "antigravity" &&
    !isRuntimeModelDefaultAlias(harness, model) &&
    hasRuntimeModelCatalog(harness)
  );
}

export function formatHarnessDriverKindLabel(harness: HarnessDriverKind): string {
  return harness
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function getHarnessModels(
  harnesses: ReadonlyArray<ServerHarness>,
  harness: HarnessDriverKind,
): ReadonlyArray<ServerHarnessModel> {
  return getHarnessSnapshot(harnesses, harness)?.models ?? [];
}

function getHarnessSnapshot(
  harnesses: ReadonlyArray<ServerHarness>,
  harness: HarnessDriverKind,
): ServerHarness | undefined {
  const defaultInstanceId = defaultInstanceIdForDriver(harness);
  return harnesses.find((candidate) => candidate.instanceId === defaultInstanceId);
}

export function resolveSelectableHarness(
  harnesses: ReadonlyArray<ServerHarness>,
  harness: HarnessDriverKind | HarnessInstanceId | null | undefined,
): HarnessDriverKind {
  const requestedEntry = harnesses.find((candidate) => candidate.instanceId === harness);
  if (requestedEntry?.enabled) {
    return requestedEntry.driver;
  }
  return harnesses.find((candidate) => candidate.enabled)?.driver ?? DEFAULT_DRIVER_KIND;
}

export function getHarnessModelCapabilities(
  models: ReadonlyArray<ServerHarnessModel>,
  model: string | null | undefined,
  harness: HarnessDriverKind,
  includePlanAgent = false,
): ModelCapabilities {
  const slug = resolveSelectableModel(harness, model, models);
  const selectedModel = models.find((candidate) => candidate.slug === slug);
  const caps = selectedModel?.capabilities ?? EMPTY_CAPABILITIES;
  if (includePlanAgent) {
    return caps;
  }
  return withoutPlanAgentOption(caps);
}

function withoutPlanAgentOption(caps: ModelCapabilities): ModelCapabilities {
  return {
    ...caps,
    optionDescriptors: (caps.optionDescriptors ?? []).flatMap((descriptor) => {
      if (descriptor.type !== "select" || descriptor.id !== "agent") {
        return [descriptor];
      }
      const options = descriptor.options.filter((option) => option.id !== "plan");
      if (options.length === 0) {
        return [];
      }
      const { currentValue: storedValue, ...rest } = descriptor;
      const currentValue =
        storedValue && options.some((option) => option.id === storedValue)
          ? storedValue
          : options.find((option) => option.isDefault)?.id;
      return [{ ...rest, options, ...(currentValue ? { currentValue } : {}) }];
    }),
  };
}

export function getDefaultServerModel(
  harnesses: ReadonlyArray<ServerHarness>,
  harness: HarnessDriverKind,
): string {
  const models = getHarnessModels(harnesses, harness);
  return (
    models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    models.find((model) => !model.isCustom)?.slug ??
    models[0]?.slug ??
    DEFAULT_MODEL_BY_HARNESS[harness] ??
    DEFAULT_MODEL
  );
}
