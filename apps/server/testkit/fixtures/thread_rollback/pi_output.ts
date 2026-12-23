import { assert } from "@effect/vitest";
import type { HarnessReplayTranscript } from "@xcode/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import { assertThreadRollbackOutput, ROLLBACK_REASONING_TURN } from "./codex_output.ts";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function outboundOfType(transcript: HarnessReplayTranscript, type: string) {
  return transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" && field(entry.frame, "type") === type ? [entry.frame] : [],
  );
}

export function assertPiThreadRollbackOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: HarnessReplayTranscript,
) {
  assertThreadRollbackOutput(result, transcript, [
    ROLLBACK_REASONING_TURN,
    ROLLBACK_REASONING_TURN,
    ROLLBACK_REASONING_TURN,
  ]);
  const projection = projectionFor(result, transcript.scenario);

  const forks = outboundOfType(transcript, "fork");
  assert.lengthOf(forks, 1, "rollback must fork the Pi session tree exactly once");
  const discardedTurn = projection.harnessTurns.find((harnessTurn) => harnessTurn.ordinal === 2);
  assert.equal(discardedTurn?.nativeTurnRef?.strength, "strong");
  assert.equal(field(forks[0], "entryId"), discardedTurn?.nativeTurnRef?.nativeId);

  const [harnessThread] = projection.harnessThreads;
  assert.lengthOf(projection.harnessThreads, 1);
  assert.equal(harnessThread?.nativeThreadRef?.nativeId, "/pi-sessions/session-2.jsonl");
  assert.lengthOf(
    outboundOfType(transcript, "switch_session"),
    0,
    "the fork already selected the rollback session file",
  );
}
