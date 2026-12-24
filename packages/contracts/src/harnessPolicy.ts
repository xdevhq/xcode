import {
  ChatImageAttachment,
  ChatFileAttachment,
  HARNESS_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const HarnessApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type HarnessApprovalPolicy = typeof HarnessApprovalPolicy.Type;

export const HarnessSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type HarnessSandboxMode = typeof HarnessSandboxMode.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** Whether `mode` grants the agent more than `ceiling`; no ceiling allows every mode. */
export const isRuntimeModeAbove = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): boolean =>
  ceiling !== undefined && RUNTIME_MODE_RANK[mode] > RUNTIME_MODE_RANK[ceiling];

export const HarnessInteractionMode = Schema.Literals(["default", "plan"]);
export type HarnessInteractionMode = typeof HarnessInteractionMode.Type;
export const DEFAULT_HARNESS_INTERACTION_MODE: HarnessInteractionMode = "default";

export const HarnessRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
export type HarnessRequestKind = typeof HarnessRequestKind.Type;

export const HarnessApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);
export type HarnessApprovalDecision = typeof HarnessApprovalDecision.Type;

// Why an approval reached the user although the thread runs with full access:
// the user's own ask rule, or a check the provider enforces even when bypassed.
export const HarnessApprovalFullAccessOverride = Schema.Literals(["ask_rule", "harness_check"]);
export type HarnessApprovalFullAccessOverride = typeof HarnessApprovalFullAccessOverride.Type;

export const HarnessApprovalOption = Schema.Struct({
  decision: HarnessApprovalDecision,
  label: TrimmedNonEmptyString,
  warning: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optionalKey(Schema.Literal("project")),
});
export type HarnessApprovalOption = typeof HarnessApprovalOption.Type;

/**
 * What an approval to run a repository's push hooks names. Clients show it as the request's
 * details; the item's `prompt` stays the whole question in one sentence.
 */
export const HarnessApprovalPushHooks = Schema.Struct({
  branch: Schema.String,
  /** Hook files, relative to the checkout when they are in it. */
  files: Schema.Array(Schema.String),
  /** Hooks Git's configuration defines. */
  commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
});
export type HarnessApprovalPushHooks = typeof HarnessApprovalPushHooks.Type;

export const HarnessUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type HarnessUserInputAnswers = typeof HarnessUserInputAnswers.Type;

export const UserInputAttachments = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Union([ChatImageAttachment, ChatFileAttachment])).pipe(
    Schema.check(Schema.isMaxLength(HARNESS_SEND_TURN_MAX_ATTACHMENTS)),
  ),
);
export type UserInputAttachments = typeof UserInputAttachments.Type;

export const OrchestrationV2ChannelSender = Schema.Struct({
  kind: Schema.Literal("imessage"),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type OrchestrationV2ChannelSender = typeof OrchestrationV2ChannelSender.Type;

export const UserInputAttachmentAnswerPayload = Schema.Struct({
  channelSender: Schema.optionalKey(OrchestrationV2ChannelSender),
  requestId: TrimmedNonEmptyString,
  questionTextById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  answers: HarnessUserInputAnswers,
  attachmentsByQuestionId: UserInputAttachments,
});
export type UserInputAttachmentAnswerPayload = typeof UserInputAttachmentAnswerPayload.Type;
