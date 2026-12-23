import { expect } from "e2e";

import { test, WEB } from "./xcode.ts";

test(
  "A response fork gets its title in the app's language",
  WEB,
  async ({ xcode, app, screen }) => {
    const project = await xcode.project("demo");
    const thread = await xcode.thread({ project, title: "Notizen", messages: ["first"] });
    await xcode.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap({ timeout: 120_000 });
    await screen.getByText("Deutsch", { exact: true }).tap();
    await screen.getByLabel("Sprache", { exact: true }).waitFor();

    await xcode.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    await screen.getByRole("button", "Ab dieser Antwort forken").first().tap();
    const forkActions = screen.getByRole("button", "Thread-Aktionen für Fork von Notizen");

    await app.screenshot("german-fork-title");
    await expect(forkActions).toBeVisible();
  },
);
