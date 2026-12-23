import { type M, mSource } from "gt-react";
import {
  type ModelCapabilities,
  type ModelSelection,
  type HarnessDriverKind,
  type HarnessInstanceId,
  type HarnessOptionSelection,
  type ScopedThreadRef,
  type ServerHarnessModel,
} from "@xcode/contracts";
import {
  buildExplicitHarnessOptionSelectionsFromDescriptors,
  getHarnessOptionCurrentValue,
  getHarnessOptionDescriptors,
  isClaudeUltrathinkPrompt,
  resolveSelectableModel,
  withImplicitFastModeDefault,
} from "@xcode/shared/model";

import type { DraftId } from "../../composerDraftStore";
import { getHarnessModelCapabilities, keepsUnavailableModelOptions } from "../../harnessModels";
import {
  getReasoningTraitStep,
  type PromptUltrathink,
  type TraitsSelectionInput,
} from "./TraitsPicker";

type ComposerHarnessStateInput = {
  harness: HarnessDriverKind;
  model: string;
  models: ReadonlyArray<ServerHarnessModel>;
  promptInjectionState?: ComposerPromptInjectionState;
  modelOptions: ReadonlyArray<HarnessOptionSelection> | null | undefined;
  includePlanAgent?: boolean | undefined;
};

type ComposerPromptInjectionState = "none" | "ultrathink";

type ComposerHarnessState = {
  harness: HarnessDriverKind;
  promptEffort: string | null;
  modelOptionsForDispatch: ReadonlyArray<HarnessOptionSelection> | undefined;
  composerFrameClassName?: string;
  composerSurfaceClassName?: string;
  modelPickerIconClassName?: string;
};

type ComposerTraitsTarget = {
  harness: HarnessDriverKind;
  instanceId: HarnessInstanceId;
  threadRef?: ScopedThreadRef | undefined;
  draftId?: DraftId | undefined;
  onDraftModelOptionsChange?: () => void;
  model: string;
  models: ReadonlyArray<ServerHarnessModel>;
  modelOptions: ReadonlyArray<HarnessOptionSelection> | undefined;
  reportedModelSelection?: ModelSelection | null | undefined;
  promptUltrathink: PromptUltrathink;
  onPromptEdit: (edit: (prompt: string) => string) => void;
  includePlanAgent?: boolean | undefined;
};

export function getComposerPromptInjectionState(prompt: string): ComposerPromptInjectionState {
  return isClaudeUltrathinkPrompt(prompt) ? "ultrathink" : "none";
}

function resolveComposerOptionSelections(
  models: ReadonlyArray<ServerHarnessModel>,
  model: string,
  harness: HarnessDriverKind,
  modelOptions: ReadonlyArray<HarnessOptionSelection> | null | undefined,
  includePlanAgent: boolean | undefined,
): {
  caps: ModelCapabilities;
  selections: ReadonlyArray<HarnessOptionSelection> | undefined;
} {
  const caps = getHarnessModelCapabilities(models, model, harness, includePlanAgent);
  return { caps, selections: withImplicitFastModeDefault(caps, modelOptions) };
}

export function getComposerHarnessState(input: ComposerHarnessStateInput): ComposerHarnessState {
  const {
    harness,
    model,
    models,
    modelOptions,
    promptInjectionState = "none",
    includePlanAgent,
  } = input;
  if (keepsUnavailableModelOptions(harness, model)) {
    if (resolveSelectableModel(harness, model, models) === null) {
      const preservedOptions = modelOptions?.filter(
        (option) => includePlanAgent || option.id !== "agent" || option.value !== "plan",
      );
      return {
        harness,
        promptEffort: null,
        modelOptionsForDispatch:
          preservedOptions && preservedOptions.length > 0 ? preservedOptions : undefined,
      };
    }
  }
  const { caps, selections } = resolveComposerOptionSelections(
    models,
    model,
    harness,
    modelOptions,
    includePlanAgent,
  );
  const descriptors = getHarnessOptionDescriptors({ caps, selections });
  const primarySelectDescriptor = descriptors.find(
    (descriptor): descriptor is Extract<(typeof descriptors)[number], { type: "select" }> =>
      descriptor.type === "select",
  );
  const primaryValue = getHarnessOptionCurrentValue(primarySelectDescriptor ?? null);
  const promptEffort = typeof primaryValue === "string" ? primaryValue : null;
  const ultrathinkActive =
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    promptInjectionState === "ultrathink";

  return {
    harness,
    promptEffort,
    modelOptionsForDispatch: buildExplicitHarnessOptionSelectionsFromDescriptors(
      descriptors,
      selections,
    ),
    ...(ultrathinkActive
      ? {
          composerFrameClassName: "ultrathink-frame",
          composerSurfaceClassName: "shadow-[0_0_0_1px_rgba(255,255,255,0.07)_inset]",
          modelPickerIconClassName: "ultrathink-chroma",
        }
      : {}),
  };
}

/** The caret stays on the same character when stepping strips a typed Ultrathink prefix. */
export function getComposerReasoningStep(
  input: {
    harness: HarnessDriverKind;
    instanceId: HarnessInstanceId;
    model: string;
    models: ReadonlyArray<ServerHarnessModel>;
    modelOptions: ReadonlyArray<HarnessOptionSelection> | null | undefined;
    reportedModelSelection?: ModelSelection | null | undefined;
    prompt: string;
    cursor: number;
    includePlanAgent?: boolean | undefined;
    direction: 1 | -1;
  },
  m: M = mSource,
): {
  prompt: string;
  cursor: number;
  modelOptions: ReadonlyArray<HarnessOptionSelection>;
} | null {
  const { prompt, cursor } = input;
  const { selections } = resolveComposerOptionSelections(
    input.models,
    input.model,
    input.harness,
    input.modelOptions,
    input.includePlanAgent,
  );
  const step = getReasoningTraitStep(
    {
      harness: input.harness,
      instanceId: input.instanceId,
      model: input.model,
      models: input.models,
      modelOptions: selections,
      reportedModelSelection: input.reportedModelSelection,
      prompt,
      includePlanAgent: input.includePlanAgent,
      direction: input.direction,
    },
    m,
  );
  if (!step) return null;
  return {
    prompt: step.prompt,
    cursor: Math.max(0, cursor + step.prompt.length - prompt.length),
    modelOptions: step.modelOptions,
  };
}

/**
 * The composer's traits input with the model's implicit defaults applied, so a pick writes what
 * the composer would send. Null without a draft or thread to persist to.
 */
export function resolveComposerTraitsInput(
  input: ComposerTraitsTarget,
): TraitsSelectionInput | null {
  const { threadRef, draftId, ...rest } = input;
  const { selections } = resolveComposerOptionSelections(
    input.models,
    input.model,
    input.harness,
    input.modelOptions,
    input.includePlanAgent,
  );
  const persistence = threadRef ? { threadRef } : draftId ? { draftId } : null;
  if (!persistence) return null;
  return { ...rest, ...persistence, modelOptions: selections };
}
