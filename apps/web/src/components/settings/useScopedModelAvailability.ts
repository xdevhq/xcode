import {
  isHarnessCheckoutInvestigationCapable,
  type HarnessInstanceId,
  textGeneratorForSelection,
  type UnifiedSettings,
  type ModelSelection,
  type HarnessDriverKind,
  type ServerHarness,
} from "@xcode/contracts";
import { useGT } from "gt-react";
import { mergeEnvironmentSettings, getClientSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import {
  applyHarnessInstanceSettings,
  deriveHarnessInstanceEntries,
  type HarnessInstanceEntry,
  isHarnessInstancePickerReady,
} from "../../harnessInstances";
import {
  useEnvironmentHarnessesIgnoringCheckedAt,
  readEnvironmentHarnesses,
} from "../../state/environments";
import { useSettingsScope } from "./SettingsScopeContext";
import { chooseSeparateModel } from "@xcode/client-runtime/harness-instance-settings";
import {
  type ClientSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@xcode/contracts/settings";
import * as Equal from "effect/Equal";
import type { ScopedSettingsTarget } from "./scopedSettings";

type ModelSettingKey = Extract<keyof ServerSettings, `${string}ModelSelection`>;

const isModelSettingKey = (key: string): key is ModelSettingKey => key.endsWith("ModelSelection");

function lacksModel(
  { settings, projectId }: ScopedSettingsTarget,
  harnesses: readonly ServerHarness[] | undefined,
  key: ModelSettingKey,
  { instanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
  source: {
    readonly settings: Pick<ServerSettings, "textGenerators">;
    readonly driver: HarnessDriverKind | undefined;
  },
  clientSettings: ClientSettings,
): boolean {
  const textGeneration = key !== "defaultModelSelection" && key !== "fallbackModelSelection";
  if (textGeneration) {
    const shownGenerator = textGeneratorForSelection(source.settings, instanceId);
    const generator = textGeneratorForSelection(settings, instanceId);
    if (shownGenerator !== undefined || generator !== undefined) {
      // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
      return (
        !generator?.enabled ||
        generator.kind !== shownGenerator?.kind ||
        generator.baseUrl !== shownGenerator.baseUrl
      );
    }
  }
  if (!harnesses) return false;
  const eligibleHarnesses =
    key === "reviewGuideModelSelection"
      ? harnesses.filter(isHarnessCheckoutInvestigationCapable)
      : harnesses;
  const entry = applyHarnessInstanceSettings(
    deriveHarnessInstanceEntries(eligibleHarnesses),
    settings,
    projectId,
  ).find((option) => option.instanceId === instanceId);
  const optionsForInstance = textGeneration
    ? getTextGenerationModelOptionsByInstance
    : getCustomModelOptionsByInstance;
  const options = optionsForInstance(
    mergeEnvironmentSettings(settings, clientSettings),
    eligibleHarnesses,
  ).get(instanceId);
  return (
    !entry?.enabled ||
    !entry.isAvailable ||
    (source.driver !== undefined && entry.driverKind !== source.driver) ||
    !options?.some((option) => option.slug === model && !option.isUnavailable)
  );
}

/** The targets that cannot run a model `patch` sets, read when it is saved. */
export function targetsLackingModel(
  targets: readonly ScopedSettingsTarget[],
  source: ScopedSettingsTarget,
  patch: ServerSettingsPatch,
): readonly ScopedSettingsTarget[] {
  return Object.keys(patch)
    .filter(isModelSettingKey)
    .flatMap((key) => {
      const { instanceId, model } = patch[key] ?? {};
      // A reset goes everywhere: a server without the default model falls back by itself.
      if (
        instanceId === undefined ||
        model === undefined ||
        Equal.equals(patch[key], DEFAULT_SERVER_SETTINGS[key])
      ) {
        return [];
      }
      const driver = readEnvironmentHarnesses(source.environmentId)?.find(
        (harness) => harness.instanceId === instanceId,
      )?.driver;
      return targets.filter((target) =>
        lacksModel(
          target,
          readEnvironmentHarnesses(target.environmentId),
          key,
          { instanceId, model },
          { settings: source.settings, driver },
          getClientSettings(),
        ),
      );
    });
}

/** `chooseSeparateModel` over the selected environments: `preferred`, then each ready harness's. */
export function separateModelSeed(input: {
  readonly key: ModelSettingKey;
  readonly targets: readonly ScopedSettingsTarget[];
  readonly source: ScopedSettingsTarget | null;
  readonly settings: UnifiedSettings;
  readonly harnesses: readonly ServerHarness[];
  readonly entries: readonly HarnessInstanceEntry[];
  readonly preferred: ModelSelection;
}): ModelSelection {
  const { key, targets, source, settings, harnesses, entries, preferred } = input;
  if (source === null) return preferred;
  const ready = new Set(
    entries.filter(isHarnessInstancePickerReady).map((entry) => entry.instanceId),
  );
  return chooseSeparateModel({
    candidates: [
      preferred,
      ...harnesses
        .filter((harness) => ready.has(harness.instanceId))
        .map((harness) => resolveAppModelSelectionState(settings, [harness])),
    ],
    shownTarget: source,
    targetsLacking: (selection) => targetsLackingModel(targets, source, { [key]: selection }),
  });
}

/** Why no selected environment can run a model. Saving skips the ones that lack it. */
export function useScopedModelDisabledReason(
  key: ModelSettingKey,
  settings: UnifiedSettings,
  entries: readonly HarnessInstanceEntry[],
) {
  const gt = useGT();
  const { targets } = useSettingsScope();
  const harnessesByEnvironment = useEnvironmentHarnessesIgnoringCheckedAt();
  return (instanceId: HarnessInstanceId, model: string): string | null => {
    const driver = entries.find((entry) => entry.instanceId === instanceId)?.driverKind;
    const first = targets[0];
    return first !== undefined &&
      targets.every((target) =>
        lacksModel(
          target,
          harnessesByEnvironment.get(target.environmentId),
          key,
          { instanceId, model },
          { settings, driver },
          settings,
        ),
      )
      ? gt`This model is unavailable on ${{ environment: first.label }}. Select that environment to choose its model separately.`
      : null;
  };
}
