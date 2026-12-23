import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";

import { CursorOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/CursorAdapter.testkit.ts";
import { messageRestartInput } from "../testkit/fixtures/message_steering/input.ts";
import { assertRestartSteerOutput } from "../testkit/fixtures/message_steering/shared_output.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "../testkit/HarnessReplayFixtures.ts";

describe("Cursor replay fixtures", () => {
  itRunsReplayFixtures("cursor", (input) =>
    runReplayFixture({ ...input, harness: CursorOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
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
            "../testkit/fixtures/message_steering/cursor_restart_transcript.ndjson",
            import.meta.url,
          ),
          assertOutput: assertRestartSteerOutput,
        },
        harness: CursorOrchestratorReplayHarness,
      }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
    );
  }
});
