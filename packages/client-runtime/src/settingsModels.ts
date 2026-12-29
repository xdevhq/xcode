import type { EnvironmentId, ProjectId } from "@xcode/contracts/baseSchemas";
import type { ModelSelection } from "@xcode/contracts";
import type { HarnessInstanceId } from "@xcode/contracts";
import type { ServerConfig, ServerHarness } from "@xcode/contracts";
import {
  DEFAULT_SERVER_SETTINGS,
  resolveReportedHarnessEnabled,
  type ServerSettings,
  textGeneratorForSelection,
} from "@xcode/contracts/settings";
import { readCustomModelEntries } from "@xcode/shared/model";
import * as Equal from "effect/Equal";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { resolveHarnessInstanceDisplayName } from "./state/harnessInstanceDisplay.ts";

/** The settings that save a model, on the pages where one row edits every selected environment. */
export type ModelSettingKey =
  | "defaultModelSelection"
  | "fallbackModelSelection"
  | "textGenerationModelSelection";

export interface ModelSettingTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  /** Null until the environment's harness list arrives. */
  readonly harnesses: ReadonlyArray<ServerHarness> | null;
}

/** How a model setting reads while no model is chosen. */
export const UNSET_MODEL_LABELS: Readonly<Record<ModelSettingKey, string | Msg>> = {
  defaultModelSelection: msg("Automatic"),
  fallbackModelSelection: msg({ context: "no fallback model" })`None`,
  textGenerationModelSelection: msg("Automatic"),
};

/**
 * What clearing the setting saves. Text generation has no null: with its default selection, the
 * server writes text with another harness when that one cannot run.
 */
export const unsetModelSetting = (key: ModelSettingKey): ModelSelection | null =>
  DEFAULT_SERVER_SETTINGS[key];

const findHarness = (
  harnesses: ReadonlyArray<ServerHarness> | null,
  instanceId: HarnessInstanceId,
) => harnesses?.find((harness) => harness.instanceId === instanceId);

/** A saved selection can name a model by an alias. */
const findModel = (harness: ServerHarness | undefined, slug: string) =>
  harness?.models.find((model) => model.slug === slug) ??
  harness?.models.find((model) => model.aliases?.includes(slug) === true);

/** Why the harness of a saved model cannot run it, or null when it can. */
export function modelProviderNote(
  harness:
    | { readonly displayName: string; readonly enabled: boolean; readonly isAvailable: boolean }
    | undefined,
  resolve: M = mSource,
): string | null {
  if (!harness) return resolve(msg("This harness is not available on this environment."));
  if (!harness.enabled) return resolve(msg`${{ harness: harness.displayName }} is turned off.`);
  return harness.isAvailable
    ? null
    : resolve(msg`${{ harness: harness.displayName }} is unavailable.`);
}

/** What a model setting's row shows for the selected environments or checkouts. */
export function describeModelSetting(
  targets: ReadonlyArray<ModelSettingTarget>,
  key: ModelSettingKey,
  resolve: M = mSource,
): {
  /** Null when the targets differ or no model is chosen. */
  readonly selection: ModelSelection | null;
  readonly unset: boolean;
  readonly value: string;
  readonly note: string | null;
} {
  const first = targets[0];
  const saved = first?.settings[key] ?? null;
  const mixed = targets.some((target) => !Equal.equals(target.settings[key], saved));
  if (first === undefined || mixed) {
    return {
      selection: null,
      unset: false,
      value: resolve(msg({ context: "values differ across targets" })`Mixed`),
      note: null,
    };
  }
  if (saved === null || Equal.equals(saved, unsetModelSetting(key))) {
    return { selection: null, unset: true, value: resolve(UNSET_MODEL_LABELS[key]), note: null };
  }
  const notes = targets.flatMap((target) => {
    const note = savedModelNote(target, key, saved.instanceId, resolve);
    return note === null ? [] : [{ label: target.label, note }];
  });
  const noted = notes[0];
  return {
    selection: saved,
    unset: false,
    value:
      findModel(findHarness(first.harnesses, saved.instanceId), saved.model)?.name ?? saved.model,
    note:
      noted === undefined
        ? null
        : notes.length === targets.length
          ? noted.note
          : `${noted.label}: ${noted.note}`,
  };
}

