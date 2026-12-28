import type { HarnessInstanceConfig, HarnessInstanceEnvironmentVariable } from "@xcode/contracts";
import type { SecretReference } from "@xcode/contracts";
import { isSecretReference } from "@xcode/contracts";
import { mSource, msg, type M } from "gt-i18n";

import {
  editHarnessEnvironmentVariable,
  environmentVariableIssueText,
  nextHarnessEnvironmentWithFieldSecret,
  nextHarnessEnvironmentWithFieldValue,
} from "./harnessEnvironmentVariables.ts";
import {
  type HarnessInstanceDescription,
  withHarnessConfig,
  withHarnessEnvironment,
} from "./harnessInstanceSettings.ts";
import { nextHarnessConfigWithFieldValue } from "./harnessSettingsForm.ts";
import {
  isBlankSecretDraft,
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "./secretRequest.ts";

/** One secret of an instance, edited in its own form: a driver field, or a variable under Setup. */
export interface HarnessSecretSetting {
  readonly id: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly placeholder: string | undefined;
  /** False for a Setup variable that is plain text. */
  readonly secret: boolean;
  /** Only a reference or plain text; of a stored secret the client knows just that it is there. */
  readonly saved: string | SecretReference | undefined;
  readonly stored: boolean;
  readonly acceptsReference: boolean;
  readonly managedReason: string | undefined;
  /** An empty value clears it. */
  readonly save: (value: string | SecretReference) => HarnessInstanceConfig;
}

export function harnessConfigSecret(
  { instance, locks }: HarnessInstanceDescription,
  field: HarnessInstanceDescription["configFields"][number],
): HarnessSecretSetting {
  const saved = (instance.config as Record<string, unknown> | undefined)?.[field.key];
  const reference = isSecretReference(saved) ? saved : undefined;
  return {
    id: `config.${field.key}`,
    label: field.label,
    description: field.description,
    placeholder: field.placeholder,
    secret: true,
    saved: reference,
    stored: typeof saved === "string" && saved !== "",
    acceptsReference: field.acceptsSecretReference === true,
    managedReason: locks?.configKeys.has(field.key) ? locks.reason : undefined,
    save: (value) =>
      withHarnessConfig(instance, nextHarnessConfigWithFieldValue(instance.config, field, value)),
  };
}

export const harnessSetupSecrets = ({
  environmentFields,
  instance,
  locks,
}: HarnessInstanceDescription): ReadonlyArray<HarnessSecretSetting> =>
  environmentFields.map((field) => {
    const variable = instance.environment?.find((candidate) => candidate.name === field.name);
    const secret = field.sensitive !== false;
    const text = typeof variable?.value === "string" ? variable.value : "";
    return {
      id: `environment.${field.name}`,
      label: field.label,
      description: field.description,
      placeholder: field.placeholder,
      secret,
      saved: isSecretReference(variable?.value) ? variable.value : secret ? undefined : text,
      stored: variable?.valueRedacted === true || (secret && text !== ""),
      acceptsReference: secret,
      managedReason:
        locks?.wholeEnvironment || locks?.environmentNames.has(field.name)
          ? locks.reason
          : undefined,
      save: (value) =>
        withHarnessEnvironment(
          instance,
          typeof value === "string"
            ? nextHarnessEnvironmentWithFieldValue(instance.environment, field, value)
            : nextHarnessEnvironmentWithFieldSecret(instance.environment, field, value),
        ),
    };
  });

/** Every secret of the instance, for a form that outlives the description it was opened from. */
export const harnessSecretSettings = (
  description: HarnessInstanceDescription,
): ReadonlyArray<HarnessSecretSetting> => [
  ...harnessSetupSecrets(description),
  ...description.configFields
    .filter((field) => field.secret === true)
    .map((field) => harnessConfigSecret(description, field)),
];

export const harnessSecretDraft = (setting: HarnessSecretSetting): SecretSettingDraft =>
  setting.secret
    ? secretSettingDraft(setting.saved)
    : { sourceId: null, text: typeof setting.saved === "string" ? setting.saved : "" };

const invalidReference = (
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: M,
) =>
  sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
  resolve(msg("Enter a valid secret reference."));

/** What saving the form does; `next` is null when nothing was typed, which keeps what is stored. */
export function settleHarnessSecret(
  setting: HarnessSecretSetting,
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: M = mSource,
): { readonly next: HarnessInstanceConfig | null } | { readonly problem: string } {
  if (setting.secret && isBlankSecretDraft(draft)) return { next: null };
  const value = secretSettingDraftValue(draft, sources);
  return value === undefined
    ? { problem: invalidReference(draft, sources, resolve) }
    : { next: setting.save(value) };
}

export interface HarnessVariableForm {
  readonly name: string;
  readonly sensitive: boolean;
  readonly value: SecretSettingDraft;
}

export const harnessVariableForm = (
  original: HarnessInstanceEnvironmentVariable | null,
): HarnessVariableForm => ({
  name: original?.name ?? "",
  sensitive: original?.sensitive ?? true,
  value:
    original?.sensitive === false && typeof original.value === "string"
      ? { sourceId: null, text: original.value }
      : secretSettingDraft(original?.value),
});

const keepsSavedValue = (
  original: HarnessInstanceEnvironmentVariable | null,
  form: HarnessVariableForm,
) =>
  original?.sensitive === true &&
  typeof original.value === "string" &&
  isBlankSecretDraft(form.value);

/** A stored secret keeps its name and lock until a new value is typed with them. */
export const keepsStoredVariable = (
  original: HarnessInstanceEnvironmentVariable | null,
  form: HarnessVariableForm,
): boolean => keepsSavedValue(original, form) && original?.valueRedacted === true;

export function settleHarnessVariable(
  description: HarnessInstanceDescription,
  original: HarnessInstanceEnvironmentVariable | null,
  form: HarnessVariableForm,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: M = mSource,
): { readonly next: HarnessInstanceConfig } | { readonly problem: string } {
  const value = keepsSavedValue(original, form)
    ? null
    : secretSettingDraftValue(form.value, sources);
  if (value === undefined) return { problem: invalidReference(form.value, sources, resolve) };
  const { environment, environmentFieldNames, locks } = description;
  const edited = editHarnessEnvironmentVariable(
    environment,
    original,
    { name: form.name, sensitive: form.sensitive, value },
    { fieldNames: environmentFieldNames, managedNames: locks?.environmentNames },
  );
  return "issue" in edited
    ? { problem: environmentVariableIssueText(edited.issue, locks?.reason, resolve) }
    : { next: description.withEnvironment(edited.environment) };
}

export const withoutHarnessVariable = (
  { environment, withEnvironment }: HarnessInstanceDescription,
  name: string,
): HarnessInstanceConfig =>
  withEnvironment(environment.filter((variable) => variable.name !== name));
