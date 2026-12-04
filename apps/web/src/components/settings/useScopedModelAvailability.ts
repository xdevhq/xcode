import {
  type HarnessInstanceId,
  textGeneratorForSelection,
  type UnifiedSettings,
} from "@xcode/contracts";
import { useGT } from "gt-react";

import { mergeEnvironmentSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import {
  applyHarnessInstanceSettings,
  deriveHarnessInstanceEntries,
  type HarnessInstanceEntry,
} from "../../harnessInstances";
import { useEnvironmentHarnesses, useEnvironments } from "../../state/environments";
import { useSettingsScope } from "./SettingsScopeContext";

export function useScopedModelDisabledReason(
  settings: UnifiedSettings,
  entries: readonly HarnessInstanceEntry[],
  textGeneration = false,
) {
  const gt = useGT();
  const { targets } = useSettingsScope();
  const { environments } = useEnvironments();
  const harnessesByEnvironment = useEnvironmentHarnesses();
  return (instanceId: HarnessInstanceId, model: string): string | null => {
    const sourceEntry = entries.find((entry) => entry.instanceId === instanceId);
    const shownGenerator = textGeneratorForSelection(settings, instanceId);
    for (const candidate of targets) {
      const environment = environments.find(
        (entry) => entry.environmentId === candidate.environmentId,
      );
      const unavailable = environment
        ? gt(
            "This model is unavailable on {environment}. Select that environment to choose its model separately.",
            { environment: environment.label },
          )
        : gt(
            "This model is unavailable on a selected environment. Select that environment to choose its model separately.",
          );
      const generator = textGeneratorForSelection(candidate.settings, instanceId);
      if (shownGenerator !== undefined || generator !== undefined) {
        // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
        if (
          !generator?.enabled ||
          generator.kind !== shownGenerator?.kind ||
          generator.baseUrl !== shownGenerator.baseUrl
        ) {
          return unavailable;
        }
        continue;
      }
      const harnesses = harnessesByEnvironment.get(candidate.environmentId);
      if (!environment?.serverConfig || !harnesses) continue;
      const entry = applyHarnessInstanceSettings(
        deriveHarnessInstanceEntries(harnesses),
        candidate.settings,
        candidate.projectId,
      ).find((option) => option.instanceId === instanceId);
      const optionsForInstance = textGeneration
        ? getTextGenerationModelOptionsByInstance
        : getCustomModelOptionsByInstance;
      const options = optionsForInstance(
        mergeEnvironmentSettings(candidate.settings, settings),
        harnesses,
      ).get(instanceId);
      if (
        !entry?.enabled ||
        !entry.isAvailable ||
        entry.driverKind !== sourceEntry?.driverKind ||
        !options?.some((option) => option.slug === model && !option.isUnavailable)
      ) {
        return unavailable;
      }
    }
    return null;
  };
}
