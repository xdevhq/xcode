import {
  collectComposerModelMentions,
  type ComposerModelMentionOccurrence,
} from "@xcode/client-runtime/composer-model-mentions";
import { isHarnessSkillUserInvocable } from "@xcode/client-runtime/harnessSkills";
import { pastedSecretReferenceFiles } from "@xcode/client-runtime/secret-request";
import { filePreviewKind } from "@xcode/shared/filePreview";
import { videoMimeType } from "@xcode/shared/video";
import { type M, mSource, msg } from "gt-react-native";
import {
  assistantCitationLabel,
  collectAssistantCitations,
  expandAssistantCitationsForHarness,
} from "@xcode/shared/assistantCitations";
import {
  HARNESS_SEND_TURN_MAX_INPUT_CHARS,
  COMPOSER_CONTEXT_MAX_RECORDS,
  ComposerContextId,
  type ComposerContextRecord,
  OrchestrationMessageContext,
  type ServerHarnessSkill,
  type EnvironmentContextRecord,
  type EnvironmentId,
  type PluginInstallRecord,
} from "@xcode/contracts";
import * as Schema from "effect/Schema";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  isImageReferencesOnly,
  sanitizeComposerContextLabel,
} from "@xcode/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerMathRanges,
  excludeOverlappingRanges,
  type ComposerInlineToken,
} from "@xcode/shared/composerInlineTokens";
import { markdownMathRanges } from "@xcode/shared/markdownMath";

export { reidentifyComposerContext } from "@xcode/shared/composerContextReferences";

const isMessageContext = Schema.is(OrchestrationMessageContext);
const decodeMessageContext = Schema.decodeUnknownOption(OrchestrationMessageContext);

export function assistantCitationDraftWithinLimit(text: string): boolean {
  return (
    text.length <= HARNESS_SEND_TURN_MAX_INPUT_CHARS &&
    expandAssistantCitationsForHarness(text).length <= HARNESS_SEND_TURN_MAX_INPUT_CHARS
  );
}

export function composerContextSendBlockReason(
  context?: OrchestrationMessageContext,
  m: M = mSource,
): string | null {
  if (!context) return null;
  if (context.records.length > COMPOSER_CONTEXT_MAX_RECORDS) {
    return m(
      msg`Remove context items until there are at most ${{ max: COMPOSER_CONTEXT_MAX_RECORDS }}.`,
    );
  }
  return !isMessageContext(context) || decodeMessageContext(context)._tag === "None"
    ? m(msg("This draft has too much context to send. Remove some context items and try again."))
    : null;
}

export function composerMentionPath(source: string, context?: OrchestrationMessageContext) {
  const reference = collectComposerContextReferences(source)[0];
  if (reference) {
    const record = context?.records.find((entry) => entry.contextId === reference.contextId);
    return record?.kind === "mention" && "path" in record ? record.path : null;
  }
  const token = collectComposerInlineTokens(`${source} `, { findMath: markdownMathRanges })[0];
  return token?.type === "mention" && token.source === source ? token.value : null;
}

