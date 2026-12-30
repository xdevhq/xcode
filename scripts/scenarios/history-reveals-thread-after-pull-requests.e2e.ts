import { expect } from "e2e";

import { test, WEB } from "./xcode.ts";

test(
  "Going back from Pull Requests reveals the reopened thread in the sidebar",
  WEB,
  async ({ xcode, app, browser, screen }) => {
    const project = await xcode.project("first-project");
    await xcode.project("other-project");
    const thread = await xcode.thread({
      project,
      title: "First project conversation",
      messages: ["Resume earlier work"],
    });
    await xcode.open(thread);

    const threadRow = browser.locator(`[data-sidebar-row$=":${thread.threadId}"]`);
    await threadRow.waitFor({ timeout: 120_000 });
    await screen.getByRole("button", "Pull requests", { exact: true }).click();
    await screen.getByRole("button", "Back", { exact: true }).waitFor();

    await screen.getByRole("combobox", "Filter projects", { exact: true }).click();
    await screen.getByRole("option", "other-project", { exact: true }).click();
    await screen.getByRole("combobox", "Projects: other-project").waitFor();
    await threadRow.waitFor({ state: "hidden" });

    await browser.back();
    await screen.getByText("Resume earlier work", { exact: true }).waitFor();
    await app.screenshot("thread-reopened-from-pull-requests");
    await expect(threadRow).toBeVisible();
  },
);
