import type {
  HarnessApprovalDecision,
  HarnessApprovalOption,
  HarnessUserInputAnswers,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@xcode/contracts";

type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;

/** What a chat can answer, or null when only X Code can show or answer it. */
export type ChannelRequestPrompt =
  | {
      readonly kind: "approval";
      readonly item: ApprovalItem;
      readonly options: ReadonlyArray<HarnessApprovalOption>;
      readonly supportsFeedback: boolean;
    }
  | {
      readonly kind: "questions";
      readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
    };

export type ChannelRequestAnswer =
  | { readonly decision: HarnessApprovalDecision; readonly feedback?: string }
  | { readonly answers: HarnessUserInputAnswers };

const defaultApprovalOptions: ReadonlyArray<HarnessApprovalOption> = [
  { decision: "accept", label: "Allow once" },
  { decision: "acceptForSession", label: "Allow for this session" },
  { decision: "decline", label: "Decline" },
];

export function channelRequestPrompt(
  request: Pick<OrchestrationV2RuntimeRequest, "kind" | "responseCapability">,
  item: OrchestrationV2TurnItem | undefined,
): ChannelRequestPrompt | null {
  const { responseCapability } = request;
  if (responseCapability.type === "not_resumable") return null;
  if (request.kind === "user_input") {
    return item?.type === "user_input_request" && item.questions.length > 0
      ? { kind: "questions", questions: item.questions }
      : null;
  }
  if (item?.type !== "approval_request" || responseCapability.type !== "live") return null;
  // Remembering a project approval changes settings, which a chat reply has no permission to do.
  const options = (item.options ?? defaultApprovalOptions).filter(
    (option) => option.scope !== "project",
  );
  return options.length === 0
    ? null
    : {
        kind: "approval",
        item,
        options,
        supportsFeedback: responseCapability.supportsFeedback === true,
      };
}

// These draw as nothing or reorder the text around them, so an approval could read as another one.
const UNDRAWN = /[\0-\x08\x0B-\x1F\x7F-\x9F\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const APPROVAL_HEAD = 1_200;
const APPROVAL_TAIL = 400;
const QUESTION_LIMIT = 1_500;
const DESCRIPTION_LIMIT = 200;

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit).toWellFormed().trimEnd()}…`;

/** Quoted, so text an agent wrote cannot pass for the options below it. */
function quotedApprovalText(text: string) {
  const shown = text.trim().replace(/\r\n?/g, "\n");
  const hidden = shown.length - APPROVAL_HEAD - APPROVAL_TAIL;
  const parts =
    hidden > 0
      ? [
          shown.slice(0, APPROVAL_HEAD),
          `[${hidden} characters not shown. Open X Code to see them.]`,
          shown.slice(-APPROVAL_TAIL),
        ]
      : [shown];
  return parts
    .join("\n")
    .toWellFormed()
    .replace(
      UNDRAWN,
      (character) =>
        `<U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`,
    )
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

const allowsCustomAnswer = (question: OrchestrationV2UserInputQuestion) =>
  question.options.length === 0 || question.allowCustomAnswer !== false;

function questionLines(question: OrchestrationV2UserInputQuestion, heading: string) {
  return [
    `${heading}${clip(question.question, QUESTION_LIMIT)}${question.required === false ? " (optional)" : ""}`,
    ...question.options.map(({ label, description }, index) => {
      const detail = clip(description.replace(/\s+/g, " ").trim(), DESCRIPTION_LIMIT);
      return `${index + 1}. ${label}${detail && detail !== label ? `: ${detail}` : ""}`;
    }),
  ].join("\n");
}

function questionInstructions(questions: ReadonlyArray<OrchestrationV2UserInputQuestion>) {
  const [only] = questions;
  if (questions.length === 1 && only !== undefined) {
    if (only.options.length === 0) return "Reply to this message with your answer.";
    const choice =
      only.multiSelect === true ? 'one or more numbers, like "1, 2"' : "a number from the list";
    return `Reply to this message with ${choice}${allowsCustomAnswer(only) ? ", or type your own answer" : ""}.`;
  }
  const example = questions
    .map(
      (question, index) =>
        `Q${index + 1}: ${question.options.length === 0 ? "your answer" : question.multiSelect === true ? "1, 2" : "1"}`,
    )
    .join("\n");
  return `Reply to this message with one line per question, like:\n${example}`;
}

/** The request's options and how to answer them. `parseChannelRequestReply` reads the answer. */
export function formatChannelRequest(prompt: ChannelRequestPrompt): string {
  if (prompt.kind === "questions") {
    const { questions } = prompt;
    return [
      ...questions.map((question, index) =>
        questionLines(question, questions.length === 1 ? "" : `Q${index + 1}. `),
      ),
      questionInstructions(questions),
    ].join("\n\n");
  }
  const { item, options, supportsFeedback } = prompt;
  const detail = [item.prompt, item.reason]
    .flatMap((text) => (text?.trim() ? [quotedApprovalText(text)] : []))
    .join("\n\n");
  const accept = options.some(({ decision }) => decision === "accept");
  const decline = options.some(({ decision }) => decision === "decline" || decision === "cancel");
  const words = [...(accept ? ["yes"] : []), ...(decline ? ["no"] : [])].join(" or ");
  return [
    ...(detail ? [detail] : []),
    options
      .map(({ label, warning }, index) => `${index + 1}. ${label}${warning ? ` (${warning})` : ""}`)
      .join("\n"),
    `Reply to this message with a number${words ? `, or ${words}` : ""}.${
      supportsFeedback && decline ? ' To say why not, reply "no: your reason".' : ""
    }`,
  ].join("\n\n");
}

const YES = new Set(["yes", "y", "ok", "okay", "allow", "approve", "accept"]);
const NO = new Set(["no", "n", "deny", "decline", "reject"]);
const plain = (text: string) =>
  text
    .trim()
    .replace(/[.!]+$/, "")
    .toLowerCase();

function numberedOrLabelled<Option extends { readonly label: string }>(
  options: ReadonlyArray<Option>,
  text: string,
): Option | "ambiguous" | undefined {
  const labelled = options.filter((option) => plain(option.label) === plain(text));
  if (labelled.length > 1) return "ambiguous";
  if (labelled[0] !== undefined) return labelled[0];
  return /^[1-9]\d*$/.test(plain(text)) ? options[Number(plain(text)) - 1] : undefined;
}

function parseApproval(
  { options, supportsFeedback }: Extract<ChannelRequestPrompt, { readonly kind: "approval" }>,
  text: string,
): ChannelRequestAnswer | undefined {
  const decide = (word: string) => {
    const picked = numberedOrLabelled(options, word);
    if (picked !== undefined) return picked === "ambiguous" ? undefined : picked.decision;
    // A plain yes never grants more than this one action.
    const wanted: ReadonlyArray<HarnessApprovalDecision> = YES.has(plain(word))
      ? ["accept"]
      : NO.has(plain(word))
        ? ["decline", "cancel"]
        : [];
    return wanted.find((decision) => options.some((option) => option.decision === decision));
  };
  const decision = decide(text);
  if (decision !== undefined) return { decision };
  const split = /^([^:\n]+)[:\n]\s*([\s\S]+)$/.exec(text);
  const head = split?.[1] === undefined ? undefined : decide(split[1]);
  const feedback = split?.[2]?.trim();
  // "yes: but only on staging" is a condition the agent would never see, so it is not a yes.
  if (head !== "decline" && head !== "cancel") return undefined;
  return head === "decline" && supportsFeedback && feedback
    ? { decision: head, feedback }
    : { decision: head };
}

function parseQuestion(
  question: OrchestrationV2UserInputQuestion,
  text: string,
): string | ReadonlyArray<string> | undefined {
  const { options } = question;
  if (options.length === 0) return text;
  const valueOf = (word: string) => {
    const picked = numberedOrLabelled(options, word);
    return picked === undefined || picked === "ambiguous"
      ? undefined
      : (picked.value ?? picked.label);
  };
  const single = valueOf(text);
  if (question.multiSelect !== true) {
    return single ?? (allowsCustomAnswer(question) ? text : undefined);
  }
  if (single === undefined && question.required !== true && plain(text) === "none") return [];
  const words = /^[\d\s]+$/.test(text)
    ? text.split(/\s+/)
    : text.split(/\s*(?:[,;&\n]|\band\b)\s*/i);
  const picked = single === undefined ? words.filter(Boolean).map(valueOf) : [single];
  const values = [...new Set(picked.filter((value) => value !== undefined))];
  if (picked.length > 0 && !picked.includes(undefined)) {
    return values.length >= (question.minSelections ?? 1) ? values : undefined;
  }
  const selectionsRequired = question.required === true && question.minSelections !== undefined;
  // Part of the reply named options, so the rest is a typo rather than an answer of its own.
  return values.length === 0 && allowsCustomAnswer(question) && !selectionsRequired
    ? text
    : undefined;
}

const QUESTION_LINE = /^(?:q\s*(\d+)\s*[:.)-]?|(\d+)\s*[:)]|(\d+)\.(?=\s))\s*(.*)$/i;

function parseQuestions(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  text: string,
): HarnessUserInputAnswers | undefined {
  const [only] = questions;
  const replies = new Map<number, string>();
  if (questions.length === 1) {
    replies.set(0, text);
  } else {
    const lines = text.split("\n").flatMap((line) => (line.trim() ? [line.trim()] : []));
    const numbered = lines.map((line) => QUESTION_LINE.exec(line));
    if (numbered.every((line) => line === null)) {
      if (lines.length !== questions.length) return undefined;
      lines.forEach((line, index) => replies.set(index, line));
    } else {
      for (const line of numbered) {
        const index = Number(line?.[1] ?? line?.[2] ?? line?.[3]) - 1;
        if (!(index in questions) || replies.has(index)) return undefined;
        const reply = line?.[4]?.trim();
        if (reply) replies.set(index, reply);
      }
    }
  }
  if (only === undefined || replies.size === 0) return undefined;
  const answers: Record<string, string | ReadonlyArray<string>> = {};
  for (const [index, question] of questions.entries()) {
    const reply = replies.get(index);
    const answer =
      reply === undefined
        ? question.required === false
          ? question.multiSelect === true && question.options.length > 0
            ? []
            : ""
          : undefined
        : parseQuestion(question, reply);
    if (answer === undefined) return undefined;
    answers[question.id] = answer;
  }
  return answers;
}

/** Undefined when the reply is not a clear answer to what `formatChannelRequest` asked. */
export function parseChannelRequestReply(
  prompt: ChannelRequestPrompt,
  reply: string,
): ChannelRequestAnswer | undefined {
  const text = reply.trim();
  if (!text) return undefined;
  if (prompt.kind === "approval") return parseApproval(prompt, text);
  const answers = parseQuestions(prompt.questions, text);
  return answers === undefined ? undefined : { answers };
}
