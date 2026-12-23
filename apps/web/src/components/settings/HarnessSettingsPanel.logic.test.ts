import {
  AuthHarnessesManageScope,
  EnvironmentId,
  ProjectId,
  HarnessInstanceId,
  type ServerSettings,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHarnessEnvironmentOptions,
  buildHarnessInstanceOverridePatch,
  resolveRemoteOperateAccess,
  resolveSelectedHarnessEnvironmentId,
} from "./HarnessSettingsPanel.logic";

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

describe("remote operate access", () => {
  it("does not treat the old orchestration grant as provider management", () => {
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

describe("buildHarnessEnvironmentOptions", () => {
  it("orders pinned environments ahead of the primary and unpinned environments", () => {
    const primary = EnvironmentId.make("env-primary");
    const alpha = EnvironmentId.make("env-alpha");
    const zeta = EnvironmentId.make("env-zeta");
    const beta = EnvironmentId.make("env-beta");

    const ordered = buildHarnessEnvironmentOptions(
      [
        { environmentId: alpha, label: "Alpha" },
        { environmentId: primary, label: "Primary" },
        { environmentId: zeta, label: "Zeta", pinned: true },
        { environmentId: beta, label: "Beta", pinned: true },
      ],
      primary,
    );

    expect(ordered.map((env) => env.environmentId)).toEqual([beta, zeta, primary, alpha]);
    // Implicit selection ignores pin order so pinning does not silently switch the active server.
    expect(resolveSelectedHarnessEnvironmentId(ordered, null, null)).toBe(alpha);
  });
});
