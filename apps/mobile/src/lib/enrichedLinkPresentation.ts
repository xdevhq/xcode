import type {
  ComposerContextRecord,
  EnvironmentId,
  ModelCapabilities,
  ThreadId,
} from "@xcode/contracts";
import {
  composerChipSizeSuffix,
  contextChipIcon,
  contextChipPresentation,
  contextRecordFileName,
  type ContextChipIconRef,
  UNAVAILABLE_CONTEXT_CHIP_PRESENTATION,
} from "./composerChipPresentation";
import type { MessageResolver } from "../i18n/messages";
import {
  collectComposerModelMentions,
  formatComposerModelMention,
  modelMentionEffortOptions,
  type ComposerModelMentionOccurrence,
} from "@xcode/client-runtime/composer-model-mentions";
import type {
  SelectableMarkdownModel,
  SelectableMarkdownSkill,
} from "../native/SelectableMarkdownText.types";
import {
  formatComposerContextHref,
  parseComposerContextHref,
} from "@xcode/shared/composerContextReferences";
import { hasThreadLinks, parseThreadLinkHref } from "@xcode/shared/threadLinks";
import { EXTENSIONLESS_FILE_NAMES } from "@xcode/shared/markdownLinks";

export function enrichedContextLinkPresentation(
  href: string,
  records?: ReadonlyArray<ComposerContextRecord>,
  resolve?: MessageResolver,
): { accent?: string; icon: ContextChipIconRef; label?: string } | undefined {
  const reference = parseComposerContextHref(href);
  if (!reference) return undefined;
  const record = records?.find((candidate) => candidate.contextId === reference.contextId);
  const presentation =
    records && !record
      ? UNAVAILABLE_CONTEXT_CHIP_PRESENTATION
      : contextChipPresentation(reference.kind, record);
  const size = composerChipSizeSuffix(record, resolve);
  return {
    ...(presentation.accent ? { accent: presentation.accent } : {}),
    icon: contextChipIcon(presentation, contextRecordFileName(record)),
    ...(record && size ? { label: `${record.label} · ${size}` } : {}),
  };
}

export function enrichedThreadLinkPresentation(
  href: string,
): { accent?: string; icon: ContextChipIconRef } | undefined {
  if (!parseThreadLinkHref(href)) return undefined;
  const presentation = contextChipPresentation("thread");
  return {
    ...(presentation.accent ? { accent: presentation.accent } : {}),
    icon: contextChipIcon(presentation, ""),
  };
}

export interface ThreadChipTarget {
  readonly href: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly link: boolean;
}

export function threadChipTargets(
  environmentId: EnvironmentId,
  markdown: string,
  records?: ReadonlyArray<ComposerContextRecord>,
): ReadonlyArray<ThreadChipTarget> {
  const targets = new Map<string, ThreadChipTarget>();
  if (hasThreadLinks(markdown)) {
    for (const [, href = ""] of markdown.matchAll(
      /\]\(<?(xcode-thread:\/\/v[12]\/[^\s>)]+)>?\)/g,
    )) {
      const link = parseThreadLinkHref(href);
      if (link) {
        targets.set(href, {
          href,
          environmentId: link.environmentId ?? environmentId,
          threadId: link.threadId,
          link: true,
        });
      }
    }
  }
  for (const record of records ?? []) {
    if (record.kind !== "thread" || !("threadId" in record)) continue;
    const href = formatComposerContextHref("thread", record.contextId);
    targets.set(href, {
      href,
      environmentId: record.environmentId,
      threadId: record.threadId,
      link: false,
    });
  }
  return [...targets.values()];
}

