import {
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_HARNESS,
  defaultInstanceIdForDriver,
  type ModelSelection,
  type ProjectId,
  HarnessDriverKind,
  modelProviderLabel,
  HarnessInstanceId,
  type ServerHarness,
  type ServerSettings,
} from "@xcode/contracts";
import {
  type CustomModelDefinition,
  createModelSelection,
  normalizeCustomModelSlug,
  readCustomModelEntries,
  resolveSelectableModel,
} from "@xcode/shared/model";
import { getComposerHarnessState } from "./components/chat/composerHarnessState";
import { type ClientSettings, UnifiedSettings } from "@xcode/contracts/settings";
import { resolveModelPreferences } from "@xcode/shared/serverSettings";
import * as Arr from "effect/Array";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import {
  getDefaultServerModel,
  getHarnessModels,
  hasRuntimeModelCatalog,
  isRuntimeModelDefaultAlias,
  resolveSelectableHarness,
} from "./harnessModels";
import { ModelEsque } from "./components/chat/harnessIconUtils";
import {
  type HarnessInstanceEntry,
  deriveHarnessInstanceEntries,
  NO_HARNESS_MODEL_SELECTION,
  resolveDefaultHarnessModelSelection,
  resolveProjectDefaultHarnessModelSelection,
} from "./harnessInstances";
import { sortModelsForHarnessInstance } from "@xcode/client-runtime/model-ordering";
import { resolveModelShortName } from "@xcode/client-runtime/harness-clients";
import { resolveTextGenerationHarness } from "@xcode/client-runtime/harness-instance-settings";
import { MAX_CUSTOM_MODEL_LENGTH } from "@xcode/client-runtime/custom-model-editor";

const DEFAULT_TEXT_GENERATION_INSTANCE_ID = HarnessInstanceId.make("codex");

// Legacy per-driver buckets would leak custom-instance models into stock instances.
export function readInstanceCustomModels(
  settings: UnifiedSettings,
  instanceId: HarnessInstanceId,
  driverKind: HarnessDriverKind,
): ReadonlyArray<CustomModelDefinition> {
  if (driverKind === "antigravity") return [];
  const instance = settings.harnessInstances?.[instanceId];
  const config = instance?.config;
  if (config !== null && typeof config === "object") {
    const value = (config as Record<string, unknown>).customModels;
    if (Array.isArray(value)) {
      return readCustomModelEntries(value);
    }
  }
  return [];
}

export interface AppModelOption {
  slug: string;
  name: string;
  shortName?: string;
  provider?: string;
  aliases?: ReadonlyArray<string>;
  badge?: "new";
  isCustom: boolean;
  isDefault?: boolean;
  isLegacy?: boolean;
  notice?: string;
  isUnavailable?: boolean;
}

function appendUnavailableDynamicModelSelection(
  options: AppModelOption[],
  rawModels: ReadonlyArray<ServerHarness["models"][number]>,
  harness: HarnessDriverKind,
  selectedModel: string | null | undefined,
  hiddenModels: ReadonlyArray<string>,
): AppModelOption[] {
  if (!hasRuntimeModelCatalog(harness)) return options;
  const slug = normalizeCustomModelSlug(selectedModel);
  if (!slug) return options;
  if (isRuntimeModelDefaultAlias(harness, slug)) return options;

  if (resolveSelectableModel(harness, slug, rawModels) !== null) return options;
  if (hiddenModels.includes(slug)) return options;
  if (options.some((option) => option.slug === slug)) return options;

  return [...options, { slug, name: slug, isCustom: false, isUnavailable: true }];
}

function toAppModelOption(
  model: ServerHarness["models"][number],
  driverKind: HarnessDriverKind,
): AppModelOption {
  const option: AppModelOption = {
    slug: model.slug,
    name: model.name,
    isCustom: model.isCustom,
  };
  const shortName = resolveModelShortName(model, driverKind);
  if (shortName) option.shortName = shortName;
  const provider = modelProviderLabel(driverKind, model);
  if (provider) option.provider = provider;
  if (model.aliases) option.aliases = model.aliases;
  if (model.badge) option.badge = model.badge;
  if (model.isDefault) option.isDefault = true;
  if (model.isLegacy) option.isLegacy = true;
  if (model.notice) option.notice = model.notice;
  return option;
}

