import { TurnItemId, type OrchestrationV2ProjectedTurnItem } from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { workLiveLines, workPipeline } from "./workLive.ts";

const at = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
const row = (id: string, item: object) =>
  ({
    sourceItemId: TurnItemId.make(id),
    item: { status: "completed", title: null, startedAt: at, updatedAt: at, ...item },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

it("keeps an agent's last lines in order and marks what failed, runs or waits", () => {
  const lines = workLiveLines(
    [
      row("old", { type: "assistant_message", text: "Too old to show." }),
      row("said", { type: "assistant_message", text: "# Plan\n\nReading the **retry** test." }),
      row("think", { type: "reasoning", text: "private" }),
      row("read", { type: "dynamic_tool", title: "Read /home/morgan/code/api/retry.ts" }),
      row("relative", { type: "dynamic_tool", title: "Read src/api/schema.ts" }),
      row("edit", { type: "file_change", fileName: "src/a/retry.ts", additions: 4, deletions: 1 }),
      row("test", { type: "command_execution", input: "vp test run\nmore", exitCode: 1 }),
      row("ask", {
        type: "approval_request",
        prompt: "Push the branch?",
        status: "waiting",
      }),
      row("now", { type: "command_execution", input: "vp lint", status: "running" }),
    ],
    7,
  );
  expect(lines.map(({ kind, text, tone }) => [kind, text, tone])).toEqual([
    ["said", "Reading the retry test.", "done"],
    ["used", "Read retry.ts", "done"],
    ["used", "Read schema.ts", "done"],
    ["edited", "retry.ts", "done"],
    ["ran", "vp test run", "failed"],
    ["asked", "Push the branch?", "waiting"],
    ["ran", "vp lint", "running"],
  ]);
  expect(lines[3]).toMatchObject({ additions: 4, deletions: 1 });
});

it("reads a task's steps from its trace", () => {
  const row = {
    state: "in-progress",
    specified: true,
    approved: true,
    criteria: { total: 3, required: 3, met: 1, waived: 0 },
    reviews: 0,
    attempts: 1,
  };
  const steps = (change: object) =>
    workPipeline({ ...row, ...change }).map((step) => step.progress);
  expect(steps({})).toEqual(["done", "running", "running", "pending"]);
  expect(steps({ state: "failed" })).toEqual(["done", "stuck", "running", "pending"]);
  expect(
    steps({ state: "specified", approved: false, criteria: { ...row.criteria, met: 0 } }),
  ).toEqual(["waiting", "pending", "pending", "pending"]);
  expect(steps({ state: "in-review", criteria: { ...row.criteria, met: 2, waived: 1 } })).toEqual([
    "done",
    "done",
    "done",
    "waiting",
  ]);
  expect(steps({ state: "completed" })).toEqual(["done", "done", "running", "done"]);
  expect(workPipeline({ ...row, state: "blocked" }, true)[1]?.progress).toBe("waiting");
  expect(workPipeline(row)[2]).toMatchObject({ met: 1, of: 3 });
});