export function enrichedLinkVariantPattern(url: string) {
  return `^${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

const EXTENSIONLESS_FILE_NAME_PATTERN = [...EXTENSIONLESS_FILE_NAMES]
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

const INLINE_FILE_POSITION_PATTERN = String.raw`(?::\d+(?::\d+|-\d+)?|#[Ll]\d+(?:[Cc]\d+|-[Ll]?\d+)?)`;

// Folder and file names take the shared parser's routing punctuation (`(group)/[id]/+page.svelte`).
export const ENRICHED_INLINE_FILE_LINK_REGEX = new RegExp(
  String.raw`^(?!\S*:\/\/)(?:(?:\.{1,2}[\\/]|~[\\/]|\/(?:Users|home|tmp|var|etc|opt|mnt|Volumes|private|root|usr|bin|sbin|lib|lib64|srv|dev|proc|sys|run|boot|media|workspace|workspaces)\/|[A-Za-z]:[\\/])[^\s\x60]+|(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+[\\/])+(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+\.[A-Za-z0-9_-]+|(?:${EXTENSIONLESS_FILE_NAME_PATTERN}))${INLINE_FILE_POSITION_PATTERN}?|[\p{L}\p{M}\p{N}._$+()[\]-]+\.[A-Za-z0-9_-]+${INLINE_FILE_POSITION_PATTERN})$`,
  "u",
);

export function enrichedSkillLinkRegex(skills?: ReadonlyArray<SelectableMarkdownSkill>) {
  const names = [...new Set(skills?.map((skill) => skill.name) ?? [])].filter(Boolean);
  if (names.length === 0) return null;
  names.sort((a, b) => b.length - a.length);
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(
    `(?<![A-Za-z0-9_-])(?<!\\p{Sc})\\p{Sc}(?:${alternatives.join("|")})(?![A-Za-z0-9_-])`,
    "u",
  );
}

export function enrichedSkillReference(
  url: string,
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
) {
  const match = /^\p{Sc}(.+)$/u.exec(url);
  return match ? skills?.find((skill) => skill.name === match[1]) : undefined;
}

export function enrichedSkillInstructionsPath(skill: SelectableMarkdownSkill) {
  return skill.path && !/^[a-z][a-z\d+.-]*:\/\//i.test(skill.path) ? skill.path : undefined;
}

export function buildEnrichedModelReferences(
  harnesses: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly displayName?: string | undefined;
    readonly iconUrl?: string | undefined;
    readonly models: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly provider?: string | undefined;
      readonly capabilities?: ModelCapabilities | null | undefined;
    }>;
  }>,
  sources?: ReadonlySet<string>,
): ReadonlyArray<SelectableMarkdownModel> {
  const variants = new Map<string, ComposerModelMentionOccurrence[]>();
  for (const source of sources ?? []) {
    const occurrence = collectComposerModelMentions(source)[0];
    if (!occurrence || occurrence.source !== source) continue;
    const key = formatComposerModelMention(occurrence.instanceId, occurrence.model);
    const previous = variants.get(key);
    if (previous) previous.push(occurrence);
    else variants.set(key, [occurrence]);
  }
  return harnesses.flatMap((harness) =>
    harness.models.flatMap((model) => {
      const source = formatComposerModelMention(harness.instanceId, model.slug);
      const mentions = variants.get(source);
      if (sources && !mentions) return [];
      const qualifier = model.provider?.trim();
      const label = qualifier
        ? model.name
            .replace(
              new RegExp(
                `^${qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[.:/-]\\s*|\\s+)`,
                "iu",
              ),
              "",
            )
            .trim() || model.name
        : model.name;
      const presentation = {
        source,
        label,
        harnessLabel: qualifier || harness.displayName || harness.instanceId,
        driver: harness.driver,
        iconUrl: harness.iconUrl,
      };
      if (!mentions) return [presentation];
      const effort = modelMentionEffortOptions(model.capabilities?.optionDescriptors);
      return mentions.map((mention) => {
        const value = mention.effort?.value;
        const effortLabel =
          value && effort?.id === mention.effort?.id
            ? (effort?.choices.find((choice) => choice.id === value)?.label ?? value)
            : value;
        return {
          ...presentation,
          source: mention.source,
          label: effortLabel ? `${label} · ${effortLabel}` : label,
        };
      });
    }),
  );
}

export function enrichedModelLinkRegex(models?: ReadonlyArray<SelectableMarkdownModel>) {
  if (!models?.length) return null;
  const alternatives = models
    .map((model) => model.source)
    .sort((a, b) => b.length - a.length)
    .map((source) => source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // LRM and RLM can open a paragraph whose first word runs against the text direction.
  return new RegExp(
    `(?<![^\\s,(\\["'\\u200E\\u200F])(?:${alternatives.join("|")})(?=$|[\\s,"']|[.;:!?\\)\\]]+(?=$|[\\s,"']))`,
    "u",
  );
}

export function enrichedModelReference(
  source: string,
  models?: ReadonlyArray<SelectableMarkdownModel>,
) {
  return models?.find((model) => model.source === source);
}

export function enrichedModelDetails(model: SelectableMarkdownModel) {
  return `${model.harnessLabel}\n${model.source}`;
}

export function enrichedTextLinkRegex(
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
  models?: ReadonlyArray<SelectableMarkdownModel>,
) {
  const patterns = [enrichedSkillLinkRegex(skills), enrichedModelLinkRegex(models)]
    .filter((pattern) => pattern !== null)
    .map((pattern) => `(?:${pattern.source})`);
  return patterns.length ? new RegExp(patterns.join("|"), "u") : null;
}
