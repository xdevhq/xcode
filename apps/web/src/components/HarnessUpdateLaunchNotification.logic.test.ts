import { describe, expect, it } from "vite-plus/test";
import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import {
  canOneClickUpdateHarnessCandidate,
  isHarnessUpdateCandidate,
  type HarnessUpdateCandidate,
} from "@xcode/client-runtime/harness-update-all";
import {
  getHarnessUpdateSidebarPillView,
  reuseHarnessUpdateCandidates,
} from "./HarnessUpdateLaunchNotification.logic";
import { canUpdateHarness } from "@xcode/client-runtime/harness-update";

const checkedAt = "2026-04-23T10:00:00.000Z";
const sessionStartedAt = "2026-04-23T09:59:00.000Z";
const laterCheckedAt = "2026-04-23T10:01:00.000Z";

const driver = (value: string) => HarnessDriverKind.make(value);
const instanceId = (value: string) => HarnessInstanceId.make(value);

function harness(input: {
  readonly driver: ReturnType<typeof HarnessDriverKind.make>;
  readonly instanceId?: ReturnType<typeof HarnessInstanceId.make>;
  readonly enabled?: boolean;
  readonly version?: string | null;
  readonly latestVersion?: string | null;
  readonly canUpdate?: boolean;
  readonly updateCommand?: string | null;
  readonly updateState?: ServerHarness["updateState"];
  readonly advisoryStatus?: NonNullable<ServerHarness["versionAdvisory"]>["status"];
}): ServerHarness {
  const result: ServerHarness = {
    instanceId: input.instanceId ?? instanceId(String(input.driver)),
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: true,
    version: input.version ?? "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: input.advisoryStatus ?? "behind_latest",
      currentVersion: input.version ?? "1.0.0",
      latestVersion: "latestVersion" in input ? input.latestVersion : "1.1.0",
      updateCommand: "updateCommand" in input ? input.updateCommand : "npm install -g provider",
      canUpdate: input.canUpdate ?? true,
      checkedAt,
      message: "Update available.",
    },
  };

  if (input.updateState) {
    return { ...result, updateState: input.updateState };
  }

  return result;
}

function updateCandidate(input: Parameters<typeof harness>[0]): HarnessUpdateCandidate {
  return harness(input) as HarnessUpdateCandidate;
}

describe("provider update launch notification logic", () => {
  it("keeps update targets across check-time refreshes until the chosen instance changes", () => {
    const a = harness({ driver: driver("codex"), instanceId: instanceId("codex-a") });
    const b = harness({ driver: driver("codex"), instanceId: instanceId("codex-b") });
    const at = (id: string, time: string): ServerHarness => ({
      ...(id === "codex-a" ? a : b),
      checkedAt: time,
    });
    const first = reuseHarnessUpdateCandidates(null, [
      at("codex-a", laterCheckedAt),
      at("codex-b", checkedAt),
    ]);
    expect(first.map((candidate) => candidate.instanceId)).toEqual(["codex-a"]);

    const refreshedA = reuseHarnessUpdateCandidates(first, [
      at("codex-a", "2026-04-23T10:01:30.000Z"),
      at("codex-b", checkedAt),
    ]);
    expect(refreshedA).toBe(first);

    const refreshedB = reuseHarnessUpdateCandidates(refreshedA, [
      at("codex-a", "2026-04-23T10:01:30.000Z"),
      at("codex-b", "2026-04-23T10:02:00.000Z"),
    ]);
    expect(refreshedB.map((candidate) => candidate.instanceId)).toEqual(["codex-b"]);
  });

  it("offers one-click updates for a managed runtime that has no update command", () => {
    const candidate = updateCandidate({
      driver: driver("antigravity"),
      latestVersion: "1.5.18",
      updateCommand: null,
    });
    const manual = updateCandidate({
      driver: driver("antigravity"),
      latestVersion: "1.5.18",
      canUpdate: false,
      updateCommand: null,
    });

    expect(canOneClickUpdateHarnessCandidate(candidate, [candidate])).toBe(true);
    expect(canOneClickUpdateHarnessCandidate(manual, [manual])).toBe(false);
    expect(canUpdateHarness(candidate)).toBe(true);
    expect(canUpdateHarness(manual)).toBe(false);
  });

  it("shows a newer success before falling back to an older failure", () => {
    const harnesses = [
      harness({
        driver: driver("claudeAgent"),
        updateState: {
          status: "failed",
          startedAt: checkedAt,
          finishedAt: checkedAt,
          message: "Update command exited with code 1.",
          output: null,
        },
      }),
      harness({
        driver: driver("codex"),
        version: "1.2.0",
        latestVersion: "1.2.0",
        advisoryStatus: "current",
        updateState: {
          status: "succeeded",
          startedAt: laterCheckedAt,
          finishedAt: laterCheckedAt,
          message: "Harness updated.",
          output: null,
        },
      }),
    ] satisfies ReadonlyArray<ServerHarness>;

    const successView = getHarnessUpdateSidebarPillView(harnesses, {
      visibleAfterIso: sessionStartedAt,
    });
    expect(successView).toMatchObject({
      key: "succeeded:codex:2026-04-23T10:01:00.000Z:Harness updated.",
      tone: "success",
      title: "Codex updated: v1.2.0",
    });

    const failureView = getHarnessUpdateSidebarPillView(harnesses, {
      visibleAfterIso: sessionStartedAt,
      dismissedKeys: new Set(["succeeded:codex:2026-04-23T10:01:00.000Z:Harness updated."]),
    });
    expect(failureView).toMatchObject({
      key: "failed:claudeAgent:2026-04-23T10:00:00.000Z:Update command exited with code 1.",
      tone: "error",
      title: "Claude v1.1.0 update failed",
    });
  });
});

it("does not offer incompatible latest versions and restores suggestions after policy relaxation", () => {
  const installed = harness({ driver: driver("codex") });
  for (const latestVersionStatus of ["broken", "unsupported", "supported", "unknown"] as const) {
    const snapshot: ServerHarness = {
      ...installed,
      compatibilityAdvisory: {
        status: "supported",
        latestVersionStatus,
        message: null,
        recommendedRange: null,
        recommendedVersion: null,
      },
    };
    const expected = latestVersionStatus === "supported" || latestVersionStatus === "unknown";
    expect(isHarnessUpdateCandidate(snapshot)).toBe(expected);
    expect(canUpdateHarness(snapshot)).toBe(expected);
  }
});
