import { HarnessDriverKind } from "@xcode/contracts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";

export type CodexSteerUpdate = Extract<
  HarnessAdapter.HarnessAdapterEvent,
  { readonly type: "steer.updated" }
>;

export interface CodexSteerState {
  // Stop can drop a steer after acknowledgement. Only its recorded user message proves delivery.
  pendingSteers?: Map<
    string,
    {
      readonly update: CodexSteerUpdate;
      readonly message: HarnessAdapter.HarnessAdapterTurnMessage;
    }
  >;
  lastRecordedSteer?: HarnessAdapter.HarnessAdapterTurnMessage;
  carriedSteersRecorded?: true;
}

type Turn = Pick<HarnessAdapter.HarnessAdapterTurnInput, "threadId" | "runId" | "message">;

export function recordCodexSteers(
  context: CodexSteerState & { readonly input: Turn; readonly subagent: unknown },
  clientId: string | null | undefined,
): ReadonlyArray<CodexSteerUpdate> {
  if (clientId == null) return [];
  const steer = context.pendingSteers?.get(clientId);
  if (steer !== undefined) {
    context.pendingSteers?.delete(clientId);
    // Codex reads a finished task's notice mid-turn, but the user's prompt still drives Tab suggestions.
    if (steer.message.delegatedCompletion === undefined) context.lastRecordedSteer = steer.message;
    return [{ ...steer.update, status: "completed", atPromptStart: true }];
  }
  // Both item/started and item/completed can report this prompt. A subagent shares its parent's input.
  const { message, threadId, runId } = context.input;
  if (
    context.subagent !== null ||
    context.carriedSteersRecorded ||
    message.carriedSteerMessageIds === undefined ||
    clientId !== message.messageId
  )
    return [];
  context.carriedSteersRecorded = true;
  return message.carriedSteerMessageIds.map((messageId) => ({
    type: "steer.updated",
    driver: HarnessDriverKind.make("codex"),
    threadId,
    runId,
    messageId,
    status: "completed",
  }));
}
