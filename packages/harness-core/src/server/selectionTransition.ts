import type { ModelSelection, OrchestrationV2HarnessCapabilities } from "@xcode/contracts";

export interface HarnessSelectionTransitionInput {
  readonly current: ModelSelection;
  readonly target: ModelSelection;
  readonly sessionCapabilities: OrchestrationV2HarnessCapabilities;
}

export type HarnessSelectionTransitionPlan =
  | { readonly type: "apply_on_next_turn" }
  | { readonly type: "restart_session" }
  | { readonly type: "create_with_handoff" }
  | { readonly type: "reject"; readonly reason: string };

export function turnScopedSelectionTransition(): HarnessSelectionTransitionPlan {
  return { type: "apply_on_next_turn" };
}

export function acpSelectionTransition(
  input: HarnessSelectionTransitionInput,
): HarnessSelectionTransitionPlan {
  if (
    input.current.model !== input.target.model &&
    !input.sessionCapabilities.sessions.supportsModelSwitchInSession
  ) {
    return {
      type: "reject",
      reason: "The active ACP session does not expose a model-switch capability.",
    };
  }
  return { type: "apply_on_next_turn" };
}
