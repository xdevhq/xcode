import type { OrchestrationV2TurnItem } from "@xcode/contracts";
import { expect, it } from "vite-plus/test";

import { agentPreviewLines, hasAgentPreview } from "./WorkAgentStream.logic";

const item = (fields: object) =>
  ({ status: "completed", ...fields }) as unknown as OrchestrationV2TurnItem;

it("shows where an edit starts, without the patch headers", () => {
  const diffStr = [
    "--- a/x.ts",
    "+++ b/x.ts",
    "@@ -1,4 +1,4 @@",
    " one",
    " two",
    "-three",
    "+3",
    " four",
  ].join("\n");
  expect(agentPreviewLines(item({ type: "file_change", fileName: "x.ts", diffStr }), 3)).toEqual([
    { text: " two" },
    { text: "-three", change: "removed" },
    { text: "+3", change: "added" },
  ]);
});

it("shows how a command's output ends, and nothing for an edit stored without its diff", () => {
  const output = "one\n\ntwo\nthree\n";
  expect(agentPreviewLines(item({ type: "command_execution", output }), 2)).toEqual([
    { text: "two" },
    { text: "three" },
  ]);
  expect(agentPreviewLines(item({ type: "file_change", fileName: "x.ts" }), 2)).toEqual([]);
});

it("waits for a step to finish before asking for its output", () => {
  const command = { type: "command_execution", outputOmitted: true };
  expect(hasAgentPreview(item(command))).toBe(true);
  expect(hasAgentPreview(item({ ...command, status: "running" }))).toBe(false);
});