function readInstanceModelPreferences(
  settings: UnifiedSettings,
  instanceId: HarnessInstanceId,
): { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> } {
  const preferences = settings.harnessModelPreferences?.[instanceId];
  return preferences?.hiddenModels ? preferences : { hiddenModels: [], modelOrder: [] };
}

function applyInstanceModelPreferences(
  options: ReadonlyArray<AppModelOption>,
  preferences: {
    readonly hiddenModels: ReadonlyArray<string>;
    readonly modelOrder: ReadonlyArray<string>;
  },
  keptSlug?: string | null,
): AppModelOption[] {
  const hiddenModels = new Set(preferences.hiddenModels);
  return sortModelsForHarnessInstance(
    options.filter(
      (option) => option.isCustom || !hiddenModels.has(option.slug) || option.slug === keptSlug,
    ),
    { modelOrder: preferences.modelOrder },
  );
}

function normalizeCustomModelEntries(
  models: ReadonlyArray<CustomModelDefinition>,
  builtInModelSlugs: ReadonlySet<string>,
): CustomModelDefinition[] {
  const normalizedModels: CustomModelDefinition[] = [];
  const seen = new Set<string>();

  for (const candidate of models) {
    if (
      candidate.slug.length > MAX_CUSTOM_MODEL_LENGTH ||
      builtInModelSlugs.has(candidate.slug) ||
      seen.has(candidate.slug)
    ) {
      continue;
    }

    seen.add(candidate.slug);
    normalizedModels.push(candidate);
  }

  return normalizedModels;
}

function getAppModelOptions(
  settings: UnifiedSettings,
  harnesses: ReadonlyArray<ServerHarness>,
  harness: HarnessDriverKind,
  selectedModel?: string | null,
): AppModelOption[] {
  const rawModels = getHarnessModels(harnesses, harness);
  // Server custom-model snapshots can lag removals; rebuild custom rows from settings.
  const options: AppModelOption[] = rawModels
    .filter((model) => !model.isCustom)
    .map((model) => toAppModelOption(model, harness));
  const seen = new Set(options.map((option) => option.slug));
  const builtInModelSlugs = new Set(
    Arr.filterMap(getHarnessModels(harnesses, harness), (model) =>
      model.isCustom ? Result.failVoid : Result.succeed(model.slug),
    ),
  );

  const defaultInstanceId = defaultInstanceIdForDriver(harness);
  const customModels = readInstanceCustomModels(settings, defaultInstanceId, harness);
  for (const entry of normalizeCustomModelEntries(customModels, builtInModelSlugs)) {
    if (seen.has(entry.slug)) {
      continue;
    }

    seen.add(entry.slug);
    const shortName = resolveModelShortName(entry, harness);
    options.push({
      slug: entry.slug,
      name: entry.name,
      isCustom: true,
      ...(shortName ? { shortName } : {}),
    });
  }

  const preferences = readInstanceModelPreferences(settings, defaultInstanceId);
  return appendUnavailableDynamicModelSelection(
    applyInstanceModelPreferences(options, preferences),
    rawModels,
    harness,
    selectedModel,
    preferences.hiddenModels,
  );
}

export function getAppModelOptionsForInstance(
  settings: UnifiedSettings,
  entry: HarnessInstanceEntry,
  selectedModel?: string | null,
  // Started threads and saved tasks keep a model the user hid later; hiding only affects new choices.
  listOptions?: { readonly keepHiddenSelection?: boolean },
): AppModelOption[] {
  const options: AppModelOption[] = entry.models
    .filter((model) => !model.isCustom)
    .map((model) => toAppModelOption(model, entry.driverKind));
  const seen = new Set(options.map((option) => option.slug));
  const builtInModelSlugs = new Set(
    Arr.filterMap(entry.models, (model) =>
      model.isCustom ? Result.failVoid : Result.succeed(model.slug),
    ),
  );

  const customModels = readInstanceCustomModels(settings, entry.instanceId, entry.driverKind);
  for (const custom of normalizeCustomModelEntries(customModels, builtInModelSlugs)) {
    if (seen.has(custom.slug)) {
      continue;
    }

    seen.add(custom.slug);
    const shortName = resolveModelShortName(custom, entry.driverKind);
    options.push({
      slug: custom.slug,
      name: custom.name,
      isCustom: true,
      ...(shortName ? { shortName } : {}),
    });
  }

  const preferences = readInstanceModelPreferences(settings, entry.instanceId);
  return appendUnavailableDynamicModelSelection(
    applyInstanceModelPreferences(
      options,
      preferences,
      listOptions?.keepHiddenSelection ? selectedModel : null,
    ),
    entry.models,
    entry.driverKind,
    selectedModel,
    preferences.hiddenModels,
  );
}

