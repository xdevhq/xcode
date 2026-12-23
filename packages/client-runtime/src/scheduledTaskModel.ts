import {
  isManagedDriverAllowed,
  isHarnessDriverKind,
  resolveReportedHarnessEnabled,
  type ManagedPolicySummary,
  type ModelSelection,
  type ProjectId,
  type ServerHarness,
  type ServerSettings,
} from "@xcode/contracts";
import { normalizeSelectionOptions } from "@xcode/shared/model";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@xcode/shared/projectSettings";

export type ScheduledTaskModelSource = {
  readonly settings: ServerSettings;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
};

/** A saved selection can name a model by an alias, such as Antigravity's default. */
function findModel(harness: ServerHarness, model: string) {
  return (
    harness.models.find((candidate) => candidate.slug === model) ??
    harness.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/**
 * The model a new scheduled task starts on: the project's default, then the environment's, then
 * the first model the picker lists (its default first). Each must be one the task can run.
 */
export function scheduledTaskDefaultModel(
  source: ScheduledTaskModelSource | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  if (!source) return null;
  const { settings, harnesses, managedPolicy } = source;
  const projectId = project?.id ?? null;
  const runnable = (harness: ServerHarness) =>
    (!isHarnessDriverKind(harness.driver) ||
      isManagedDriverAllowed(managedPolicy, harness.driver)) &&
    resolveReportedHarnessEnabled(settings, projectId, harness) &&
    harness.installed &&
    harness.auth.status !== "unauthenticated" &&
    harness.availability !== "unavailable";

  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (!selection) continue;
    const harness = harnesses.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!harness || !runnable(harness)) continue;
    const model = findModel(harness, selection.model);
    if (model?.isLegacy || (!model && harness.driver === "antigravity")) continue;
    return normalizeSelectionOptions(selection, harness.driver, model?.capabilities);
  }

  const listed = harnesses.filter(runnable).flatMap((provider) => {
    const preferences = settings.harnessModelPreferences?.[provider.instanceId];
    const hidden = new Set(preferences?.hiddenModels ?? []);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    return provider.models
      .filter((model) => !model.isLegacy && (model.isCustom || !hidden.has(model.slug)))
      .sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity))
      .map((model) => ({ instanceId: provider.instanceId, model }));
  });
  const fallback = listed.find(({ model }) => model.isDefault) ?? listed[0];
  return fallback ? { instanceId: fallback.instanceId, model: fallback.model.slug } : null;
}
