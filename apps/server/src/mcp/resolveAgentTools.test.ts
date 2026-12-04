import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  HarnessInstanceId,
  type ServerHarness,
  type ServerSettings,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = HarnessInstanceId.make("claudeAgent");
const codex = HarnessInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const harness = (
  instanceId: HarnessInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerHarness => ({ instanceId, skills }) as unknown as ServerHarness;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      harnesses: [
        harness(claude, [skill("grill-me"), skill("Review"), skill("off-in-harness", false)]),
        harness(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", harnesses: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", harnesses: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });

  it("lists a provider's skills for the thread's folder when it scanned one, as the composer does", () => {
    const claudeInFolder = {
      ...harness(claude, [skill("machine-only")]),
      workspaceSnapshots: [{ cwd: "/work", skills: [skill("lint")] }],
    } as unknown as ServerHarness;
    const listed = (cwd: string | undefined) =>
      listAgentTools({
        settings,
        projectId: null,
        overrides: undefined,
        harnesses: [claudeInFolder],
        cwd,
      }).skills.map((row) => row.name);
    expect(listed("/work")).toEqual(["lint"]);
    expect(listed("/elsewhere")).toEqual(["machine-only"]);
  });
});
