import {
  applyServerHarnessCheckStamps,
  applyUsageLimitSourceCheckStamps,
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  serverHarnessCheckStamps,
  UsageLimitSourceId,
  usageLimitSourceCheckStamps,
  type ServerHarness,
  type UsageLimitSourceSnapshot,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { buildSubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "xcodeapp-dev://settings/usage?tab=limits";
function harness(overrides: Partial<ServerHarness> = {}): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make("codex"),
    driver: HarnessDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(harnesses: readonly ServerHarness[] = [harness()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { harnesses } },
    ],
  ]);
}

describe("subscription widget snapshots", () => {
  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([harness({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.harnesses[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        harnesses: [
          harness({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.harnesses[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.harnesses[0]?.windows[0]?.remaining).toBe(20);
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      provider: "openai",
      isCustom: false,
      capabilities: null,
    }));
    const initialHarness = harness({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: HarnessDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      harnesses: ReadonlyArray<ServerHarness>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { harnesses, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialHarness], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.harnesses.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const harnessStamps = serverHarnessCheckStamps(
      [initialHarness],
      [
        {
          ...initialHarness,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialHarness.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedHarnesses = applyServerHarnessCheckStamps([initialHarness], harnessStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedHarnesses[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedHarnesses, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.harnesses.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });
});
