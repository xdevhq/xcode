import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  withMessageSenderNote,
  type ChatAttachment,
  getHarnessAttachmentLimitError,
  HARNESS_SEND_TURN_MAX_INPUT_CHARS,
  type OrchestrationV2Run,
} from "@xcode/contracts";
import type { HarnessAdapterSessionRuntime } from "@xcode/harness-core/server/HarnessAdapter";
import { projectComposerContextForHarness } from "@xcode/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isHarnessCommand } from "./runOutput.ts";
import { isSlashCommand } from "@xcode/shared/composerTrigger";
import { modelSelectionsEqual } from "@xcode/shared/model";
import { hasClaudeSkillMention } from "../harness/Drivers/ClaudeSkillDispatch.ts";

type PromptPart = Parameters<typeof withMessageSenderNote>[0] &
  Pick<OrchestrationV2ConversationMessage, "text" | "context" | "createdBy">;

const promptPartText = (
  part: PromptPart,
  previousCreatedBy: PromptPart["createdBy"] | undefined,
) => {
  const text = withMessageSenderNote(
    part,
    projectComposerContextForHarness({
      text: part.text,
      records: part.context?.records ?? [],
    }),
  );
  return part.createdBy === "user" && previousCreatedBy === "agent"
    ? `User message:\n${text}`
    : text;
};

const canJoinPrompt = (message: OrchestrationV2ConversationMessage) =>
  message.delegatedCompletion === undefined &&
  message.notification === undefined &&
  !isSlashCommand(message) &&
  !isHarnessCommand(message);

/** Adds the queued steers waiting for `run` to its first prompt, in order, while they fit. */
export const joinWaitingSteers = Effect.fn("HarnessTurnStartService.joinWaitingSteers")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly harnessMessage: OrchestrationV2ConversationMessage;
    readonly promptText: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly session: HarnessAdapterSessionRuntime;
  }) {
    const { run, session } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const steers: Array<{
      readonly queued: OrchestrationV2Run;
      readonly message: OrchestrationV2ConversationMessage;
    }> = [];
    let { promptText, attachments } = input;
    if (!canJoinPrompt(input.harnessMessage)) return { steers, promptText, attachments };
    const { thread, runs } = yield* store.getThreadRecords(run.threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const waiting = runs
      .filter((queued) => queued.steerWhenReadyRunId === run.id)
      .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
    if (waiting.length === 0) return { steers, promptText, attachments };
    const messages = yield* store.getMessagesById(
      run.threadId,
      waiting.map((queued) => queued.userMessageId),
    );
    let previous = input.harnessMessage;
    for (const queued of waiting) {
      const message = messages.get(queued.userMessageId);
      if (
        message === undefined ||
        !canJoinPrompt(message) ||
        queued.freshContext === true ||
        queued.outputSchema !== undefined ||
        !modelSelectionsEqual(
          (message.followsThreadSelection === true ? thread : queued).modelSelection,
          run.modelSelection,
        ) ||
        // Claude expands one skill per message, so a steer naming one keeps its own turn.
        (session.driver === "claudeAgent" && hasClaudeSkillMention(message.text))
      )
        break;
      const text = promptPartText(
        withMessageReferences(message, session, false),
        previous.createdBy,
      );
      const joined = [promptText, text].filter((part) => part !== "").join("\n\n");
      const files = [...attachments, ...message.attachments];
      if (
        joined.length > HARNESS_SEND_TURN_MAX_INPUT_CHARS ||
        getHarnessAttachmentLimitError(files) !== undefined
      )
        break;
      promptText = joined;
      attachments = files;
      previous = message;
      steers.push({ queued, message });
    }
    return { steers, promptText, attachments };
  },
);

export const restartSteerPrompt = Effect.fn("HarnessTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly harnessMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: HarnessAdapterSessionRuntime;
  }) {
    const { attempt, harnessMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(harnessMessage) &&
      !isHarnessCommand(harnessMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.harnessInstanceId === attempt.harnessInstanceId &&
          previous.harnessThreadId === attempt.harnessThreadId,
      )
        ? (yield* store.getThreadRecords(harnessMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.harnessThreadId === attempt.harnessThreadId &&
              item.messageId !== harnessMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [withMessageReferences(item, input.session, false)]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const promptMessages = [...carriedSteers, harnessMessage];
    const promptText = promptMessages
      .map((part, index) => promptPartText(part, promptMessages[index - 1]?.createdBy))
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
