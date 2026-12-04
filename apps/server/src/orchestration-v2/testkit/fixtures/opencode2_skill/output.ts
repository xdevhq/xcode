import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  OPENCODE2_SKILL_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCode2SkillOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [OPENCODE2_SKILL_PROMPT]);
  assertAssistantTextIncludes(projection, "MANGO");
  assert.deepEqual(
    projection.harnessTurns.map((turn) => turn.status),
    ["completed"],
  );
}
