import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import { assertTurnInterruptOutput } from "./codex_output.ts";

export function assertMuseTurnInterruptOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  assertTurnInterruptOutput(result, transcript);
  const outbound = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [entry.frame] : [],
  );
  assert.isTrue(
    outbound.some(
      (frame) =>
        typeof frame === "object" &&
        frame !== null &&
        Reflect.get(frame, "method") === "turn/interrupt",
    ),
    "Stop must reach Muse as turn/interrupt",
  );
  const projection = projectionFor(result, transcript.scenario);
  assert.isFalse(projection.turnItems.some((item) => item.status === "running"));
}
