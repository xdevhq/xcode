import type { ScopedProjectRef } from "@xcode/contracts";
import { resolveProjectSettings } from "@xcode/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@xcode/shared/usageLimits";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveProjectDefaultHarnessModelSelection } from "../harnessInstances";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentHarnesses } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const project = readProject(projectRef);
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  const harnesses = readEnvironmentHarnesses(projectRef.environmentId) ?? [];
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      defaultSelection ??
      (useComposerDraftStore.getState().stickyActiveHarness !== null || !settings
        ? null
        : resolveProjectDefaultHarnessModelSelection(harnesses, settings, projectRef.projectId)),
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    harnesses,
    ...(settings ? { settings } : {}),
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const selection = resolution.fallback ? resolution.selection : defaultSelection;
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
