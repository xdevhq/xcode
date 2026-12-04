import {
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
  UsageLimitSourceId,
} from "@xcode/contracts";
import { CHATGPT_USAGE_URL } from "@xcode/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make(instanceId),
    driver: HarnessDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            harnesses: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerHarness {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            harnesses: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled meters", () => {
  it("shows balances and spend as amounts, flags a low balance, and keeps a $0 cap", async () => {
    const claude = (instanceId: string, used: number, cap: number): ServerHarness => ({
      ...managedChatGpt(instanceId, instanceId),
      driver: HarnessDriverKind.make("claudeAgent"),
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
            harnesses: [claude("claude_work", 40, 100), claude("claude_personal", 0, 0)],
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
