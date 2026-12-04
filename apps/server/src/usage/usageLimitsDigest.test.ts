import {
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { UsageLimitsDigest, usageLimitsDigest } from "./usageLimitsDigest.ts";

const decodeDigest = Schema.decodeUnknownSync(UsageLimitsDigest);
const now = DateTime.makeUnsafe("2026-09-03T12:00:00.000Z");
const checkedAt = "2026-09-03T11:00:00.000Z";
const weekly = {
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 37.6,
  resetsAt: "2026-09-08T00:00:00.000Z",
} as const;

function harness(overrides: Partial<ServerHarness>): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make("codex"),
    driver: HarnessDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const hub: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("cliproxy-hub.example.ts.net"),
  kind: "cliproxy",
  label: "hub.example.ts.net",
  origin: "https://hub.example.ts.net:8318",
  endpoint: "https://hub.example.ts.net:8318/",
  checkedAt,
  accounts: [
    {
      id: "codex-riley@example.com.json",
      driver: HarnessDriverKind.make("codex"),
      email: "riley@example.com",
      workspaceId: "workspace-secret",
      plan: "pro",
      models: ["gpt-6-sol"],
      usageLimits: { checkedAt, windows: [weekly], credentialFingerprint: "fp-secret" },
    },
  ],
};

const router: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("command-openrouter-usage"),
  kind: "command",
  label: "OpenRouter",
  checkedAt,
  accounts: [],
  quotaAccounts: [
    {
      id: "acct-riley@example.com",
      label: "OpenRouter key",
      service: "openrouter",
      harnessInstanceId: HarnessInstanceId.make("pi"),
      windows: [],
      meters: [
        {
          type: "balance",
          id: "credits",
          label: "Credits",
          amount: 4.5,
          currency: "USD",
          warnBelow: 5,
        },
        {
          type: "spend",
          id: "month",
          label: "Monthly spend",
          used: 60,
          cap: 50,
          currency: "credits",
          period: "monthly",
        },
      ],
    },
  ],
};

const codex = harness({
  auth: {
    status: "authenticated",
    email: "Riley@Example.com",
    workspaceId: "workspace-secret",
    label: "ChatGPT Pro",
    endpoint: "https://hub.example.ts.net:8318",
  },
  usageLimits: {
    checkedAt,
    credentialFingerprint: "fp-secret",
    windows: [
      weekly,
      {
        ...weekly,
        id: "session",
        kind: "session",
        label: "Session",
        resetsAt: "2026-09-03T11:30:00.000Z",
      },
    ],
    meters: [
      {
        type: "spend",
        id: "extra",
        label: "Extra usage",
        used: 10,
        cap: 40,
        currency: "USD",
        period: "monthly",
      },
    ],
  },
});

const digest = (overrides: Partial<Parameters<typeof usageLimitsDigest>[0]> = {}) =>
  usageLimitsDigest({
    harnesses: [
      codex,
      harness({ instanceId: HarnessInstanceId.make("pi"), driver: HarnessDriverKind.make("pi") }),
    ],
    sources: [hub, router],
    mappings: { pi: "claudeAgent" },
    now,
    ...overrides,
  });

describe("usageLimitsDigest", () => {
  it("reports percent left, reset state and meters without repeating spend as a window", () => {
    const [codexEntry] = digest().harnesses;
    expect(codexEntry).toMatchObject({
      harnessInstanceId: "codex",
      name: "Codex",
      plan: "ChatGPT Pro",
      status: "ok",
      hubSourceIds: ["cliproxy-hub.example.ts.net"],
    });
    expect(codexEntry?.windows).toEqual([
      { id: "weekly", kind: "weekly", label: "Weekly", leftPercent: 62, resetsAt: weekly.resetsAt },
      {
        id: "session",
        kind: "session",
        label: "Session",
        leftPercent: 62,
        resetsAt: "2026-09-03T11:30:00.000Z",
        resetSinceCheck: true,
      },
    ]);
    expect(codexEntry?.meters).toEqual([
      {
        type: "spend",
        id: "extra",
        label: "Extra usage",
        currency: "USD",
        used: 10,
        cap: 40,
        remaining: 30,
        period: "monthly",
      },
    ]);
  });

  it("marks low balances and never reports negative remaining spend", () => {
    const [account] = digest().sources[1]?.accounts ?? [];
    expect(account).toMatchObject({
      label: "OpenRouter key",
      service: "openrouter",
      harnessInstanceId: "pi",
      meters: [
        { type: "balance", amount: 4.5, low: true, currency: "USD" },
        { type: "spend", used: 60, cap: 50, remaining: 0, currency: "credits" },
      ],
    });
  });

  it("links a hub account to the harness on the same login and maps borrowed limits", () => {
    const result = digest();
    expect(result.sources[0]?.accounts[0]).toMatchObject({
      label: "Codex account 1",
      plan: "pro",
      sameAccountAs: "codex",
    });
    expect(result.harnesses[1]).toMatchObject({
      harnessInstanceId: "pi",
      status: "none",
      limitsFrom: "claudeAgent",
      windows: [],
    });
  });

  it("leaves out identities, URLs and credentials", () => {
    const text = JSON.stringify(digest());
    for (const secret of [
      "riley@example.com",
      "Riley@Example.com",
      "workspace-secret",
      "fp-secret",
      "codex-riley",
      "acct-riley",
      "https://",
      "gpt-6-sol",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("reports why a harness or source has no readings", () => {
    const result = digest({
      harnesses: [
        harness({ usageLimits: { checkedAt, windows: [weekly], needsUsageAccess: true } }),
        harness({
          instanceId: HarnessInstanceId.make("claude"),
          driver: HarnessDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt,
            windows: [weekly],
            unavailable: { reason: "probeFailed", message: "x".repeat(1000) },
          },
        }),
        harness({ instanceId: HarnessInstanceId.make("off"), enabled: false }),
        harness({ instanceId: HarnessInstanceId.make("gone"), installed: false }),
      ],
      sources: [{ ...router, error: "Command exited with code 3: boom" }],
    });
    expect(
      result.harnesses.map(({ harnessInstanceId, status, windows }) => [
        harnessInstanceId,
        status,
        windows.length,
      ]),
    ).toEqual([
      ["codex", "needsUsageAccess", 0],
      ["claude", "probeFailed", 1],
      ["gone", "harnessUnavailable", 0],
    ]);
    expect(result.harnesses[1]?.message?.length).toBe(300);
    expect(result.sources[0]).toMatchObject({
      error: "Command exited with code 3: boom",
      accounts: [],
    });
  });

  it("matches its schema and stays small for a busy hub", () => {
    const busyHub = {
      ...hub,
      accounts: Array.from({ length: 30 }, (_, index) => ({
        ...hub.accounts[0]!,
        id: `codex-${index}.json`,
        email: `user${index}@example.com`,
        models: Array.from({ length: 50 }, (_, model) => `model-${model}`),
      })),
    };
    const result = digest({ sources: [busyHub, router] });
    expect(decodeDigest(result)).toEqual(result);
    expect(JSON.stringify(result).length).toBeLessThan(12_000);
  });
});
