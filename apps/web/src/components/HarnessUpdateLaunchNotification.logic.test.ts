import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import {
  canOneClickUpdateHarnessCandidate,
  getHarnessUpdateRunToastView,
  getHarnessUpdateSidebarPillView,
  hasOneClickUpdateHarnessCandidate,
  isHarnessUpdateCandidate,
  isHarnessSettingsUpdateCandidate,
  type HarnessUpdateCandidate,
} from "./HarnessUpdateLaunchNotification.logic";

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
  it("disables one-click updates when provider instances disagree on the update command", () => {
    const candidate = updateCandidate({
      driver: driver("claudeAgent"),
      instanceId: instanceId("claude_personal"),
      latestVersion: "2.1.123",
    });

    expect(
      canOneClickUpdateHarnessCandidate(candidate, [
        candidate,
        harness({
          driver: driver("claudeAgent"),
          instanceId: instanceId("claude_work"),
          latestVersion: "2.1.123",
          canUpdate: true,
          updateCommand: "bun add -g @anthropic-ai/claude-code@latest",
        }),
      ]),
    ).toBe(false);
  });

  it("keeps one-click updates enabled when sibling instances are already current", () => {
    const candidate = updateCandidate({
      driver: driver("claudeAgent"),
      instanceId: instanceId("claude_personal"),
      latestVersion: "2.1.123",
      updateCommand: "npm install -g @anthropic-ai/claude-code@latest",
    });

    expect(
      hasOneClickUpdateHarnessCandidate(candidate, [
        candidate,
        harness({
          driver: driver("claudeAgent"),
          instanceId: instanceId("claude_work"),
          version: "2.1.123",
          latestVersion: "2.1.123",
          advisoryStatus: "current",
          canUpdate: false,
          updateCommand: null,
        }),
      ]),
    ).toBe(true);
    expect(
      canOneClickUpdateHarnessCandidate(candidate, [
        candidate,
        harness({
          driver: driver("claudeAgent"),
          instanceId: instanceId("claude_work"),
          version: "2.1.123",
          latestVersion: "2.1.123",
          advisoryStatus: "current",
          canUpdate: false,
          updateCommand: null,
        }),
      ]),
    ).toBe(true);
  });

  it("keeps the inline update action available while a provider update is already running", () => {
    const candidate = updateCandidate({
      driver: driver("codex"),
      updateState: {
        status: "running",
        startedAt: checkedAt,
        finishedAt: null,
        message: "Updating provider.",
        output: null,
      },
    });

    expect(hasOneClickUpdateHarnessCandidate(candidate, [candidate])).toBe(true);
    expect(canOneClickUpdateHarnessCandidate(candidate, [candidate])).toBe(false);
  });

  it("shows the active sidebar pill for an update on a non-default instance", () => {
    const view = getHarnessUpdateSidebarPillView([
      harness({ driver: driver("claudeAgent") }),
      harness({
        driver: driver("claudeAgent"),
        instanceId: instanceId("claude_work"),
        updateState: {
          status: "running",
          startedAt: checkedAt,
          finishedAt: null,
          message: "Updating provider.",
          output: null,
        },
      }),
    ]);

    expect(view).toMatchObject({
      key: "loading:claudeAgent:running",
      tone: "loading",
      title: "Updating Claude",
      description: "Claude update in progress.",
    });
  });

  it("shows the latest terminal sidebar pill across instances of a driver", () => {
    const view = getHarnessUpdateSidebarPillView(
      [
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
          driver: driver("claudeAgent"),
          instanceId: instanceId("claude_work"),
          version: "1.1.0",
          latestVersion: "1.1.0",
          advisoryStatus: "current",
          updateState: {
            status: "succeeded",
            startedAt: laterCheckedAt,
            finishedAt: laterCheckedAt,
            message: "Provider updated.",
            output: null,
          },
        }),
      ],
      { visibleAfterIso: sessionStartedAt },
    );

    expect(view).toMatchObject({
      key: "succeeded:claudeAgent:2026-04-23T10:01:00.000Z:Provider updated.",
      tone: "success",
      title: "Claude updated: v1.1.0",
    });
  });

  it("does not show sidebar terminal states from before the current app session", () => {
    expect(
      getHarnessUpdateSidebarPillView(
        [
          harness({
            driver: driver("codex"),
            updateState: {
              status: "failed",
              startedAt: checkedAt,
              finishedAt: checkedAt,
              message: "command failed",
              output: "stderr",
            },
          }),
        ],
        { visibleAfterIso: "2026-04-23T10:00:01.000Z" },
      ),
    ).toBeNull();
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
          message: "Provider updated.",
          output: null,
        },
      }),
    ] satisfies ReadonlyArray<ServerHarness>;

    const successView = getHarnessUpdateSidebarPillView(harnesses, {
      visibleAfterIso: sessionStartedAt,
    });
    expect(successView).toMatchObject({
      key: "succeeded:codex:2026-04-23T10:01:00.000Z:Provider updated.",
      tone: "success",
      title: "Codex updated: v1.2.0",
    });

    const failureView = getHarnessUpdateSidebarPillView(harnesses, {
      visibleAfterIso: sessionStartedAt,
      dismissedKeys: new Set(["succeeded:codex:2026-04-23T10:01:00.000Z:Provider updated."]),
    });
    expect(failureView).toMatchObject({
      key: "failed:claudeAgent:2026-04-23T10:00:00.000Z:Update command exited with code 1.",
      tone: "error",
      title: "Claude v1.1.0 update failed",
    });
  });

  it("does not count an already dismissed success again when another provider updates", () => {
    const claudeUpdated = harness({
      driver: driver("claudeAgent"),
      version: "1.1.0",
      latestVersion: "1.1.0",
      advisoryStatus: "current",
      updateState: {
        status: "succeeded",
        startedAt: checkedAt,
        finishedAt: checkedAt,
        message: "Provider updated.",
        output: null,
      },
    });
    const claudeView = getHarnessUpdateSidebarPillView([claudeUpdated], {
      visibleAfterIso: sessionStartedAt,
    });
    expect(claudeView).toMatchObject({ title: "Claude updated: v1.1.0" });

    const bothUpdated = [
      claudeUpdated,
      harness({
        driver: driver("codex"),
        version: "1.2.0",
        latestVersion: "1.2.0",
        advisoryStatus: "current",
        updateState: {
          status: "succeeded",
          startedAt: laterCheckedAt,
          finishedAt: laterCheckedAt,
          message: "Provider updated.",
          output: null,
        },
      }),
    ];
    const codexView = getHarnessUpdateSidebarPillView(bothUpdated, {
      visibleAfterIso: sessionStartedAt,
      dismissedKeys: new Set(claudeView?.dismissKeys),
    });
    expect(codexView).toMatchObject({ tone: "success", title: "Codex updated: v1.2.0" });

    const groupedView = getHarnessUpdateSidebarPillView(bothUpdated, {
      visibleAfterIso: sessionStartedAt,
    });
    expect(groupedView).toMatchObject({ title: "2 harnesses updated" });
    expect(
      getHarnessUpdateSidebarPillView(bothUpdated, {
        visibleAfterIso: sessionStartedAt,
        dismissedKeys: new Set(groupedView?.dismissKeys),
      }),
    ).toBeNull();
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
    expect(isHarnessSettingsUpdateCandidate(snapshot)).toBe(expected);
  }
});

