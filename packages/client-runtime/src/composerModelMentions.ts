import { foldSearchText } from "@xcode/shared/path";
import { rankModelPickerSearch, type ModelPickerSearchableModel } from "./modelSearch.ts";
import type { HarnessOptionDescriptor } from "@xcode/contracts";
import { isReasoningSelect, selectableHarnessOptionChoices } from "./modelTraits.ts";
import { excludeOverlappingRanges } from "@xcode/shared/composerInlineTokens";
import { composerCodeBlockRanges } from "@xcode/shared/composerCodeFence";

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Mentions can't contain spaces, so `:`, `/` and `-` split words, as in `@gpt:traex`. */
function mentionSearchQueries(query: string): ReadonlyArray<string> {
  const spaced = foldSearchText(query).replace(/[:/]+/gu, " ").trim();
  const unhyphenated = spaced.replace(/-+/gu, " ").trim();
  // One letter would fill the menu with models and push files out of it.
  if (unhyphenated.replace(/\s+/gu, "").length < 2) return [];
  return unhyphenated === spaced ? [spaced] : [spaced, unhyphenated];
}

// Every word must start a word of the model's names. Fuzzy hits would push files out of the `@` menu.
function everyWordMatcher(words: string): (searchText: string) => boolean {
  const tokens = words
    .split(/\s+/u)
    .map((token) => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(token)}`, "u"));
  return (searchText) => tokens.every((token) => token.test(searchText));
}

/** Tests a match's `searchText` against another query by the rule `rankComposerModelMentions` uses. */
export function composerModelMentionMatcher(query: string): (searchText: string) => boolean {
  const matchers = mentionSearchQueries(query).map(everyWordMatcher);
  return (searchText) => matchers.some((matches) => matches(searchText));
}

/** Returns the models matching an `@` mention, best first. A bare `@` matches none. */
export function rankComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ModelPickerSearchableModel,
): Array<{ readonly candidate: T; readonly searchText: string }> {
  const queries = mentionSearchQueries(query);
  if (queries.length === 0) return [];

  const searchable = candidates.map((candidate) => {
    const model = toSearchable(candidate);
    return {
      candidate,
      model,
      searchText: foldSearchText(
        [
          model.name,
          model.slug,
          model.shortName,
          model.provider,
          model.driverKind,
          model.harnessDisplayName,
        ].join(" "),
      ),
    };
  });
  const matches = new Set<(typeof searchable)[number]>();
  for (const words of queries) {
    const matchesWords = everyWordMatcher(words);
    const literal = searchable.filter(({ searchText }) => matchesWords(searchText));
    for (const match of rankModelPickerSearch(literal, words, ({ model }) => model)) {
      matches.add(match);
    }
  }
  return Array.from(matches, ({ candidate, searchText }) => ({ candidate, searchText }));
}

/** Prompt text naming a provider instance and model for the agent. No `@`, which the editor would turn into a file chip. */
export function formatComposerModelMention(
  instanceId: string,
  model: string,
  effort?: ComposerModelMentionEffort,
): string {
  const reference = `model:${instanceId}/${model}`;
  if (!effort) return reference;
  const encode = (value: string) => encodeURIComponent(value).replaceAll(")", "%29");
  return `${reference} (effort: ${encode(effort.id)}=${encode(effort.value)})`;
}

export type ComposerModelMentionEffort = { readonly id: string; readonly value: string };

export function modelMentionEffortOptions(descriptors?: ReadonlyArray<HarnessOptionDescriptor>) {
  const descriptor = descriptors?.find(isReasoningSelect);
  if (!descriptor) return null;
  const choices = selectableHarnessOptionChoices(descriptor);
  return choices.length ? { id: descriptor.id, choices } : null;
}

export interface ComposerModelMentionOccurrence {
  readonly instanceId: string;
  readonly model: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly effort?: ComposerModelMentionEffort;
}

// Instance ids match HarnessInstanceId; model slugs may contain `/`, as in `opencode/anthropic/opus`.
const INSTANCE_ID = "([a-zA-Z][a-zA-Z0-9_-]*)";
// A curly quote that opens a mention ends it too, as a straight one does. Elsewhere it may belong to a custom slug.
const MODEL_MENTION_PATTERN = new RegExp(
  `(?<![^\\s,(["'])model:${INSTANCE_ID}\\/([^\\s,"']+)` +
    `|(?<=“)model:${INSTANCE_ID}\\/([^\\s,"'”]+)` +
    `|(?<=‘)model:${INSTANCE_ID}\\/([^\\s,"'’]+)`,
  "gu",
);
const CURLY_TAIL = /[.;:!?]*(?:’s|[”’])$/u;
const MODEL_EFFORT_PATTERN = / \(effort: ([^\s=)]+)=([^\s)]+)\)/uy;
const SENTENCE_PUNCTUATION = ".;:!?";
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

// Slugs like `foo(bar)` or `GPT-6.1-Sol[1m]` keep balanced brackets; prose wrapping them does not.
function trimModelSlug(slug: string): string {
  let end = slug.length;
  const open: string[] = [];
  for (let index = 0; index < end; index += 1) {
    const char = slug[index]!;
    const opening = CLOSING_BRACKETS[char];
    if (char === "(" || char === "[") open.push(char);
    else if (opening !== undefined && open.pop() !== opening) end = index;
  }
  while (end > 0 && SENTENCE_PUNCTUATION.includes(slug[end - 1]!)) end -= 1;
  return slug.slice(0, end);
}

/** Finds the `model:<instance>/<model>` references that `formatComposerModelMention` writes. */
export function collectComposerModelMentions(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  if (!text.includes("model:")) return [];
  const occurrences: ComposerModelMentionOccurrence[] = [];
  for (const match of text.matchAll(MODEL_MENTION_PATTERN)) {
    const instanceId = (match[1] ?? match[3] ?? match[5])!;
    const model = trimModelSlug((match[2] ?? match[4] ?? match[6])!);
    if (model.length === 0) continue;
    const start = match.index;
    let end = start + "model:".length + instanceId.length + 1 + model.length;
    MODEL_EFFORT_PATTERN.lastIndex = end;
    const effortMatch = MODEL_EFFORT_PATTERN.exec(text);
    let effort: ComposerModelMentionEffort | undefined;
    if (effortMatch) {
      try {
        effort = {
          id: decodeURIComponent(effortMatch[1]!),
          value: decodeURIComponent(effortMatch[2]!),
        };
        end = MODEL_EFFORT_PATTERN.lastIndex;
      } catch {
        // A malformed suffix stays as ordinary draft text.
      }
    }
    occurrences.push({
      instanceId,
      model,
      source: text.slice(start, end),
      start,
      end,
      ...(effort ? { effort } : {}),
    });
  }
  return occurrences;
}

/**
 * The slugs a mention may name, longest first: as written, then without each closing curly quote
 * or `’s` that ends it. Only a catalog can tell `team’s` the model from the possessive of `team`.
 */
export function modelMentionSlugCandidates(model: string): ReadonlyArray<string> {
  const candidates = [model];
  for (let slug = model; CURLY_TAIL.test(slug);) {
    slug = slug.replace(CURLY_TAIL, "");
    if (slug.length === 0) break;
    candidates.push(slug);
  }
  return candidates;
}

/** `mention` under each of `modelMentionSlugCandidates`; a caller takes the first that is a known model. */
export function composerModelMentionCandidates(
  mention: ComposerModelMentionOccurrence,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  // An effort suffix follows the slug directly, so nothing after the slug can be prose.
  if (mention.effort) return [mention];
  const slugs = modelMentionSlugCandidates(mention.model);
  if (slugs.length === 1) return [mention];
  return slugs.map((model) => {
    const end = mention.end - (mention.model.length - model.length);
    return { ...mention, model, source: mention.source.slice(0, end - mention.start), end };
  });
}

/** The sorted sources of every model `text` may name, for looking them up in a catalog. */
export function composerModelMentionSources(text: string): ReadonlyArray<string> {
  return [
    ...new Set(
      collectComposerModelMentions(text).flatMap((mention) =>
        composerModelMentionCandidates(mention).map((candidate) => candidate.source),
      ),
    ),
  ].sort();
}

const LINK_TAIL = "(?:’s|[.;:!?\\)\\]”’])";

/**
 * Regex source matching the known mention `sources` where `collectComposerModelMentions` and its
 * candidates find them. Native text views run it, so it keeps to syntax ICU and java.util.regex share.
 */
export function modelMentionLinkPattern(sources: ReadonlyArray<string>): string {
  const known = [...sources]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const closed = (open: string, close: string) =>
    `${LINK_TAIL}*(?<=${open}model:[^\\s,"'${open}${close}]{1,256})${close}`;
  // LRM and RLM can open a paragraph whose first word runs against the text direction.
  return `(?<![^\\s,(\\["'“‘\\u200E\\u200F])(?:${known})(?=$|[\\s,"']|${LINK_TAIL}+(?=$|[\\s,"'])|${closed("“", "”")}|${closed("‘", "’")})`;
}

/** Leaves out mentions in fenced code blocks, where the web composer and sent messages show plain code. */
export function collectModelMentionsOutsideCodeBlocks(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const mentions = collectComposerModelMentions(text);
  if (mentions.length === 0) return mentions;
  return excludeOverlappingRanges(mentions, composerCodeBlockRanges(text));
}

/** Writes each model mention as its label, for one-line plain text; an unknown model stays raw. */
export function composerModelMentionsToPlainText(
  text: string,
  labelFor: (source: string, mention: ComposerModelMentionOccurrence) => string | undefined,
): string {
  let result = "";
  let cursor = 0;
  for (const mention of collectModelMentionsOutsideCodeBlocks(text)) {
    for (const candidate of composerModelMentionCandidates(mention)) {
      const label = labelFor(candidate.source, candidate);
      if (label === undefined) continue;
      result += text.slice(cursor, candidate.start) + label;
      cursor = candidate.end;
      break;
    }
  }
  return result + text.slice(cursor);
}
