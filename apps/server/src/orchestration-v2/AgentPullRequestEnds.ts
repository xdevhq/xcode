import type { ThreadId } from "@xcode/contracts/baseSchemas";
import { resolveXcodeMcpToolId } from "@xcode/shared/xcodeMcpToolPresentation";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

/** A merge or close command an agent ran, with the pull requests it names. */
export interface AgentPullRequestEnd {
  readonly named: ReadonlySet<number> | "any";
  readonly succeeded: boolean;
}

/**
 * Each thread's merge and close commands, by item. One stays while it runs and, if it succeeded,
 * until the read at its end is done. That read ends the watch without a wake, so a goal must not
 * pause for the watch meanwhile.
 */
export class AgentPullRequestEnds extends Context.Service<
  AgentPullRequestEnds,
  { readonly byThread: Map<ThreadId, Map<string, AgentPullRequestEnd>> }
>()("xcode/orchestration-v2/AgentPullRequestEnds") {}

export const layer = Layer.sync(AgentPullRequestEnds, () => ({ byThread: new Map() }));

export const endsPullRequest = ({ named }: AgentPullRequestEnd, number: number) =>
  named === "any" || named.has(number);

/**
 * The pull requests a `pull_request_merge` call names, or undefined for any other tool. Some
 * providers nest the arguments under `args`.
 */
export const mergeToolCall = (
  toolName: string | null,
  input: unknown,
):
  | {
      readonly named: ReadonlySet<number> | "any";
      readonly auto: boolean;
      readonly repository: string | undefined;
    }
  | undefined => {
  if (resolveXcodeMcpToolId(toolName) !== "pull_request_merge") return undefined;
  const fields = Predicate.isObject(input)
    ? Predicate.isObject(input.args)
      ? input.args
      : input
    : undefined;
  return {
    // A stack merge also merges the layers below the one it names.
    named:
      typeof fields?.number === "number" && fields.stack !== true
        ? new Set([fields.number])
        : "any",
    auto: fields?.auto === true,
    repository: typeof fields?.repository === "string" ? fields.repository : undefined,
  };
};
