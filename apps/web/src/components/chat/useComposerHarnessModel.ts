import {
  type DraftId,
  deriveEffectiveComposerModelState,
  useComposerDraftModelState,
} from "../../composerDraftStore";
import { draftModelSelectionApplies } from "../../lib/chatThreadActions";
import {
  type ModelSelection,
  type ProjectId,
  HarnessDriverKind,
  type ScopedThreadRef,
  type ServerHarness,
} from "@xcode/contracts";
import {
  NO_HARNESS_MODEL_SELECTION,
  harnessInstanceEntriesFor,
  type HarnessInstanceEntry,
} from "../../harnessInstances";
import { type UnifiedSettings } from "@xcode/contracts/settings";
import { getComposerPromptInjectionState, getComposerHarnessState } from "./composerHarnessState";
import { resolveComposerHarnessSelection } from "../ChatView.logic";

const NO_HARNESS_MODELS: ServerHarness["models"] = [];

/**
 * The provider instances the composer offers, which one is selected, and the model and options
 * the draft resolves to on it. The draft store is read first so every derivation follows the only
 * hook here; in the composer body they would straddle its later hooks and lose their cache.
 */
export function useComposerHarnessModel(
  input: Omit<Parameters<typeof resolveComposerHarnessSelection>[0], "entries"> & {
    readonly harnessStatuses: ReadonlyArray<ServerHarness>;
    readonly settings: UnifiedSettings;
    readonly activeProjectId: ProjectId | null;
    readonly threadRef: ScopedThreadRef | DraftId;
    readonly threadModelSelection: ModelSelection | null | undefined;
    readonly projectModelSelection: ModelSelection | null | undefined;
    readonly promptInjectionState: ReturnType<typeof getComposerPromptInjectionState>;
    readonly threadStarted: boolean;
  },
) {
  const {
    harnessStatuses,
    settings,
    activeProjectId,
    threadRef,
    threadModelSelection,
    projectModelSelection,
    promptInjectionState,
    candidateInstanceIds,
    lockedHarness,
    lockedInstanceId,
    threadStarted,
  } = input;
  const draftModelState = useComposerDraftModelState(threadRef);
  const harnessInstanceEntries: ReadonlyArray<HarnessInstanceEntry> = harnessInstanceEntriesFor(
    harnessStatuses,
    settings,
    activeProjectId,
  );
  const selection = resolveComposerHarnessSelection({
    entries: harnessInstanceEntries,
    candidateInstanceIds: [
      draftModelSelectionApplies(draftModelState, threadStarted)
        ? draftModelState.activeHarness
        : null,
      ...candidateInstanceIds,
    ],
    lockedHarness,
    lockedInstanceId,
  });
  const selectedInstanceId =
    selection.selectedHarnessEntry?.instanceId ?? NO_HARNESS_MODEL_SELECTION.instanceId;
  const selectedHarness: HarnessDriverKind =
    selection.selectedHarnessEntry?.driverKind ?? selection.requestedDriverKind;
  const modelState = deriveEffectiveComposerModelState({
    draft: draftModelState,
    threadStarted,
    harnesses: harnessStatuses,
    selectedHarness,
    selectedInstanceId,
    requestedInstanceId: selection.requestedInstanceId,
    threadModelSelection,
    projectModelSelection,
    settings,
  });
  const selectedHarnessModels = selection.selectedHarnessEntry?.models ?? NO_HARNESS_MODELS;
  const composerHarnessState = getComposerHarnessState({
    harness: selectedHarness,
    model: modelState.selectedModel,
    models: selectedHarnessModels,
    promptInjectionState,
    modelOptions: modelState.modelOptions?.[selectedInstanceId],
  });
  return {
    harnessInstanceEntries,
    ...selection,
    selectedInstanceId,
    selectedHarness,
    selectedHarnessModels,
    composerModelOptions: modelState.modelOptions,
    selectedModel: modelState.selectedModel,
    composerHarnessState,
  };
}
