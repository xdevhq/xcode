import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { XCODEAPP_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { rpcClient, runPromise, test, WEB } from "./xcode.ts";

const claude = HarnessInstanceId.make("claudeAgent");
const codex = HarnessInstanceId.make("codex");

const setHarnesses = (home: string, origin: string, codexEnabled: boolean) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      for (const [instanceId, driver, enabled] of [
        [claude, "claudeAgent", true],
        [codex, "codex", codexEnabled],
      ] as const) {
        yield* client["server.updateSettings"]({
          patch: {},
          harnessInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: { driver: HarnessDriverKind.make(driver), enabled },
          },
        });
      }
    }).pipe(Effect.scoped),
  );

/** Enabled harnesses that list models. */
const usableHarnesses = (home: string, origin: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const { harnesses } = yield* client["server.getConfig"]({});
      return harnesses
        .filter(({ instanceId }) => instanceId === claude || instanceId === codex)
        .filter((harness) => harness.enabled && harness.models.length > 0)
        .map((harness) => harness.instanceId)
        .toSorted();
    }).pipe(Effect.scoped),
  );

const reviewGuideHarness = (home: string, origin: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const settings = yield* client["server.getSettings"]({});
      return settings.reviewGuideModelSelection?.instanceId ?? null;
    }).pipe(Effect.scoped),
  );

// Needs the real `claude` and `codex` CLIs installed.
test(
  "The review guide model switch saves a model every selected environment has",
  WEB,
  async ({ xcode, app, screen }) => {
    await xcode.project("demo");
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      await setHarnesses(XCODEAPP_HOME, origin, true);
      await setHarnesses(SECOND_HOME, host, false);
      await expect
        .poll(() => usableHarnesses(XCODEAPP_HOME, origin), { timeout: 60_000 })
        .toEqual([claude, codex]);
      await expect
        .poll(() => usableHarnesses(SECOND_HOME, host), { timeout: 60_000 })
        .toEqual([claude]);

      await xcode.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment", { exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });

      await xcode.open("/settings/source-control");
      const guides = screen.getByRole("switch", "Review guides", { exact: true });
      await guides.waitFor({ timeout: 60_000 });
      await guides.tap();
      await expect(guides).toBeChecked();
      const modelSwitch = screen.getByRole("switch", "Use a separate review guide model");
      await expect(modelSwitch).toBeEnabled();
      await app.screenshot("before-switch");
      await modelSwitch.tap();
      await expect
        .poll(() => reviewGuideHarness(XCODEAPP_HOME, origin), { timeout: 15_000 })
        .not.toBe(null);
      await app.screenshot("after-switch");
      expect([
        await reviewGuideHarness(XCODEAPP_HOME, origin),
        await reviewGuideHarness(SECOND_HOME, host),
      ]).toEqual([claude, claude]);
      await expect(modelSwitch).toBeChecked();
    } finally {
      await server.stop();
    }
  },
);
