import { expect } from "e2e";

import { test, WEB } from "./xcode.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ xcode, app, screen }) => {
    const project = await xcode.project("demo");
    const thread = await xcode.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await xcode.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
