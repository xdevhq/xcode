import type { ProjectId } from "@xcode/contracts/baseSchemas";
import { isManagedDriverAllowed, type ManagedPolicySummary } from "@xcode/contracts";
import type { ModelSelection } from "@xcode/contracts";
import { isHarnessDriverKind } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { resolveReportedHarnessEnabled, type ServerSettings } from "@xcode/contracts/settings";
import { readCustomModelEntries } from "./model.ts";

export type ModelListSource = {
  readonly settings: ServerSettings;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
};

/** A saved selection can name a model by an alias, such as Antigravity's default. */
export function findHarnessModel(harness: ServerHarness, model: string) {
  return (
    harness.models.find((candidate) => candidate.slug === model) ??
    harness.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/**
 * Custom models stay visible even when listed as hidden. Settings reach clients before the
 * refreshed harness list, so a model not reported yet counts as custom once it is saved as one.
 */
export function isModelHidden(
  settings: Pick<ServerSettings, "harnessModelPreferences" | "harnessInstances">,
  harness: ServerHarness,
  model: string,
): boolean {
  const known = findHarnessModel(harness, model);
  const slug = known?.slug ?? model;
  if (!settings.harnessModelPreferences?.[harness.instanceId]?.hiddenModels?.includes(slug)) {
    return false;
  }
  if (known) return !known.isCustom;
  const config = settings.harnessInstances?.[harness.instanceId]?.config as
    | { customModels?: unknown }
    | undefined;
  return !readCustomModelEntries(config?.customModels).some((entry) => entry.slug === slug);
}

export function isHarnessRunnable(
  { settings, managedPolicy }: Omit<ModelListSource, "harnesses">,
  projectId: ProjectId | null,
  harness: ServerHarness,
): boolean {
  return (
    (!isHarnessDriverKind(harness.driver) ||
      isManagedDriverAllowed(managedPolicy, harness.driver)) &&
    resolveReportedHarnessEnabled(settings, projectId, harness) &&
    harness.installed &&
    harness.auth.status !== "unauthenticated" &&
    harness.availability !== "unavailable"
  );
}

/** The first model the picker lists, a harness's default first; `preferred` is tried before the rest. */
export function firstListedModel(
  source: ModelListSource,
  projectId: ProjectId | null,
  preferred: ModelSelection["instanceId"] | null,
): ModelSelection | null {
  const { settings, harnesses } = source;
  const listed = harnesses
    .filter((harness) => isHarnessRunnable(source, projectId, harness))
    .flatMap((harness) => {
      const preferences = settings.harnessModelPreferences?.[harness.instanceId];
      const hidden = new Set(preferences?.hiddenModels ?? []);
      const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
      return harness.models
        .filter((model) => !model.isLegacy && (model.isCustom || !hidden.has(model.slug)))
        .sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity))
        .map((model) => ({ instanceId: harness.instanceId, model }));
    });
  const samePreferred = listed.filter(({ instanceId }) => instanceId === preferred);
  const candidates = samePreferred.length > 0 ? samePreferred : listed;
  const first = candidates.find(({ model }) => model.isDefault) ?? candidates[0];
  return first ? { instanceId: first.instanceId, model: first.model.slug } : null;
}

/** A saved default as it stands, or a model that is still shown when the user hid it. */
export function replaceHiddenModel(
  source: ModelListSource,
  projectId: ProjectId | null,
  selection: ModelSelection | null,
): ModelSelection | null {
  const harness = source.harnesses.find(
    (candidate) => candidate.instanceId === selection?.instanceId,
  );
  return selection && harness && isModelHidden(source.settings, harness, selection.model)
    ? firstListedModel(source, projectId, harness.instanceId)
    : selection;
}
