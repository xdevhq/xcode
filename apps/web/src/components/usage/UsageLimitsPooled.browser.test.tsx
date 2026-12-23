import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
  UsageLimitSourceId,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { deriveHarnessInstanceEntries, resolveHarnessInstanceInitials } from "~/harnessInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const now = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make(instanceId),
    driver: HarnessDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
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
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const harnesses = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveHarnessInstanceEntries(harnesses);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveHarnessInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { harnesses } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

describe("UsageLimitsPooled meters", () => {
  const checkedAt = "2026-10-25T16:00:00.000Z";
  it("shows balances and spend as amounts, flags a low balance, and keeps a $0 cap", async () => {
    const spending = (instanceId: string, used: number, cap: number): ServerHarness => ({
      ...claude(instanceId, 10, checkedAt),
      displayName: instanceId,
      usageLimits: {
        checkedAt,
        windows: [{ id: "five_hour", label: "Session", kind: "session", usedPercent: 10 }],
        meters: [
          {
            type: "spend",
            id: "monthly_spend",
            label: "Monthly spend",
            used,
            cap,
            currency: "USD",
            period: "monthly",
          },
        ],
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            harnesses: [spending("claude_work", 40, 100), spending("claude_personal", 0, 0)],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("router"),
                kind: "command" as const,
                label: "Router",
                checkedAt,
                accounts: [],
                quotaAccounts: [
                  {
                    id: "openrouter",
                    label: "OpenRouter",
                    service: "openrouter",
                    windows: [],
                    meters: [
                      {
                        type: "balance" as const,
                        id: "credits",
                        label: "Credits",
                        amount: 4.5,
                        currency: "USD",
                        warnBelow: 5,
                      },
                      {
                        type: "spend" as const,
                        id: "key",
                        label: "Key spend",
                        used: 12.4,
                        cap: 50,
                        currency: "credits",
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Credits")).toBeVisible();
    await expect.element(screen.getByText(/^\$4\.50 · Low balance$/)).toBeVisible();
    await expect.element(screen.getByText("12.4 credits of 50 credits")).toBeVisible();
    await expect.element(screen.getByText("Monthly spend")).toBeVisible();
    await expect.element(screen.getByText(/\$0\.00 cap$/)).toBeInTheDocument();
  });
});
