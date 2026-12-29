import type { ServerSettings, ThreadToolOverrides, ProjectId } from "@xcode/contracts";
import { mergeProjectDisabledSkills } from "./projectSettings.ts";

/** Whether X Code's agent sessions skip the agent's own server `name`. */
export const isAgentMcpServerOff = (
  settings: Pick<ServerSettings, "disabledAgentMcpServers">,
  name: string,
): boolean => settings.disabledAgentMcpServers.includes(name);

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null | undefined,
  name: string,
): boolean {
  const own =
    projectId == null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

/** The skills a thread leaves out: settings' list with the thread's own switches, which win. */
export const threadDisabledSkills = (
  disabledSkills: ReadonlyArray<string>,
  overrides: ThreadToolOverrides | undefined,
): ReadonlyArray<string> =>
  mergeProjectDisabledSkills(
    disabledSkills,
    Object.fromEntries(Object.entries(overrides?.skills ?? {}).map(([name, on]) => [name, !on])),
  );