/** Why one target cannot run the model saved on it, or null when it can. */
function savedModelNote(
  { projectId, harnesses, settings }: ModelSettingTarget,
  key: ModelSettingKey,
  instanceId: HarnessInstanceId,
  resolve: M,
): string | null {
  if (harnesses === null) return null;
  const generator =
    key === "textGenerationModelSelection"
      ? textGeneratorForSelection(settings, instanceId)
      : undefined;
  if (generator) {
    return modelProviderNote(
      {
        displayName: generator.label || instanceId,
        enabled: generator.enabled,
        isAvailable: true,
      },
      resolve,
    );
  }
  const harness = findHarness(harnesses, instanceId);
  return modelProviderNote(
    harness && {
      displayName: resolveHarnessInstanceDisplayName(harness),
      enabled: resolveReportedHarnessEnabled(settings, projectId, harness),
      isAvailable: harness.availability !== "unavailable",
    },
    resolve,
  );
}

/** Whether `target` can run the model `selection` names on the environment shown in the picker. */
function offersModel(
  target: ModelSettingTarget,
  shown: ModelSettingTarget,
  selection: Pick<ModelSelection, "instanceId" | "model">,
  options: { readonly textGeneration?: boolean },
): boolean {
  const { instanceId, model } = selection;
  const { settings } = target;
  if (options.textGeneration === true) {
    const generator = textGeneratorForSelection(settings, instanceId);
    const shownGenerator = textGeneratorForSelection(shown.settings, instanceId);
    if (generator !== undefined || shownGenerator !== undefined) {
      // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
      return (
        generator?.enabled === true &&
        generator.kind === shownGenerator?.kind &&
        generator.baseUrl === shownGenerator.baseUrl
      );
    }
  }
  if (target.harnesses === null) return true;
  const harness = findHarness(target.harnesses, instanceId);
  if (
    harness === undefined ||
    harness.driver !== findHarness(shown.harnesses, instanceId)?.driver ||
    harness.availability === "unavailable" ||
    !resolveReportedHarnessEnabled(settings, target.projectId, harness) ||
    (options.textGeneration === true && harness.supportsTextGeneration === false)
  ) {
    return false;
  }
  const listed = findModel(harness, model);
  if (options.textGeneration === true && listed?.supportsTextGeneration === false) return false;
  if (listed !== undefined && !listed.isCustom) {
    return (
      settings.harnessModelPreferences?.[instanceId]?.hiddenModels?.includes(listed.slug) !== true
    );
  }
  // The harness's list can lag behind a removed custom model, so the settings decide.
  const config = settings.harnessInstances[instanceId]?.config;
  return (
    harness.driver !== "antigravity" &&
    config !== null &&
    typeof config === "object" &&
    readCustomModelEntries((config as { readonly customModels?: unknown }).customModels).some(
      ({ slug }) => slug === model,
    )
  );
}

/** Whether a target can run a model picked from the list of `shown`. */
export const offersPickedModel =
  (input: {
    readonly textGeneration?: boolean;
    /** The one whose models the picker lists. */
    readonly shown: ModelSettingTarget;
    readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  }) =>
  (target: ModelSettingTarget): boolean =>
    offersModel(target, input.shown, input.selection, input);

/** Keeps the saved model on every target that can't run a picked one, and says which those are. */
export function skipTargetsWithoutModel<
  Target extends {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
    readonly label: string;
  },
>(
  targets: ReadonlyArray<Target>,
  canRun: (target: Target) => boolean,
  resolve: M = mSource,
): {
  /** Whether a target keeps its saved model. */
  readonly keeps: (target: Pick<Target, "environmentId" | "projectId">) => boolean;
  /** To show next to the save, or null when the model goes everywhere. */
  readonly note: string | null;
} {
  const lacking = targets.filter((target) => !canRun(target));
  const note = resolve(
    msg`Model unavailable on ${{ environments: [...new Set(lacking.map(({ label }) => label))].join(", ") }}. Kept the existing selection there.`,
  );
  return {
    keeps: ({ environmentId, projectId }) =>
      lacking.some(
        (target) => target.environmentId === environmentId && target.projectId === projectId,
      ),
    note: lacking.length === 0 ? null : note,
  };
}

const textGenerationConfigs = new WeakMap<ServerConfig, ServerConfig>();

/** The config with only the harnesses and models that write text such as titles. */
export function textGenerationConfig(config: ServerConfig): ServerConfig {
  let filtered = textGenerationConfigs.get(config);
  if (filtered === undefined) {
    filtered = {
      ...config,
      harnesses: config.harnesses.flatMap((harness) =>
        harness.supportsTextGeneration === false
          ? []
          : [
              {
                ...harness,
                models: harness.models.filter((model) => model.supportsTextGeneration !== false),
              },
            ],
      ),
    };
    textGenerationConfigs.set(config, filtered);
  }
  return filtered;
}