describe("getHarnessUpdateRunToastView", () => {
  const updateState = (
    status: "succeeded" | "failed",
    message: string,
  ): ServerHarness["updateState"] => ({
    status,
    startedAt: checkedAt,
    finishedAt: laterCheckedAt,
    message,
    output: null,
  });
  const run = (
    machineLabel: string,
    harnessDriver: string,
    result: Parameters<typeof getHarnessUpdateRunToastView>[0][number]["result"],
  ) => ({
    environmentId: EnvironmentId.make(machineLabel),
    machineLabel,
    driver: driver(harnessDriver),
    instanceId: instanceId(harnessDriver),
    result,
  });

  it("preserves the local server restart instruction after a successful update", () => {
    const message =
      "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.";
    const updated = {
      ...harness({
        driver: driver("opencode"),
        version: "2.1.2",
        advisoryStatus: "current",
        updateState: updateState("succeeded", message),
      }),
      installedVersion: "2.2.5",
    };
    expect(
      getHarnessUpdateRunToastView([
        run("Linux", "opencode", AsyncResult.success({ harnesses: [updated] })),
        run("Laptop", "opencode", AsyncResult.success({ harnesses: [updated] })),
      ]),
    ).toMatchObject({
      type: "success",
      description: `Linux · OpenCode: ${message}\nLaptop · OpenCode: ${message}`,
    });
    expect(
      getHarnessUpdateSidebarPillView([updated], {
        visibleAfterIso: sessionStartedAt,
      }),
    ).toMatchObject({ title: "OpenCode updated: v2.2.5", description: message });

    const restarted = { ...updated, version: "2.2.5" };
    expect(
      getHarnessUpdateRunToastView([
        run("Linux", "opencode", AsyncResult.success({ harnesses: [restarted] })),
      ]),
    ).toMatchObject({ description: "New sessions will use the updated harness." });
  });

  it("lists every failed update and ignores interrupted ones", () => {
    const view = getHarnessUpdateRunToastView([
      run(
        "Mac Studio",
        "codex",
        AsyncResult.success({
          harnesses: [
            harness({
              driver: driver("codex"),
              updateState: updateState("succeeded", "Provider updated."),
            }),
          ],
        }),
      ),
      run(
        "Mac Studio",
        "claudeAgent",
        AsyncResult.success({
          harnesses: [
            harness({
              driver: driver("claudeAgent"),
              updateState: updateState("failed", "npm exited with code 1."),
            }),
          ],
        }),
      ),
      run("Laptop", "codex", AsyncResult.failure(Cause.die(new Error("WebSocket closed")))),
      run("Server", "codex", AsyncResult.failure(Cause.interrupt())),
    ]);

    expect(view).toEqual({
      type: "error",
      title: "2 of 3 harness updates failed",
      description: "Mac Studio · Claude: npm exited with code 1.\nLaptop · Codex: WebSocket closed",
    });
  });
});
