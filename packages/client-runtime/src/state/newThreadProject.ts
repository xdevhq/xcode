import {
  isManagedDriverAllowed,
  isHarnessDriverKind,
  resolveReportedHarnessEnabled,
  type ProjectId,
  type ServerConfig,
  type ServerHarness,
} from "@xcode/contracts";

import type { EnvironmentProject } from "./models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";
import { isHarnessSnapshotPickerReady } from "./harnessInstanceDisplay.ts";

type HarnessSettings = Pick<
  ServerConfig["settings"],
  "harnessInstances" | "projectSettingsOverrides"
>;

/**
 * A provider whose first check has not finished. Placeholders report it as not installed, or, for
 * one bundled with the server, without a version.
 */
const isAwaitingFirstCheck = ({ installed, status, version }: ServerHarness) =>
  status === "disabled" || (status === "warning" && (!installed || version === null));

/**
 * Whether the project's machine has a provider that can start a thread. Null while that is
 * unknown: the machine is not connected, or a provider's first check is still pending.
 */
export function projectHasReadyHarness(
  connected: boolean,
  config:
    | {
        readonly harnesses: ReadonlyArray<ServerHarness>;
        readonly settings?: HarnessSettings | undefined;
        readonly managedPolicy?: ServerConfig["managedPolicy"] | undefined;
      }
    | undefined,
  projectId: ProjectId,
): boolean | null {
  if (!connected || config === undefined) return null;
  const { managedPolicy, harnesses, settings } = config;
  const usable = harnesses.filter(
    (provider) =>
      (!isHarnessDriverKind(provider.driver) ||
        isManagedDriverAllowed(managedPolicy, provider.driver)) &&
      (settings
        ? resolveReportedHarnessEnabled(settings, projectId, provider)
        : provider.enabled) &&
      provider.availability !== "unavailable" &&
      provider.auth.status !== "unauthenticated",
  );
  if (usable.some(isHarnessSnapshotPickerReady)) return true;
  return usable.some(isAwaitingFirstCheck) ? null : false;
}

/**
 * The checkout a new thread opens on when nobody picked a machine: `project`, unless its machine
 * has no ready provider and another of the group's `members` is on one that does.
 */
export function selectProjectWithHarness<TProject extends EnvironmentProject>(
  project: TProject,
  members: ReadonlyArray<TProject>,
  hasReadyHarness: (project: TProject) => boolean | null,
): TProject {
  if (hasReadyHarness(project) !== false) return project;
  return (
    selectGroupDefaultProject(
      members.filter(
        (member) =>
          member.environmentId !== project.environmentId &&
          isPickableProjectMember(member) &&
          hasReadyHarness(member) === true,
      ),
    ) ?? project
  );
}

/** `selectProjectWithHarness` over the checkouts `settings` group with `project`. */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(input: {
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly hasReadyHarness: (project: TProject) => boolean | null;
}): TProject {
  const { hasReadyHarness, project, projects, settings } = input;
  if (hasReadyHarness(project) !== false) return project;
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings);
  return selectProjectWithHarness(
    project,
    projects.filter(
      (candidate) => deriveLogicalProjectKeyFromSettings(candidate, settings) === groupKey,
    ),
    hasReadyHarness,
  );
}
