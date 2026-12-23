import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import { assertMultiTurnOutput } from "./codex_output.ts";

export function assertMuseMultiTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  assertMultiTurnOutput(result, transcript);
  const projection = projectionFor(result, transcript.scenario);
  assert.isTrue(
    projection.turnItems.every((item) =>
      ["user_message", "assistant_message", "reasoning", "checkpoint"].includes(item.type),
    ),
    `unexpected rows: ${projection.turnItems.map((item) => item.type).join(", ")}`,
  );
  assert.lengthOf(projection.harnessThreads, 1);
}
