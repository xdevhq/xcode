import type { AgentFeedbackMode } from "@xcode/contracts";
import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@xcode/harness-core/server/runtimeInstructions";

import {
  XCODEAPP_BROWSER_TOOL_INSTRUCTIONS,
  XCODEAPP_DEVICE_TOOL_INSTRUCTIONS,
  xcodeCodeOrchestrationSections,
} from "@xcode/harness-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface XCodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
}

const normalizeAvailability = (
  availability: boolean | XCodeToolAvailability,
): XCodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: XCodeToolAvailability): string =>
  [
    tools.browser ? XCODEAPP_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? XCODEAPP_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | XCodeToolAvailability = true,
): Record<string, V2AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      xcodeCodeOrchestrationSections(availability.nativeSubagents, {
        themeRouting: true,
        widgetRouting: availability.homeWidgets === true,
      }).map((section, index) => [
        `xcode_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    xcode_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { xcode_tools: { kind: "application", value: tools } } : {}),
  };
}
