import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveHarnessInstanceEntries } from "../../harnessInstances";
import { hasDismissedResumeCompaction } from "@xcode/client-runtime/state/context-window";
import { hasAvailableCompactionHarness } from "./compaction.logic";

function claudeHarness(input: {
  instanceId: string;
  continuationGroupKey: string;
  enabled?: boolean;
}): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make(input.instanceId),
    driver: HarnessDriverKind.make("claudeAgent"),
    continuation: { groupKey: input.continuationGroupKey },
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-24T12:00:00.000Z",
    models: [],
    slashCommands: [{ name: "compact", description: "" }],
    skills: [],
  };
}

describe("hasAvailableCompactionHarness", () => {
  const originalInstanceId = HarnessInstanceId.make("claude_original");

  it("rejects a fallback in a different locked continuation group", () => {
    const harnesses = deriveHarnessInstanceEntries([
      claudeHarness({
        instanceId: originalInstanceId,
        continuationGroupKey: "claude:home:/original",
        enabled: false,
      }),
      claudeHarness({
        instanceId: "claude_other",
        continuationGroupKey: "claude:home:/other",
      }),
    ]);

    expect(
      hasAvailableCompactionHarness({
        harnesses,
        driverKind: HarnessDriverKind.make("claudeAgent"),
        instanceId: originalInstanceId,
        lockedInstanceId: originalInstanceId,
      }),
    ).toBe(false);
  });

  it("accepts an enabled fallback in the locked continuation group", () => {
    const harnesses = deriveHarnessInstanceEntries([
      claudeHarness({
        instanceId: originalInstanceId,
        continuationGroupKey: "claude:home:/original",
        enabled: false,
      }),
      claudeHarness({
        instanceId: "claude_fallback",
        continuationGroupKey: "claude:home:/original",
      }),
    ]);

    expect(
      hasAvailableCompactionHarness({
        harnesses,
        driverKind: HarnessDriverKind.make("claudeAgent"),
        instanceId: originalInstanceId,
        lockedInstanceId: originalInstanceId,
      }),
    ).toBe(true);
  });
});

describe("hasDismissedResumeCompaction", () => {
  it("recognizes the native resume dialog's permanent dismissal", () => {
    expect(
      hasDismissedResumeCompaction([
        {
          kind: "user-input.resolved",
          payload: {
            answers: {
              "This session is 2h 0m old and uses 250,000 tokens. Compact it before continuing?":
                "Don't ask again",
            },
          },
        },
      ]),
    ).toBe(true);
  });

  it("ignores unrelated questions that end with Claude's compaction prompt", () => {
    expect(
      hasDismissedResumeCompaction([
        {
          kind: "user-input.resolved",
          payload: {
            answers: {
              "The build cache is large. Compact it before continuing?": "Don't ask again",
            },
          },
        },
      ]),
    ).toBe(false);
  });
});
