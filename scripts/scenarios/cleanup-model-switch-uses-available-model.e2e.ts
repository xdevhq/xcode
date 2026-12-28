import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { XCODEAPP_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { rpcClient, runPromise, test, WEB } from "./xcode.ts";

const claude = HarnessInstanceId.make("claudeAgent");

/**
 * A machine with Claude and no Codex. Codex stays enabled, as by default: once it is turned off,
 * the server itself replaces the default text model.
 */
const useClaudeWithoutCodex = (home: string, origin: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      yield* client["server.updateSettings"]({
        patch: {},
        harnessInstanceMutation: {
          operation: "upsert",
          instanceId: claude,
          instance: { driver: HarnessDriverKind.make("claudeAgent"), enabled: true },
        },
      });
      yield* client["server.updateSettings"]({
        patch: {},
        harnessInstanceMutation: {
          operation: "upsert",
          instanceId: HarnessInstanceId.make("codex"),
          instance: {
            driver: HarnessDriverKind.make("codex"),
            enabled: true,
            config: { setupMode: "existing", binaryPath: "codex-is-not-installed" },
          },
        },
      });
    }).pipe(Effect.scoped),
  );

const savedHarness = (
  home: string,
  origin: string,
  key: "speechPostProcessingModelSelection" | "sourceControlWriterModelSelection",
) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const settings = yield* client["server.getSettings"]({});
      return settings[key]?.instanceId ?? null;
    }).pipe(Effect.scoped),
  );

const cleanupHarness = (home: string, origin: string) =>
  savedHarness(home, origin, "speechPostProcessingModelSelection");

test(
  "The cleanup model switch saves a model the environments have",
  WEB,
  async ({ xcode, app, screen }) => {
    await xcode.project("demo");
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      await useClaudeWithoutCodex(XCODEAPP_HOME, origin);
      await useClaudeWithoutCodex(SECOND_HOME, host);

      const cleanupSwitch = screen.getByRole("switch", "Use a separate cleanup model");
      const openCleanup = async () => {
        await xcode.open("/settings/voice");
        await screen.getByRole("switch", "Clean up transcripts").waitFor();
        if (!(await cleanupSwitch.isVisible())) {
          await screen.getByRole("button", "Advanced", { exact: true }).tap();
        }
        await expect(cleanupSwitch).toBeEnabled();
      };

      const cleanup = screen.getByRole("switch", "Clean up transcripts");
      await xcode.open("/settings/voice");
      await cleanup.waitFor({ timeout: 60_000 });
      await cleanup.tap();
      await expect(cleanup).toBeChecked();
      await openCleanup();
      await cleanupSwitch.tap();
      await expect(cleanupSwitch).toBeChecked();
      await app.screenshot("one-environment");
      await expect.soft(await cleanupHarness(XCODEAPP_HOME, origin)).toBe(claude);
      await cleanupSwitch.tap();
      await expect(cleanupSwitch).not.toBeChecked();

      await xcode.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment", { exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });

      await openCleanup();
      await cleanupSwitch.tap();
      await app.screenshot("two-environments");
      await expect(cleanupSwitch).toBeChecked();
      expect(await cleanupHarness(XCODEAPP_HOME, origin)).toBe(claude);
      expect(await cleanupHarness(SECOND_HOME, host)).toBe(claude);

      const writerSwitch = screen.getByRole("switch", "Use a separate source control writer model");
      await xcode.open("/settings/source-control");
      const advanced = screen.getByRole("button", "Advanced", { exact: true });
      await advanced.waitFor();
      if (!(await writerSwitch.isVisible())) await advanced.tap();
      await expect(writerSwitch).toBeEnabled();
      await writerSwitch.tap();
      await app.screenshot("writer-two-environments");
      await expect(writerSwitch).toBeChecked();
      for (const [home, address] of [
        [XCODEAPP_HOME, origin],
        [SECOND_HOME, host],
      ] as const) {
        expect(await savedHarness(home, address, "sourceControlWriterModelSelection")).toBe(claude);
      }
    } finally {
      await server.stop();
    }
  },
);
