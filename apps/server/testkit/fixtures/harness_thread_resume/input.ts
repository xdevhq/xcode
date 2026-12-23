import {
  HARNESS_THREAD_RESUME_FIRST_PROMPT,
  HARNESS_THREAD_RESUME_SECOND_PROMPT,
  type OrchestratorFixtureInput,
} from "../shared.ts";

/** Exceed the 30-minute idle timeout to force a fresh process; the second prompt requires resumed history. */
export function harnessThreadResumeInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: HARNESS_THREAD_RESUME_FIRST_PROMPT },
      { type: "advance_clock", duration: "31 minutes", releasesHarnessSession: true },
      { type: "message", text: HARNESS_THREAD_RESUME_SECOND_PROMPT },
    ],
  };
}
