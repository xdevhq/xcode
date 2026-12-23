import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertNoExtraAppRunsForHarnessChildren,
  assertHarnessNativeSubagentRootTurns,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  OPENCODE2_SUBAGENT_PROMPT,
  projectionFor,
} from "../shared.ts";

const CHILD_PROMPT = "List the files in the current directory and report their names.";

export function assertOpenCode2SubagentOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertNoExtraAppRunsForHarnessChildren({ projection, expectedAppRuns: 1 });
  assertHarnessNativeSubagentRootTurns(result);
  assertUserMessagesInclude(projection, [OPENCODE2_SUBAGENT_PROMPT]);
  assertAssistantTextIncludes(projection, "hello.txt");

  assert.lengthOf(projection.subagents, 1);
  const subagent = projection.subagents[0]!;
  assert.deepInclude(subagent, {
    origin: "harness_native",
    status: "completed",
    prompt: CHILD_PROMPT,
    title: "List files in current directory",
    runId: projection.runs[0]!.id,
  });
  assert.include(subagent.result ?? "", "hello.txt");
  assert.notInclude(subagent.result ?? "", "<subagent", "the result is the answer, not the tag");
  assert.deepEqual(
    projection.turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : [])),
    ["completed"],
  );
  assert.isFalse(
    projection.turnItems.some(
      (item) => item.type === "dynamic_tool" || item.type === "file_search",
    ),
    "the child's read and glob calls must not land on the parent",
  );

  const child = result.projections.get(subagent.childThreadId!);
  assert.isDefined(child);
  assert.equal(child.thread.lineage.relationshipToParent, "subagent");
  assert.deepEqual(
    child.harnessTurns.map((turn) => turn.status),
    ["completed"],
  );
  const childTurnId = child.harnessTurns[0]?.id;
  assert.isTrue(
    result.domainEvents.some(
      (event) =>
        event.type === "harness-turn.updated" &&
        event.payload.id === childTurnId &&
        event.payload.status === "running" &&
        event.payload.tokenUsage !== undefined,
    ),
    "the child shows context usage while its only turn runs",
  );
  assertUserMessagesInclude(child, [CHILD_PROMPT]);
  assert.isAtLeast(
    child.turnItems.filter((item) => item.type === "dynamic_tool" || item.type === "file_search")
      .length,
    2,
  );
  assertAssistantTextIncludes(child, "hello.txt");
  assert.equal(projection.harnessTurns[0]?.turnTokenUsage?.hasSubagents, true);
}
