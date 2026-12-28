import { expect } from "e2e";
import { test, WEB } from "./xcode.ts";
import { withProposedPlan } from "./proposed-plan-fixture.ts";

const PLAN = "```sh\nnode smoke-check.mjs\n```\n\n# Release plan\n\nRun a smoke check.";

test(
  "A proposed plan shows its title once after a leading code example",
  WEB,
  async ({ xcode, app, screen }) => {
    await withProposedPlan(xcode, app.baseUrl ?? "", PLAN, async () => {
      await screen.getByText("Run a smoke check.", { exact: true }).waitFor();
      await app.screenshot("proposed-plan-heading");
      await expect(screen.getByRole("heading", "Release plan", { exact: true })).toHaveCount(1);
    });
  },
);
