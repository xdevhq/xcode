import { AuthHarnessesManageScope } from "@xcode/contracts";
import { ProjectId } from "@xcode/contracts/baseSchemas";
import type { ManagedPolicySummary, ServerHarness } from "@xcode/contracts";
import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import type { ServerSettings } from "@xcode/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHarnessInstanceOverridePatch,
  managedInstanceLocks,
  canWriteHarnessOverride,
  resolveHarnessInstanceEnablement,
  resolveRemoteOperateAccess,
  planHarnessInstanceUpdate,
} from "./harnessInstanceSettings.ts";

describe("buildHarnessInstanceOverridePatch", () => {
  const projectId = ProjectId.make("project-a");
  const instanceId = HarnessInstanceId.make("codex_work");

  it("writes the same choice to every checkout of the project", () => {
    const siblingId = ProjectId.make("project-a-worktree");
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [siblingId]: { newWorktreesStartFromOrigin: true },
      },
    };

    expect(
      buildHarnessInstanceOverridePatch(settings, [projectId, siblingId], instanceId, false),
    ).toEqual({
      [projectId]: { harnessInstances: { [instanceId]: { enabled: false } } },
      [siblingId]: {
        newWorktreesStartFromOrigin: true,
        harnessInstances: { [instanceId]: { enabled: false } },
      },
    });
  });

  it("sends harnessInstances: {} explicitly when clearing the last instance override leaves other keys", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          harnessInstances: { [instanceId]: { enabled: true } },
        },
      },
    };

    expect(buildHarnessInstanceOverridePatch(settings, [projectId], instanceId, undefined)).toEqual(
      {
        [projectId]: { newWorktreesStartFromOrigin: true, harnessInstances: {} },
      },
    );
  });
});

describe("project scoped enablement", () => {
  const driver = HarnessDriverKind.make("codex");
  const instanceId = HarnessInstanceId.make("codex");
  const row = { instanceId, driver, explicitInstance: undefined, isDefault: true };
  const first = ProjectId.make("project-a");
  const second = ProjectId.make("project-a-worktree");
  const settings: Pick<ServerSettings, "harnessInstances" | "projectSettingsOverrides"> = {
    harnessInstances: {},
    projectSettingsOverrides: {
      [second]: { harnessInstances: { [instanceId]: { enabled: false } } },
    },
  };

  it("describes every checkout the switch writes and never falls back to the device", () => {
    expect(resolveHarnessInstanceEnablement(settings, row, [first, second], true)).toMatchObject({
      enabled: false,
      mixed: true,
      overridden: true,
      projectScoped: true,
    });
    expect(resolveHarnessInstanceEnablement(settings, row, [], true)).toMatchObject({
      projectScoped: true,
      projectDenial: "no-checkout",
    });
    expect(resolveHarnessInstanceEnablement(settings, row, [first], false)).toMatchObject({
      projectScoped: true,
      projectDenial: "unsupported",
    });
  });

  it("needs settings:write, and more only when the project's entry carries more", () => {
    const session = { authenticated: true, permissions: ["settings:write" as const] };
    expect(canWriteHarnessOverride(session, settings, [first, second], instanceId)).toBe(true);
    const withScripts: typeof settings = {
      ...settings,
      projectSettingsOverrides: { [first]: { defaultProjectScripts: [] } },
    };
    expect(canWriteHarnessOverride(session, withScripts, [first], instanceId)).toBe(false);
  });
});

describe("remote operate access", () => {
  it("does not treat the old orchestration grant as harness management", () => {
    expect(
      resolveRemoteOperateAccess({
        session: {
          authenticated: true,
          scopes: ["orchestration:operate"],
          auth: { serverUpdateScope: "environment:maintain" },
        },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });

  it("accepts the orchestration grant from a server that predates harnesses:manage", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
  });
  it("derives access from the environment session's granted scopes", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: [AuthHarnessesManageScope] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:read"] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: false },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });
});

const codex = HarnessDriverKind.make("codex");

const policy: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: {
    harnesses: {
      lockedInstanceFields: {
        [codex]: ["config.binaryPath", "environment.OPENAI_BASE_URL", "environment.HTTPS_PROXY"],
      },
    },
  },
};

describe("managedInstanceLocks", () => {
  it("splits locked instance paths into config keys and environment names", () => {
    const locks = managedInstanceLocks(policy, codex);
    expect(locks && [...locks.configKeys]).toEqual(["binaryPath"]);
    expect(locks && [...locks.environmentNames]).toEqual(["OPENAI_BASE_URL", "HTTPS_PROXY"]);
    expect(locks?.reason).toBe("Managed by Example Corp.");
  });
});

describe("planHarnessInstanceUpdate", () => {
  it("keeps a text generator selection when the first enabled harness is turned off", () => {
    const instanceId = HarnessInstanceId.make("codex");
    const harnesses = ["codex", "claudeAgent"].map((id) => ({
      instanceId: HarnessInstanceId.make(id),
      driver: HarnessDriverKind.make(id),
      enabled: true,
    })) as unknown as ServerHarness[];
    const settings = {
      textGenerators: {
        [HarnessInstanceId.make("my-title-generator")]: {
          kind: "openaiCompatible",
          baseUrl: "http://127.0.0.1:8080/v1",
          apiKey: "",
          enabled: true,
        },
      },
      textGenerationModelSelection: {
        instanceId: HarnessInstanceId.make("my-title-generator"),
        model: "my-title-model",
      },
    } satisfies Pick<ServerSettings, "textGenerators" | "textGenerationModelSelection">;

    const { patch } = planHarnessInstanceUpdate({
      settings,
      harnesses,
      instanceId,
      previous: { driver: codex, enabled: true },
      next: { driver: codex, enabled: false },
      canWriteSettings: true,
    });

    expect(patch).toEqual({});
  });
});
