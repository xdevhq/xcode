import type { HarnessInstanceConfig } from "@xcode/contracts";

import { type ArgumentRow, commandArgumentsEqual } from "./argumentRows.ts";
import {
  type HarnessInstanceDescription,
  withHarnessAccentColor,
  withHarnessConfig,
  withHarnessDisplayName,
} from "./harnessInstanceSettings.ts";
import {
  configuredCommandArgs,
  nextHarnessConfigWithFieldValue,
  readHarnessConfigString,
} from "./harnessSettingsForm.ts";
import { normalizeHarnessAccentColor } from "./state/harnessInstanceDisplay.ts";

const HEX_COLOR = /^#[\da-f]{6}$/i;

/** A text setting of the instance page: one of its own, or a driver field by key. */
export type HarnessTextId = "displayName" | "accentColor" | `config.${string}`;

/**
 * Text typed on an instance's page and not saved yet. It holds only what differs from the saved
 * settings, and is applied to the latest ones, so a switch saved meanwhile is kept.
 */
export interface HarnessInstanceDraft {
  readonly texts: Readonly<Partial<Record<HarnessTextId, string>>>;
  readonly args: ReadonlyArray<ArgumentRow> | null;
  /** Changes when a text is replaced from outside its input, which then has to be mounted again. */
  readonly revision: number;
}

export const EMPTY_HARNESS_DRAFT: HarnessInstanceDraft = { texts: {}, args: null, revision: 0 };

export const hasHarnessDraft = ({ texts, args }: HarnessInstanceDraft): boolean =>
  args !== null || Object.keys(texts).length > 0;

export const clearedHarnessDraft = ({ revision }: HarnessInstanceDraft) => ({
  ...EMPTY_HARNESS_DRAFT,
  revision: revision + 1,
});

export function savedHarnessText(instance: HarnessInstanceConfig, id: HarnessTextId): string {
  if (id === "displayName") return instance.displayName ?? "";
  if (id === "accentColor") return normalizeHarnessAccentColor(instance.accentColor) ?? "";
  return readHarnessConfigString(instance.config, id.slice("config.".length));
}

export function withHarnessDraftText(
  draft: HarnessInstanceDraft,
  instance: HarnessInstanceConfig,
  id: HarnessTextId,
  text: string,
): HarnessInstanceDraft {
  const { [id]: _previous, ...rest } = draft.texts;
  return {
    ...draft,
    texts: text === savedHarnessText(instance, id) ? rest : { ...rest, [id]: text },
  };
}

/** Drops one text, such as a typed color once a swatch is picked. */
export function withoutHarnessDraftText(
  draft: HarnessInstanceDraft,
  id: HarnessTextId,
): HarnessInstanceDraft {
  const { [id]: _dropped, ...texts } = draft.texts;
  return { ...draft, texts, revision: draft.revision + 1 };
}

const savedArgumentRows = (instance: HarnessInstanceConfig): ReadonlyArray<ArgumentRow> =>
  configuredCommandArgs(instance.config).map((value, index) => ({
    id: `${index}:${value}`,
    value,
  }));

export const harnessArgumentRows = (
  draft: HarnessInstanceDraft,
  instance: HarnessInstanceConfig,
): ReadonlyArray<ArgumentRow> => draft.args ?? savedArgumentRows(instance);

export function withHarnessDraftArguments(
  draft: HarnessInstanceDraft,
  instance: HarnessInstanceConfig,
  rows: ReadonlyArray<ArgumentRow>,
): HarnessInstanceDraft {
  const saved = savedArgumentRows(instance);
  const unchanged =
    rows.length === saved.length &&
    rows.every((row, index) => row.id === saved[index]?.id && row.value === saved[index]?.value);
  return { ...draft, args: unchanged ? null : rows };
}

/** The texts that cannot be saved. An empty one clears its setting, and a locked one is left out. */
export function harnessDraftProblems(
  draft: HarnessInstanceDraft,
  { configFields, locks }: Pick<HarnessInstanceDescription, "configFields" | "locks">,
): ReadonlySet<HarnessTextId> {
  const problems = new Set<HarnessTextId>();
  const color = draft.texts.accentColor?.trim();
  if (color && !HEX_COLOR.test(color)) problems.add("accentColor");
  for (const field of configFields) {
    if (locks?.configKeys.has(field.key)) continue;
    const text = draft.texts[`config.${field.key}`];
    if (text !== undefined && text.trim() !== "" && field.accepts?.(text) === false) {
      problems.add(`config.${field.key}`);
    }
  }
  return problems;
}

/** The latest saved instance with the draft on top. Fields no longer shown, or locked, stay as saved. */
export function applyHarnessDraft(
  draft: HarnessInstanceDraft,
  {
    instance,
    configFields,
    hasCommandArguments,
    locks,
  }: Pick<
    HarnessInstanceDescription,
    "instance" | "configFields" | "hasCommandArguments" | "locks"
  >,
): HarnessInstanceConfig {
  const { texts, args } = draft;
  let next = instance;
  if (texts.displayName !== undefined) next = withHarnessDisplayName(next, texts.displayName);
  if (texts.accentColor !== undefined) next = withHarnessAccentColor(next, texts.accentColor);
  for (const field of configFields) {
    const text = texts[`config.${field.key}`];
    if (text === undefined || locks?.configKeys.has(field.key)) continue;
    next = withHarnessConfig(next, nextHarnessConfigWithFieldValue(next.config, field, text));
  }
  if (args !== null && hasCommandArguments && !locks?.configKeys.has("commandArgs")) {
    const commandArgs = args.map((row) => row.value);
    if (!commandArgumentsEqual(commandArgs, configuredCommandArgs(next.config))) {
      next = withHarnessConfig(next, {
        ...(next.config as Record<string, unknown> | undefined),
        commandArgs,
      });
    }
  }
  return next;
}
