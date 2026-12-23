import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import {
  assertThreadRollbackOutput,
  ROLLBACK_REASONING_TURN,
  ROLLBACK_TURN,
} from "./codex_output.ts";

export function assertClaudeThreadRollbackOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  assertThreadRollbackOutput(result, transcript, [
    ROLLBACK_TURN,
    ROLLBACK_TURN,
    ROLLBACK_REASONING_TURN,
  ]);
  const projection = projectionFor(result, transcript.scenario);
  assert.equal(projection.harnessThreads[0]?.nativeConversationHeadRef, null);
}
