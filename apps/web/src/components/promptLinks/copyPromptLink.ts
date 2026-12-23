import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import { promptLinkSourceControl } from "@xcode/client-runtime/prompt-links";
import { sourceControlClients } from "@xcode/client-runtime/source-control-clients";
import type { EnvironmentProject } from "@xcode/client-runtime/state/shell";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@xcode/shared/composerContextReferences";
import { type ModelSelection, repositoryGroupingKeyOf, type ServerHarness } from "@xcode/contracts";
import { trimMessageText } from "@xcode/shared/model";
import {
  buildNewThreadLink,
  PROMPT_LINK_MAX_PROMPT_LENGTH,
  type PromptLinkRepository,
  sanitizeLinkedPrompt,
} from "@xcode/shared/promptLinks";

import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { draftModelSelectionApplies } from "~/lib/chatThreadActions";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { getMessages, msg } from "gt-react";

/** A link to a prompt where this client runs (see `appLinkBase`), or null when it cannot fit. */
export function promptLinkFor(
  prompt: string,
  context?: {
    readonly repository: PromptLinkRepository | null;
    readonly harness: string | null;
    readonly model: string | null;
  },
): string | null {
  const trimmed = isAttachmentOnlyBootstrapPrompt(prompt) ? "" : trimMessageText(prompt);
  if (trimmed.length > PROMPT_LINK_MAX_PROMPT_LENGTH) return null;
  if (sanitizeLinkedPrompt(trimmed).text.length === 0) return null;
  return buildNewThreadLink({ prompt: trimmed, ...context, origin: window.location.href });
}

export function promptLinkRepositoryOf(
  project: Pick<EnvironmentProject, "repositoryIdentity"> | undefined,
): PromptLinkRepository | null {
  const identity = project?.repositoryIdentity;
  if (identity == null) return null;
  const key = sourceControlClients.canonicalRepositoryKey(repositoryGroupingKeyOf(identity));
  return promptLinkSourceControl.repository(`https://${key}`);
}

export function composerPromptLink(input: {
  readonly target: ComposerThreadTarget;
  readonly project: EnvironmentProject | undefined;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly threadModelSelection: ModelSelection | null;
  readonly threadStarted: boolean;
  readonly withContext: boolean;
}): string | null {
  const draft = useComposerDraftStore.getState().getComposerDraft(input.target);
  if (!draft) return null;
  // A link carries plain text, so context chips become their labels, as on a sent message.
  const prompt = replaceComposerContextReferences(draft.prompt, (reference) => reference.label);
  if (!input.withContext) return promptLinkFor(prompt);
  const selection =
    (draft.activeHarness && draftModelSelectionApplies(draft, input.threadStarted)
      ? draft.modelSelectionByHarness[draft.activeHarness]
      : undefined) ?? input.threadModelSelection;
  const harness = selection
    ? (input.harnesses.find((candidate) => candidate.instanceId === selection.instanceId)?.driver ??
      null)
    : null;
  return promptLinkFor(prompt, {
    repository: promptLinkRepositoryOf(input.project),
    harness,
    model: harness === null ? null : (selection?.model ?? null),
  });
}

export async function copyPromptLink(link: string): Promise<void> {
  const m = await getMessages();
  try {
    await writeTextToClipboard(link);
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not copy the prompt link")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}
