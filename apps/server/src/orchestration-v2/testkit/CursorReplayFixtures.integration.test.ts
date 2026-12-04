import { describe, it } from "@effect/vitest";

import { CursorOrchestratorReplayHarness } from "../Adapters/CursorAdapterV2.testkit.ts";
import { messageRestartInput } from "./fixtures/message_steering/input.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "./HarnessReplayFixtures.ts";

describe("Cursor replay fixtures", () => {
  itRunsReplayFixtures("cursor", (input) =>
    runReplayFixture({ ...input, harness: CursorOrchestratorReplayHarness }),
  );

  const cursorSteeringHarness = findReplayFixture("message_steering")?.harnesses.find(
    (harness) => harness.driver === "cursor",
  );
  if (cursorSteeringHarness !== undefined) {
    it.effect("executes explicit Cursor restart_active through the recorded SDK boundary", () =>
      runReplayFixture({
        fixtureName: "message_steering",
        buildInput: messageRestartInput,
        driver: {
          ...cursorSteeringHarness,
          transcriptFile: new URL(
            "./fixtures/message_steering/cursor_restart_transcript.ndjson",
            import.meta.url,
          ),
        },
        harness: CursorOrchestratorReplayHarness,
      }),
    );
  }
});