export function resolveAppModelSelection(
  harness: HarnessDriverKind,
  settings: UnifiedSettings,
  harnesses: ReadonlyArray<ServerHarness>,
  selectedModel: string | null | undefined,
): string {
  const resolvedHarness = resolveSelectableHarness(harnesses, harness);
  const options = getAppModelOptions(settings, harnesses, resolvedHarness, selectedModel);
  return (
    resolveSelectableModel(resolvedHarness, selectedModel, options) ??
    getDefaultServerModel(harnesses, resolvedHarness)
  );
}

export function resolveAppModelSelectionForInstance(
  instanceId: HarnessInstanceId,
  settings: UnifiedSettings,
  harnesses: ReadonlyArray<ServerHarness>,
  selectedModel: string | null | undefined,
  resolutionOptions?: {
    readonly preserveUnavailableSelection?: boolean;
    readonly preserveHiddenSelection?: boolean;
  },
): string | null {
  const entry = deriveHarnessInstanceEntries(harnesses).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  if (!entry) return null;
  const options = getAppModelOptionsForInstance(
    settings,
    entry,
    resolutionOptions?.preserveUnavailableSelection || resolutionOptions?.preserveHiddenSelection
      ? selectedModel
      : null,
    { keepHiddenSelection: resolutionOptions?.preserveHiddenSelection === true },
  );
  const resolvedSelection = resolveSelectableModel(entry.driverKind, selectedModel, options);
  if (resolvedSelection) {
    return resolvedSelection;
  }
  if (resolutionOptions?.preserveUnavailableSelection && hasRuntimeModelCatalog(entry.driverKind)) {
    const unavailableSelection = normalizeCustomModelSlug(selectedModel);
    const hiddenModels = readInstanceModelPreferences(settings, entry.instanceId).hiddenModels;
    if (
      unavailableSelection &&
      !hiddenModels.includes(unavailableSelection) &&
      resolveSelectableModel(entry.driverKind, selectedModel, entry.models) === null &&
      !isRuntimeModelDefaultAlias(entry.driverKind, unavailableSelection)
    ) {
      return unavailableSelection;
    }
  }
  return options.find((option) => option.isDefault)?.slug ?? options[0]?.slug ?? null;
}

// New drafts carry the stored selection; capabilities resolve its raw options later.
export function resolveEffectiveDefaultModelSelection(
  settings: UnifiedSettings,
  harnesses: ReadonlyArray<ServerHarness>,
  selection: ModelSelection,
): ModelSelection {
  const model = resolveAppModelSelectionForInstance(
    selection.instanceId,
    settings,
    harnesses,
    selection.model,
    { preserveUnavailableSelection: true },
  );
  return model === null || model === selection.model ? selection : { ...selection, model };
}

export function defaultModelSelectionsAreMixed(
  clientSettings: ClientSettings,
  targets: ReadonlyArray<{
    projectId: ProjectId | null;
    settings: ServerSettings;
    harnesses: ReadonlyArray<ServerHarness>;
  }>,
): boolean {
  const selections = targets.map(({ projectId, settings, harnesses }) => {
    const stored = settings.defaultModelSelection;
    const selection =
      stored === null
        ? resolveProjectDefaultHarnessModelSelection(harnesses, settings, projectId)
        : resolveDefaultHarnessModelSelection(harnesses, stored);
    return {
      stored,
      effective: selection
        ? resolveEffectiveDefaultModelSelection(
            {
              ...clientSettings,
              ...settings,
              ...resolveModelPreferences(settings, clientSettings),
            },
            harnesses,
            selection,
          )
        : null,
    };
  });
  return selections.some((selection) => !Equal.equals(selection, selections[0]));
}

