import type { ModelSelection, ProjectId } from "@xcode/contracts";
import { normalizeSelectionOptions } from "@xcode/shared/model";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@xcode/shared/projectSettings";
import {
  findHarnessModel,
  firstListedModel,
  isModelHidden,
  isHarnessRunnable,
  type ModelListSource,
} from "@xcode/shared/listedModels";

export type ScheduledTaskModelSource = ModelListSource;

/**
 * The model a new scheduled task starts on: the project's default, then the environment's, then
 * the first model the picker lists (its default first). Each must be one the task can run and
 * the picker lists; a hidden default falls back within its own harness first.
 */
export function scheduledTaskDefaultModel(
  source: ScheduledTaskModelSource | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  if (!source) return null;
  const { settings, harnesses } = source;
  const projectId = project?.id ?? null;

  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  let hiddenDefaultInstanceId: ModelSelection["instanceId"] | null = null;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (!selection) continue;
    const harness = harnesses.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!harness || !isHarnessRunnable(source, projectId, harness)) continue;
    const model = findHarnessModel(harness, selection.model);
    if (model?.isLegacy || (!model && harness.driver === "antigravity")) continue;
    if (isModelHidden(settings, harness, selection.model)) {
      hiddenDefaultInstanceId ??= harness.instanceId;
      continue;
    }
    return normalizeSelectionOptions(selection, harness.driver, model?.capabilities);
  }
  return firstListedModel(source, projectId, hiddenDefaultInstanceId);
}
