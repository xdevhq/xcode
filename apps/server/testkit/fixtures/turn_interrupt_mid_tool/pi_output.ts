import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import { assertTurnInterruptMidToolOutput } from "./shared_output.ts";

function frameType(frame: unknown): unknown {
  return typeof frame === "object" && frame !== null ? Reflect.get(frame, "type") : undefined;
}

export function assertTurnInterruptMidToolPiOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  const toolStartIndex = transcript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && frameType(entry.frame) === "tool_execution_start",
  );
  const abortIndex = transcript.entries.findIndex(
    (entry) => entry.type === "expect_outbound" && frameType(entry.frame) === "abort",
  );
  assert.isAtLeast(toolStartIndex, 0, "Pi must record the bash tool starting");
  assert.isAbove(abortIndex, toolStartIndex, "Stop must abort after the tool started");

  assertTurnInterruptMidToolOutput(result, transcript);

  const projection = projectionFor(result, transcript.scenario);
  assert.deepEqual(
    projection.harnessTurns.map((turn) => turn.status),
    ["interrupted"],
  );
  assert.equal(projection.harnessTurns[0]?.nativeTurnRef?.strength, "strong");
  assert.deepEqual(
    projection.harnessSessions.map((session) => [session.status, session.lastError]),
    [["stopped", null]],
    "Stop-with-restart retires the Pi process without reporting an error",
  );
}
