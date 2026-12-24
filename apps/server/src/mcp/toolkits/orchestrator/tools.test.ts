import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a xcode_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.xcode_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("accepts event triggers in object and JSON-text schedule arguments", () => {
  const decode = Schema.decodeUnknownExit(OrchestratorToolkit.tools.schedule_task.parametersSchema);
  const parameters = { prompt: "Collect status" };
  const schedule = { type: "event", eventType: "workflow.needs_input", workflow: "release-triage" };
  expect(Exit.isSuccess(decode({ ...parameters, schedule }))).toBe(true);
  expect(Exit.isSuccess(decode({ ...parameters, schedule: JSON.stringify(schedule) }))).toBe(true);
  expect(
    Exit.isFailure(
      decode({ ...parameters, schedule: { type: "event", eventType: "ci.complete" } }),
    ),
  ).toBe(true);
});
