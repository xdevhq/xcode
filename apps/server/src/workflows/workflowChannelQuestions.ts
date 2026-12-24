import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const WorkflowChannelReplyReference = Schema.Struct({
  kind: Schema.Literal("workflow"),
  runId: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  waitToken: Schema.NonEmptyString,
});

export type WorkflowChannelReplyReference = typeof WorkflowChannelReplyReference.Type;

export const WorkflowChannelQuestions = Context.Reference<{
  readonly send: (input: {
    readonly chatId: string;
    readonly text: string;
    readonly reference: WorkflowChannelReplyReference;
  }) => Effect.Effect<void>;
}>("xcode/workflows/WorkflowChannelQuestions", {
  defaultValue: () => ({ send: () => Effect.void }),
});

const Choice = Schema.Struct({
  value: Schema.String,
  requireReason: Schema.optionalKey(Schema.Boolean),
});
const Question = Schema.Struct({
  choices: Schema.Array(Schema.String),
  choiceDetails: Schema.optionalKey(Schema.Array(Choice)),
});

const decodeQuestion = Schema.decodeUnknownOption(Question);

export function formatChannelChoices(choices: readonly string[], needReason: ReadonlySet<string>) {
  return choices
    .map(
      (choice, index) =>
        `${index + 1}. ${choice}${needReason.has(choice) ? " (reason required)" : ""}`,
    )
    .join("\n");
}

const replyInstructions = "Reply with the choice number or label. Add a reason after a colon.";

export function formatChannelQuestion(
  title: string,
  choices: readonly string[],
  needReason: ReadonlySet<string>,
) {
  return `${title}\n\n${formatChannelChoices(choices, needReason)}\n\n${replyInstructions}`;
}

export function parseChannelAnswer(request: unknown, text: string) {
  const question = decodeQuestion(request);
  if (question._tag === "None") return null;
  const { choices, choiceDetails } = question.value;
  const needReason = new Set(
    choiceDetails?.filter((detail) => detail.requireReason).map(({ value }) => value),
  );
  const input = text.trim();
  const split = /^([^:\n]+)[:\n]\s*([\s\S]*)$/.exec(input);
  const match = (label: string) => {
    const values = choices.filter((choice) => choice.toLowerCase() === label.toLowerCase());
    const number = /^\d+$/.test(label) ? choices[Number(label) - 1] : undefined;
    if (number !== undefined && !values.includes(number)) values.push(number);
    return values.length === 1 ? values[0] : undefined;
  };
  const fullChoice = match(input);
  const picked = fullChoice ?? (split?.[1] === undefined ? undefined : match(split[1].trim()));
  const reason = fullChoice === undefined ? split?.[2]?.trim() : undefined;
  if (picked === undefined || (needReason.has(picked) && !reason)) {
    return { choices: `${formatChannelChoices(choices, needReason)}\n\n${replyInstructions}` };
  }
  return { answer: { choice: picked, ...(reason ? { reason } : {}) } };
}
