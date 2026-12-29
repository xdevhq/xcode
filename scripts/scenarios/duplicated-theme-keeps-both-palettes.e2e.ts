import { expect } from "e2e";

import { test, WEB } from "./xcode.ts";

test(
  "Duplicating a theme keeps its light and dark palettes",
  WEB,
  async ({ xcode, app, screen, browser }) => {
    await xcode.project("demo");
    await xcode.open("/settings/appearance");

    // The standard theme has no stored definition, so its copy takes its palettes another way.
    for (const name of ["Grove", "X Code"]) {
      await screen.getByRole("button", `Duplicate ${name}`, { exact: true }).tap();
      await browser
        .locator("[data-theme-editor-panel]")
        .getByRole("button", "Create theme", { exact: true })
        .tap();

      await expect(screen.getByRole("button", `Use ${name} copy light mode`)).toBeVisible();
      await app.screenshot(`duplicated-${name}`);
      await expect(screen.getByRole("button", `Use ${name} copy dark mode`)).toBeVisible();
    }
  },
);
