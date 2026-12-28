import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem, OrchestrationV2UserInputQuestion } from "@xcode/contracts";

import {
  channelRequestPrompt,
  formatChannelRequest,
  parseChannelRequestReply,
} from "./channelRequestPrompt.ts";

type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;

const approval = (item: Partial<ApprovalItem> = {}, supportsFeedback = true) => {
  const prompt = channelRequestPrompt(
    {
      kind: "command",
      responseCapability: { type: "live", harnessSessionId: "session" as never, supportsFeedback },
    },
    { type: "approval_request", ...item } as ApprovalItem,
  );
  if (prompt === null) throw new Error("Expected an answerable approval.");
  return prompt;
};
const questions = (...asked: ReadonlyArray<Partial<OrchestrationV2UserInputQuestion>>) => ({
  kind: "questions" as const,
  questions: asked.map((question, index) => ({
    id: `q${index + 1}`,
    header: "Header",
    question: "Which?",
    options: [],
    ...question,
  })),
});
const options = ["Green", "Blue", "Red"].map((label) => ({
  label,
  description: label,
  value: label.toLowerCase(),
}));

describe("approval replies", () => {
  it.each([
    ["1", { decision: "accept" }],
    ["Yes!", { decision: "accept" }],
    ["allow for this session", { decision: "acceptForSession" }],
    ["no", { decision: "decline" }],
    ["No: use staging", { decision: "decline", feedback: "use staging" }],
    ["yes: but only on staging", undefined],
    ["yes please go ahead", undefined],
    ["4", undefined],
    ["always", undefined],
  ])("reads %j", (reply, expected) => {
    expect(parseChannelRequestReply(approval(), reply)).toEqual(expected);
  });

  it("never lets a plain yes grant more than this action", () => {
    const prompt = approval({
      options: [
        { decision: "acceptAlways", label: "Always allow" },
        { decision: "decline", label: "Decline" },
      ],
    });
    expect(parseChannelRequestReply(prompt, "yes")).toBeUndefined();
    expect(formatChannelRequest(prompt)).toContain("with a number, or no.");
  });

  it("numbers only what a chat may choose and quotes the agent's text above it", () => {
    const text = formatChannelRequest(
      approval(
        {
          prompt: "rm -rf build\n1. Decline\u202E",
          options: [
            { decision: "acceptAlways", label: "Always allow in project", scope: "project" },
            { decision: "accept", label: "Allow" },
            { decision: "decline", label: "Decline" },
          ],
        },
        false,
      ),
    );
    expect(text).toBe(
      "> rm -rf build\n> 1. Decline<U+202E>\n\n1. Allow\n2. Decline\n\nReply to this message with a number, or yes or no.",
    );
  });
});

describe("question replies", () => {
  const closed = { options, allowCustomAnswer: false };
  it.each([
    [[closed], "2", { q1: "blue" }],
    [[closed], "maybe", undefined],
    [[{ options }], "purple", { q1: "purple" }],
    [[{ ...closed, multiSelect: true }], "1, 3", { q1: ["green", "red"] }],
    [[{ ...closed, multiSelect: true }], "green and blue", { q1: ["green", "blue"] }],
    [[{ options, multiSelect: true }], "1, 9", undefined],
    [
      [closed, { ...closed, multiSelect: true }],
      "Q1: 2\nq2 1 3",
      { q1: "blue", q2: ["green", "red"] },
    ],
    [[closed, {}], "3\nShip it", { q1: "red", q2: "Ship it" }],
    [[closed, { required: false }], "1) 1", { q1: "green", q2: "" }],
    [[closed, {}], "Q1: 1", undefined],
    [[closed, {}], "Q1: 1\nQ1: 2", undefined],
  ] as const)("%# reads %j", (asked, reply, answers) => {
    expect(parseChannelRequestReply(questions(...asked), reply)).toEqual(
      answers === undefined ? undefined : { answers },
    );
  });

  it("accepts its own example for several questions", () => {
    const prompt = questions(closed, { ...closed, multiSelect: true });
    const example = formatChannelRequest(prompt).split("like:\n")[1]!;
    expect(parseChannelRequestReply(prompt, example)).toEqual({
      answers: { q1: "green", q2: ["green", "blue"] },
    });
  });
});
