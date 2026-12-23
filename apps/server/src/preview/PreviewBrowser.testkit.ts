import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { chromium } from "playwright-core";

import * as PreviewBrowser from "./PreviewBrowser.ts";

/**
 * The headless shell Playwright installed, the build X Code itself runs. CI installs only the
 * shell, and `chromium.executablePath()` names the full browser, so ask a launched one.
 */
export const headlessShellPath = async () => {
  const server = await chromium.launchServer({ headless: true });
  const executable = server.process().spawnfile;
  await server.close();
  return executable;
};

export const layerPlaywright = Layer.effect(
  PreviewBrowser.PreviewBrowser,
  Effect.map(Effect.promise(headlessShellPath), (executable) => ({
    executable: Effect.succeed(executable),
    installed: Effect.succeedSome(executable),
  })),
);
