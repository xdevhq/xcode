import type { EnvironmentId, ProjectId } from "@xcode/contracts/baseSchemas";
import type { ModelSelection } from "@xcode/contracts";
import {
  isHarnessCheckoutInvestigationCapable,
  isHarnessTextGenerationCapable,
  type ServerHarness,
} from "@xcode/contracts";
import {
  resolveReportedHarnessEnabled,
  textGeneratorForSelection,
  type ServerSettings,
  type SourceControlWritingStyleMode,
  type SourceControlWritingStyleSettings,
} from "@xcode/contracts/settings";
import { type M, msg } from "gt-i18n";

export const SOURCE_CONTROL_WRITING_STYLES: Readonly<
  Record<SourceControlWritingStyleMode, { readonly label: string; readonly description: string }>
> = {
  repo_conventions: {
    label: msg("Repository conventions"),
    description: msg(
      "Commit messages and pull request titles and descriptions match each project's history.",
    ),
  },
  conventional_commits: {
    label: msg("Conventional Commits"),
    description: msg(
      "Conventional Commit prefixes, with short pull request titles and descriptions.",
    ),
  },
  custom: {
    label: msg("Custom instructions"),
    description: msg(
      "Your instructions shape commit messages and pull request titles and descriptions.",
    ),
  },
};

export const CUSTOM_WRITING_PLACEHOLDER = msg(
  "Keep commit subjects under 60 characters. Keep pull request descriptions short and plain.",
);
export const REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER = msg(
  "Show service interfaces before implementations. Skip test files unless they change behavior. Keep summaries to two sentences.",
);

type Target = { readonly settings: ServerSettings };

/** Each part of the writing style, or null where the targets differ. */
export function uniformWritingStyle(targets: readonly Target[]): {
  readonly [Field in keyof SourceControlWritingStyleSettings]:
    | SourceControlWritingStyleSettings[Field]
    | null;
} {
  const uniform = <Field extends keyof SourceControlWritingStyleSettings>(field: Field) => {
    const value = targets[0]?.settings.sourceControlWritingStyle[field];
    return value !== undefined &&
      targets.every((target) => target.settings.sourceControlWritingStyle[field] === value)
      ? value
      : null;
  };
  return {
    mode: uniform("mode"),
    customInstructions: uniform("customInstructions"),
    followChangeRequestTemplates: uniform("followChangeRequestTemplates"),
  };
}

export type SourceControlModelSetting =
  | "sourceControlWriterModelSelection"
  | "reviewGuideModelSelection";

/** Review guides read a checkout over many steps, which not every agent can do. */
export const harnessFitsModelSetting = (
  setting: SourceControlModelSetting,
  harness: ServerHarness,
): boolean =>
  isHarnessTextGenerationCapable(harness) &&
  (setting !== "reviewGuideModelSelection" || isHarnessCheckoutInvestigationCapable(harness));

interface ModelTarget {
  readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
}

const findModel = (harness: ServerHarness | undefined, slug: string) =>
  harness?.models.find((model) => model.slug === slug || model.aliases?.includes(slug));

/** The model's name, or its ID where the environment's harnesses don't list it. */
export function modelSettingName(
  harnesses: readonly ServerHarness[] | undefined,
  selection: ModelSelection,
): string {
  const harness = harnesses?.find(({ instanceId }) => instanceId === selection.instanceId);
  return findModel(harness, selection.model)?.name ?? selection.model;
}

/** The targets that can't run a model picked on another one. */
export function targetsWithoutModel<Target extends ModelTarget>(
  targets: readonly Target[],
  harnessesOf: (environmentId: EnvironmentId) => readonly ServerHarness[] | null,
  setting: SourceControlModelSetting,
  selection: ModelSelection,
): readonly Target[] {
  const candidates = targets.map((target) => ({
    target,
    harness: harnessesOf(target.environment.environmentId)?.find(
      ({ instanceId }) => instanceId === selection.instanceId,
    ),
  }));
  const driver = candidates.find(({ harness }) => harness !== undefined)?.harness?.driver;
  return candidates.flatMap(({ target, harness }) =>
    textGeneratorForSelection(target.settings, selection.instanceId) !== undefined ||
    harness === undefined ||
    harness.driver !== driver ||
    !harness.installed ||
    harness.auth.status === "unauthenticated" ||
    harness.availability === "unavailable" ||
    !harnessFitsModelSetting(setting, harness) ||
    !resolveReportedHarnessEnabled(target.settings, target.projectId, harness) ||
    findModel(harness, selection.model) === undefined ||
    findModel(harness, selection.model)?.supportsTextGeneration === false
      ? [target]
      : [],
  );
}

/** Which targets keep their model because they can't run the picked one, or null when none does. */
export const modelKeptNote = (
  targets: readonly ModelTarget[],
  lacking: readonly ModelTarget[],
  resolve: M,
): string | null => {
  if (lacking.length === 0) return null;
  const environments = [...new Set(lacking.map(({ environment }) => environment.label))].join(", ");
  return resolve(
    lacking.length === targets.length
      ? msg`Model unavailable on ${{ environments }}.`
      : msg`Model unavailable on ${{ environments }}. Kept the existing selection there.`,
  );
};
