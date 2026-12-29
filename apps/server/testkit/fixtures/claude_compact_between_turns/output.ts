import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertSemanticProjectionIntegrity, projectionFor } from "../shared.ts";
import { claudeCompactRuns } from "../claude_compact_after_peer_turn/output.ts";

export function assertClaudeCompactBetweenTurnsOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assert.deepEqual(
    claudeCompactRuns(projection).map(({ fromUser, status, compactions }) => ({
      fromUser,
      status,
      compactions,
    })),
    [
      { fromUser: true, status: "completed", compactions: [] },
      { fromUser: false, status: "completed", compactions: [[27445, 1192]] },
    ],
  );
}
