import type { ModelSelection, ServerHarness } from "@xcode/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import { isHarnessCheckPending } from "./harnessInstanceDisplay.ts";

/**
 * An unstarted thread's model is only a seed, such as the Codex default of the thread the server
 * makes at startup. A seed whose provider instance is removed, disabled, or known not to be
 * installed (not one still being checked) gives way to the client's default for a new thread.
 */
export function resolveUnstartedThreadModelSelection(
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "latestRun" | "itemCount" | "runtime">,
  harnesses: ReadonlyArray<ServerHarness>,
  resolveDefault: () => ModelSelection | null,
): ModelSelection {
  const selection = thread.modelSelection;
  if (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime) return selection;
  const harness = harnesses.find((entry) => entry.instanceId === selection.instanceId);
  const unusable =
    harness === undefined
      ? harnesses.length > 0
      : !harness.enabled ||
        harness.status === "disabled" ||
        (!harness.installed && !isHarnessCheckPending(harness));
  return (unusable ? resolveDefault() : null) ?? selection;
}
