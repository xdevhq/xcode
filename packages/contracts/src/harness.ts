import * as Schema from "effect/Schema";
import { IsoDateTime, HarnessThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ThreadId } from "./baseSchemas.ts";
import {
  getHarnessAttachmentLimitError,
  HARNESS_SEND_TURN_MAX_INPUT_CHARS,
  ChatAttachment,
} from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { HarnessInteractionMode } from "./harnessPolicy.ts";
import { SignInUrl } from "./harnessSetup.ts";

export const HarnessSendTurnInput = Schema.Struct({
  threadId: ThreadId,
  /** Internal recovery: permits empty turns only for adapters supporting promptless continuation. */
  continuation: Schema.optional(Schema.Boolean),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(HARNESS_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(
      Schema.makeFilter((attachments) => getHarnessAttachmentLimitError(attachments) ?? true),
    ),
  ),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(HarnessInteractionMode),
});
export type HarnessSendTurnInput = typeof HarnessSendTurnInput.Type;

export const HarnessUploadFeedbackInput = Schema.Struct({
  threadId: ThreadId,
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type HarnessUploadFeedbackInput = typeof HarnessUploadFeedbackInput.Type;

export const HarnessUploadFeedbackResult = Schema.Struct({
  feedbackId: TrimmedNonEmptyString,
});
export type HarnessUploadFeedbackResult = typeof HarnessUploadFeedbackResult.Type;

const McpServerName = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

/** One of an agent's MCP servers, in the thread whose session asked for a sign-in. */
export const HarnessMcpSignInStartInput = Schema.Struct({
  threadId: ThreadId,
  harnessThreadId: HarnessThreadId,
  server: McpServerName,
});
export type HarnessMcpSignInStartInput = typeof HarnessMcpSignInStartInput.Type;

export const HarnessMcpSignInStartResult = Schema.Struct({
  /** The page to approve the sign-in on; null when the server needs none any more. */
  authorizationUrl: Schema.NullOr(SignInUrl),
  /** The environment's time when it found the server already signed in. */
  signedInAt: Schema.NullOr(IsoDateTime),
});
export type HarnessMcpSignInStartResult = typeof HarnessMcpSignInStartResult.Type;

export const HarnessMcpSignInCompleteInput = Schema.Struct({
  ...HarnessMcpSignInStartInput.fields,
  /** The address the browser was sent to after approving, usually a localhost page. */
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type HarnessMcpSignInCompleteInput = typeof HarnessMcpSignInCompleteInput.Type;

export const HarnessMcpSignInCompleteResult = Schema.Struct({
  /** The environment's time, so a later notice that needs a sign-in again offers one. */
  signedInAt: IsoDateTime,
});
export type HarnessMcpSignInCompleteResult = typeof HarnessMcpSignInCompleteResult.Type;

/** Safe to show: never carries the callback URL, codes or tokens. */
export class HarnessMcpSignInError extends Schema.TaggedError<HarnessMcpSignInError>()(
  "HarnessMcpSignInError",
  {
    server: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Why a server of settings.json hasn't moved to Resources. `needs-https`: it sends a header or
 * sign-in over plain HTTP to another machine; `not-supported`: Resources can't hold one of its names
 * or values; `failed`: something else went wrong, and the next start tries again.
 */
export const McpServerNotMovedReason = Schema.Literals([
  "needs-https",
  "not-supported",
  "limit-reached",
  "failed",
]);
export type McpServerNotMovedReason = typeof McpServerNotMovedReason.Type;

/** The servers settings.json still holds that couldn't move, by name. */
export const McpServersNotMoved = Schema.Struct({
  reasons: Schema.Record(Schema.String, McpServerNotMovedReason),
});
export type McpServersNotMoved = typeof McpServersNotMoved.Type;

/** Each configured server's icon, by its name and by the name its tools carry in a transcript. */
export const McpServerIcons = Schema.Struct({
  icons: Schema.Record(Schema.String, Schema.String),
});
export type McpServerIcons = typeof McpServerIcons.Type;

export class HarnessUploadFeedbackError extends Schema.TaggedError<HarnessUploadFeedbackError>()(
  "HarnessUploadFeedbackError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to upload feedback for thread ${this.threadId}.`;
  }
}
