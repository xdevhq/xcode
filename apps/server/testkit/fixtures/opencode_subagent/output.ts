import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertExecutionNodeKinds,
  assertNoExtraAppRunsForHarnessChildren,
  assertRunHarnessTurnCardinality,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  OPENCODE_SUBAGENT_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCodeSubagentOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertExecutionNodeKinds(projection, ["root_turn", "subagent", "assistant_message"]);
  assertTurnItemTypes(projection, ["user_message", "subagent", "assistant_message"]);
  assertRunHarnessTurnCardinality({ projection, rootRunCount: 1 });
  assertNoExtraAppRunsForHarnessChildren({ projection, expectedAppRuns: 1 });
  assertUserMessagesInclude(projection, [OPENCODE_SUBAGENT_PROMPT]);
  assertAssistantTextIncludes(projection, "PARENT_OK");

  assert.lengthOf(projection.subagents, 1);
  assert.lengthOf(result.shellSnapshot.threads, 2);
  const subagent = projection.subagents[0];
  assert.isDefined(subagent);
  assert.equal(subagent.origin, "harness_native");
  assert.equal(subagent.createdBy, "agent");
  assert.equal(subagent.driver, "opencode");
  assert.equal(subagent.status, "completed");
  assert.equal(subagent.prompt, "Respond exactly CHILD_OK.");
  assert.include(subagent.result ?? "", "CHILD_OK");
  assert.isNotNull(subagent.childThreadId);
  assert.isNotNull(subagent.harnessThreadId);
  assert.isNotNull(subagent.nativeTaskRef);
  assert.isNotNull(subagent.completedAt);
  if (subagent.childThreadId === null || subagent.harnessThreadId === null) {
    throw new Error("OpenCode subagent is missing its child thread identity");
  }

  const harnessThread = projection.harnessThreads.find(
    (thread) => thread.id === subagent.harnessThreadId,
  );
  assert.isDefined(harnessThread);
  assert.equal(harnessThread.appThreadId, subagent.childThreadId);
  assert.equal(harnessThread.ownerNodeId, subagent.id);

  const childProjection = result.projections.get(subagent.childThreadId);
  assert.isDefined(childProjection);
  assert.equal(childProjection.thread.lineage.parentThreadId, projection.thread.id);
  assert.equal(childProjection.thread.lineage.relationshipToParent, "subagent");
  assert.equal(childProjection.thread.activeHarnessThreadId, harnessThread.id);
  assert.lengthOf(childProjection.runs, 0);
  assert.lengthOf(childProjection.harnessThreads, 1);
  assert.lengthOf(childProjection.harnessTurns, 1);
  assert.equal(childProjection.harnessTurns[0]?.status, "completed");
  assertExecutionNodeKinds(childProjection, ["root_turn", "assistant_message"]);
  assertTurnItemTypes(childProjection, ["user_message", "assistant_message"]);
  assertUserMessagesInclude(childProjection, ["Respond exactly CHILD_OK."]);
  assertAssistantTextIncludes(childProjection, "CHILD_OK");
}
