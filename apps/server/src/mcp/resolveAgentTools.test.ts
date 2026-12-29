import { DEFAULT_SERVER_SETTINGS, ProjectId, type ServerSettings } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");

describe("resolveAgentTools", () => {
  it("leaves out a project's skills, except where the thread switched one, and agents' servers turned off", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: ["grill-me", "prepare-pr"],
      disabledAgentMcpServers: ["figma", "docs", "figma"],
      projectSettingsOverrides: { [projectId]: { disabledSkills: { "prepare-pr": false } } },
    } satisfies ServerSettings;

    const tools = resolveAgentTools(settings, projectId, {
      skills: { "Grill-Me": true, review: false },
    });
    expect(tools.disabledSkills).toEqual(["review"]);
    expect(tools.disabledAgentMcpServers).toEqual(["docs", "figma"]);
    expect(resolveAgentTools(settings, null).disabledSkills).toEqual(["grill-me", "prepare-pr"]);
    expect(tools.fingerprint).not.toBe(resolveAgentTools(settings, projectId).fingerprint);
    expect(resolveAgentTools(DEFAULT_SERVER_SETTINGS, null).fingerprint).toBe("");
  });
});
