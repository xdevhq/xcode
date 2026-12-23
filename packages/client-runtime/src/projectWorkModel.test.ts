import { expect, it } from "vite-plus/test";

import { workStateVariant } from "./projectWorkModel.ts";

it("colors work under way apart from work that waits on someone", () => {
  expect(workStateVariant("in-progress")).toBe("info");
  expect(["in-review", "needs-review", "paused"].map(workStateVariant)).toEqual(
    Array(3).fill("warning"),
  );
  // Nothing has started yet, so these carry no color of their own.
  expect(["draft", "specified", "ready"].map(workStateVariant)).toEqual(Array(3).fill("secondary"));
});