export function getCustomModelOptionsByInstance(
  settings: UnifiedSettings,
  harnesses: ReadonlyArray<ServerHarness>,
  selectedInstanceId?: HarnessInstanceId | null,
  selectedModel?: string | null,
  listOptions?: { readonly keepHiddenSelection?: boolean },
): ReadonlyMap<HarnessInstanceId, ReadonlyArray<ModelEsque>> {
  const out = new Map<HarnessInstanceId, ReadonlyArray<ModelEsque>>();
  for (const entry of deriveHarnessInstanceEntries(harnesses)) {
    out.set(
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModel : null,
        listOptions,
      ),
    );
  }
  return out;
}

function getTextGenerationModelOptionsForInstance(
  settings: UnifiedSettings,
  entry: HarnessInstanceEntry,
  selectedModel?: string | null,
): AppModelOption[] {
  const unsupported = new Set(
    entry.models
      .filter((model) => model.supportsTextGeneration === false)
      .map((model) => model.slug),
  );
  // Filter after custom entries are rebuilt so a display-name override cannot restore a model.
  return getAppModelOptionsForInstance(settings, entry, selectedModel).filter(
    (option) => !unsupported.has(option.slug),
  );
}

export function getTextGenerationModelOptionsByInstance(
  settings: UnifiedSettings,
  harnesses: ReadonlyArray<ServerHarness>,
  selectedInstanceId?: HarnessInstanceId | null,
  selectedModel?: string | null,
): ReadonlyMap<HarnessInstanceId, ReadonlyArray<ModelEsque>> {
  return new Map(
    deriveHarnessInstanceEntries(
      harnesses.filter((harness) => harness.supportsTextGeneration !== false),
    ).map((entry) => [
      entry.instanceId,
      getTextGenerationModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModel : null,
      ),
    ]),
  );
}

export function selectsPlanAgent(options: ModelSelection["options"]): boolean {
  return options?.some((option) => option.id === "agent" && option.value === "plan") ?? false;
}

export function resolveAppModelSelectionState(
  settings: UnifiedSettings,
  harnesses: ReadonlyArray<ServerHarness>,
  // Project-scoped entries; snapshots alone carry only the environment's enabled flag.
  scopedEntries?: ReadonlyArray<HarnessInstanceEntry>,
): ModelSelection {
  const selection = settings.textGenerationModelSelection ?? {
    instanceId: DEFAULT_TEXT_GENERATION_INSTANCE_ID,
    model: DEFAULT_TEXT_GENERATION_MODEL,
  };
  const harness = resolveTextGenerationHarness(
    selection.instanceId,
    scopedEntries
      ? harnesses.filter((candidate) =>
          scopedEntries.some(
            (scoped) => scoped.instanceId === candidate.instanceId && scoped.enabled,
          ),
        )
      : harnesses,
  );
  const entry = harness && deriveHarnessInstanceEntries([harness])[0];
  const selectedEntry = entry?.instanceId === selection.instanceId ? entry : undefined;
  if (entry) {
    const selectedModel = selectedEntry ? selection.model : null;
    // Use the cheap generation default; the catalog default is the expensive chat flagship.
    const options = getTextGenerationModelOptionsForInstance(settings, entry);
    const model =
      resolveSelectableModel(entry.driverKind, selectedModel, options) ??
      resolveSelectableModel(
        entry.driverKind,
        DEFAULT_TEXT_GENERATION_MODEL_BY_HARNESS[entry.driverKind],
        options,
      ) ??
      options.find((option) => option.isDefault)?.slug ??
      options[0]?.slug ??
      entry.models.find((model) => model.supportsTextGeneration !== false)?.slug ??
      DEFAULT_TEXT_GENERATION_MODEL_BY_HARNESS[entry.driverKind];
    if (!model) {
      return createModelSelection(entry.instanceId, "", []);
    }
    const harness = entry.driverKind;
    const { modelOptionsForDispatch } = getComposerHarnessState({
      harness,
      model,
      models: entry.models,
      modelOptions: selectedEntry ? selection.options : undefined,
      includePlanAgent: selectsPlanAgent(selection.options),
    });

    return createModelSelection(entry.instanceId, model, modelOptionsForDispatch);
  }

  return NO_HARNESS_MODEL_SELECTION;
}
