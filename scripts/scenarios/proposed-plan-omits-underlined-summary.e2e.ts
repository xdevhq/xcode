import { expect } from "e2e";
import { test, WEB } from "./xcode.ts";
import { withProposedPlan } from "./proposed-plan-fixture.ts";

const PLAN = "Release plan\n============\n\nSummary\n-------\n\nRun a smoke check.";

test(
  "A proposed plan omits its underlined Summary heading",
  WEB,
  async ({ xcode, app, screen }) => {
    await withProposedPlan(xcode, app.baseUrl ?? "", PLAN, async () => {
      await screen.getByText("Run a smoke check.", { exact: true }).waitFor();
      await app.screenshot("underlined-plan-summary");
      await expect(screen.getByRole("heading", "Summary", { exact: true })).toHaveCount(0);
    });
  },
);
