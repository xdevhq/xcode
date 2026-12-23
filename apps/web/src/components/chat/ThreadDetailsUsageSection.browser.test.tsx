import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
} from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import ThreadDetailsUsageSection from "./ThreadDetailsUsageSection";

function clientSettings(showUsed: boolean) {
  localStorage.setItem(
    "xcode:client-settings:v1",
    JSON.stringify({ ...DEFAULT_CLIENT_SETTINGS, usageLimitsShowUsed: showUsed }),
  );
  return {
    [Symbol.dispose]: () => {
      localStorage.clear();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

const instanceId = HarnessInstanceId.make("claudeAgent");
const harness: ServerHarness = {
  instanceId,
  driver: HarnessDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "2026-01-01T00:00:00.000Z",
    windows: [
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 30,
        resetsAt: "2099-01-01T00:00:00.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
    ],
  },
};

const renderSection = () =>
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadDetailsUsageSection
        environmentId={EnvironmentId.make("primary")}
        harnesses={[harness]}
        usageLimitSources={[]}
        harnessInstanceId={instanceId}
        model={null}
      />
    </RegistryContext.Provider>,
  );

it.each([
  { showUsed: false, value: "70% left", link: /^Weekly: 70% left\. .*Resets in/ },
  { showUsed: true, value: "30% used", link: /^Weekly: 30% used\. .*Resets in/ },
])("reads $value when usage consumed is $showUsed, with its details", async (row) => {
  using _settings = clientSettings(row.showUsed);
  await ensureClientSettingsHydrated();
  await using screen = await renderSection();
  await expect.element(screen.getByRole("link", { name: row.link })).toBeVisible();
  await expect.element(screen.getByText(row.value)).toBeVisible();
});

it("opens the usage page on its limits", async () => {
  using _settings = clientSettings(false);
  saveUsagePagePreferences({ metric: "cost", windowDays: 7 });
  await using screen = await renderSection();
  await screen.getByRole("link", { name: /^Weekly: 70% left/ }).click();
  expect(readUsagePagePreferences()).toEqual({ metric: "limits", windowDays: 7 });
});
