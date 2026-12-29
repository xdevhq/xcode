import type { ProjectId, ServerSettings, ThreadToolOverrides } from "@xcode/contracts";
import { threadDisabledSkills } from "@xcode/shared/agentTools";
import { resolveProjectSettings } from "@xcode/shared/projectSettings";

import type { McpHarnessSessionTools } from "@xcode/harness-core/server/mcpSession";

/** What a thread's sessions leave out: project settings, then the thread's own switches. */
export const resolveAgentTools = (
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
): McpHarnessSessionTools =>
  agentTools(
    threadDisabledSkills(
      resolveProjectSettings(settings, projectId).settings.disabledSkills,
      threadOverrides,
    ),
    settings.disabledAgentMcpServers,
  );

export function agentTools(
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
): McpHarnessSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  return {
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    fingerprint:
      disabledSkills.length === 0 && disabledAgentMcpServers.length === 0
        ? ""
        : JSON.stringify({ disabledSkills, disabledAgentMcpServers }),
  };
}
