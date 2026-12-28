import type { EnvironmentId, ThreadGroup } from "@xcode/contracts";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { currentThreadGroup } from "@xcode/client-runtime/state/thread-groups";

/**
 * The group a group draft's first send starts its thread in, under the group's current name.
 * Undefined when the draft has no group or the machine it sends to has Thread groups off.
 */
export function draftSendGroup(
  group: ThreadGroup | undefined,
  environmentId: EnvironmentId,
): ThreadGroup | undefined {
  if (!group || !readEnvironmentThreadGroupsEnabled(environmentId)) return undefined;
  return currentThreadGroup(group, readThreadShells());
}
