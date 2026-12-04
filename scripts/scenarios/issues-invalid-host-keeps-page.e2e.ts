import { expect } from "e2e";

import { test, WEB } from "./xcode.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ xcode, app, browser }) => {
  await xcode.project("demo");
  await xcode.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