export interface ComposerDocumentAttachment {
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export function composerDocumentAttachment(
  source: string,
  context?: OrchestrationMessageContext,
): ComposerDocumentAttachment | null {
  const reference = collectComposerContextReferences(source)[0];
  const record = reference
    ? context?.records.find((entry) => entry.contextId === reference.contextId)
    : undefined;
  return composerDocumentAttachmentRecord(record);
}

export function composerDocumentAttachmentRecord(
  record: ComposerContextRecord | undefined,
): ComposerDocumentAttachment | null {
  if (!record || "payload" in record || record.kind !== "file") return null;
  if (videoMimeType(record) !== null) return null;
  const kind = filePreviewKind(record, { richDocuments: false });
  if (kind === "image" || kind === "pdf" || kind === "video") return null;
  return record;
}

export function createComposerContextHistory() {
  const records = new Map<string, ComposerContextRecord>();
  return (text: string, current?: OrchestrationMessageContext) => {
    for (const record of current?.records ?? []) {
      records.delete(record.contextId);
      records.set(record.contextId, record);
    }
    // Recovery drafts can exceed the send cap. Evict undo-only entries, never live payloads.
    const limit = Math.max(COMPOSER_CONTEXT_MAX_RECORDS, current?.records.length ?? 0);
    while (records.size > limit) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
    return referencedComposerContext(text, { version: 1, records: [...records.values()] });
  };
}

/** Same identity as web: one record per machine, so mentioning it again reuses the chip. */
export function environmentComposerContext(
  environmentId: EnvironmentId,
  label: string,
): EnvironmentContextRecord {
  return {
    version: 1,
    kind: "environment",
    contextId: ComposerContextId.make(`environment_${environmentId}`),
    label: sanitizeComposerContextLabel(label, "environment"),
    environmentId,
  };
}

/**
 * Plugin references whose plugin is not installed and enabled in the message's environment.
 * `installed` is null while the registry loads, which marks nothing unavailable yet.
 */
export function unavailablePluginReferenceIds(
  records: ReadonlyArray<ComposerContextRecord> | undefined,
  environmentId: EnvironmentId,
  installed: ReadonlyArray<Pick<PluginInstallRecord, "pluginId" | "enabled">> | null,
): ReadonlySet<string> {
  const unavailable = new Set<string>();
  if (installed === null) return unavailable;
  for (const record of records ?? []) {
    if (record.kind !== "plugin-reference" || !("pluginId" in record)) continue;
    const available =
      record.environmentId === environmentId &&
      installed.some((entry) => entry.pluginId === record.pluginId && entry.enabled);
    if (!available) unavailable.add(record.contextId);
  }
  return unavailable;
}

export function composerSkillLabels(
  skills: ReadonlyArray<
    Pick<ServerHarnessSkill, "name" | "displayName" | "enabled" | "userInvocable">
  >,
) {
  return new Map(
    skills
      .filter(isHarnessSkillUserInvocable)
      .map((skill) => [skill.name, skill.displayName?.trim() || skill.name]),
  );
}

/**
 * Like `$skill`, a typed reference waits for whitespace so `gpt-6` cannot chip on the way to
 * `gpt-6.1`. A complete effort suffix or an existing chip can end without a space.
 */
export function collectComposerModelTokens(
  text: string,
  knownModels: { has(source: string): boolean },
  previous?: {
    readonly value: string;
    readonly tokens: ReadonlyArray<ComposerModelMentionOccurrence>;
  },
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const shift = previous ? text.length - previous.value.length : 0;
  return collectComposerModelMentions(text).filter(
    (mention) =>
      knownModels.has(mention.source) &&
      (/\s/u.test(text[mention.end] ?? "") ||
        mention.effort !== undefined ||
        previous?.tokens.some(
          (token) =>
            token.instanceId === mention.instanceId &&
            token.model === mention.model &&
            (token.start === mention.start ||
              (token.start + shift === mention.start &&
                previous.value.slice(token.start) === text.slice(mention.start))),
        )),
  );
}

export function composerContextEditorTokens(
  text: string,
  tokens: readonly ComposerInlineToken[],
  knownSkills: { has(name: string): boolean },
  modelTokens: ReadonlyArray<ComposerModelMentionOccurrence> = [],
) {
  const references = collectComposerContextReferences(text);
  const citations = collectAssistantCitations(text);
  const secrets = pastedSecretReferenceFiles(text);
  const links = [...references, ...citations, ...secrets];
  const inlineTokens = excludeOverlappingRanges(
    // `$HOME` and other `$name` text that is not one of the provider's skills stays prose.
    tokens.filter((token) => token.type !== "skill" || knownSkills.has(token.value)),
    links,
  );
  const taken = [...inlineTokens, ...links, ...composerMathRanges(text, markdownMathRanges)];
  const models = excludeOverlappingRanges(modelTokens, taken);
  return [
    ...inlineTokens,
    ...references.map((ref) => ({
      type: "context" as const,
      value: ref.label,
      ...ref,
    })),
    ...models.map((mention) => ({
      type: "model" as const,
      value: mention.model,
      ...mention,
    })),
    ...citations.map((ref) => ({
      type: "citation" as const,
      value: assistantCitationLabel(ref.citation),
      ...ref,
    })),
    ...secrets.map((ref) => ({
      type: "secret" as const,
      value: ref.name,
      source: text.slice(ref.start, ref.end),
      start: ref.start,
      end: ref.end,
    })),
  ].sort((a, b) => a.start - b.start);
}

export function referencedComposerContext(text: string, context?: OrchestrationMessageContext) {
  if (!context) return undefined;
  const ids = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  for (const record of context.records) {
    if (
      ids.has(record.contextId) &&
      record.kind === "preview-annotation" &&
      "screenshotContextId" in record &&
      record.screenshotContextId
    ) {
      ids.add(record.screenshotContextId);
    }
  }
  const records = context.records.filter((record) => ids.has(record.contextId));
  if (records.length === 0) return undefined;
  return records.length === context.records.length ? context : { version: 1 as const, records };
}

/** Uploads change attachment ids; keep context bindings attached to the same ordered file. */
export function uploadedComposerContext(
  context: OrchestrationMessageContext | undefined,
  drafts: readonly { readonly id: string }[],
  uploaded: readonly { readonly id?: string }[],
): OrchestrationMessageContext | undefined {
  if (!context) return undefined;
  const ids = new Map(drafts.map((draft, index) => [draft.id, uploaded[index]?.id]));
  return {
    version: 1,
    records: context.records.map((record) =>
      "attachmentId" in record
        ? { ...record, attachmentId: ids.get(record.attachmentId) ?? record.attachmentId }
        : record,
    ),
  };
}

export function serializeComposerMessageForServer(
  composerText: string,
  context: OrchestrationMessageContext | undefined,
): { text: string; context?: OrchestrationMessageContext } {
  const text = isImageReferencesOnly(composerText)
    ? ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
    : composerText;
  return { text, ...(context ? { context } : {}) };
}
