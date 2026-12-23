import type {
  ModelSelection as CursorSdkModelSelection,
  ModelParameterValue,
  SDKModel,
} from "@cursor/sdk";
import type { ModelSelection, ServerHarnessModel } from "@xcode/contracts";
import { getHarnessOptionCurrentValue } from "@xcode/shared/model";

const CURSOR_SDK_PARAMETER_TO_HARNESS_OPTION: Readonly<Record<string, string>> = {
  context: "contextWindow",
  fast: "fastMode",
};

const HARNESS_OPTION_TO_CURSOR_SDK_PARAMETER: Readonly<Record<string, string>> = {
  contextWindow: "context",
  fastMode: "fast",
};

export function cursorSdkHarnessOptionId(parameterId: string): string {
  return CURSOR_SDK_PARAMETER_TO_HARNESS_OPTION[parameterId] ?? parameterId;
}

function cursorSdkParameterId(harnessOptionId: string): string {
  return HARNESS_OPTION_TO_CURSOR_SDK_PARAMETER[harnessOptionId] ?? harnessOptionId;
}

export function cursorSdkParameterPriority(parameterId: string): number {
  switch (parameterId) {
    case "effort":
    case "reasoning":
      return 0;
    case "context":
      return 1;
    case "fast":
      return 2;
    case "thinking":
      return 3;
    default:
      return 4;
  }
}

function findCursorModel(
  models: ReadonlyArray<ServerHarnessModel>,
  modelId: string,
): ServerHarnessModel | undefined {
  return (
    models.find((model) => model.slug === modelId) ??
    models.find((model) => model.aliases?.includes(modelId))
  );
}

export function cursorContextWindowTokens(
  modelSelection: ModelSelection,
  models: ReadonlyArray<ServerHarnessModel>,
): number | undefined {
  // The SDK forwards explicit values even when the catalog does not list them.
  const explicit = modelSelection.options?.find((option) => option.id === "contextWindow");
  let value = explicit?.value;
  if (explicit === undefined) {
    const descriptor = findCursorModel(
      models,
      modelSelection.model,
    )?.capabilities?.optionDescriptors?.find((option) => option.id === "contextWindow");
    value = getHarnessOptionCurrentValue(descriptor);
  }
  const match = /^(\d+)([km])$/i.exec(typeof value === "string" ? value.trim() : "");
  if (match === null) return undefined;
  const tokens = Number(match[1]) * (match[2]?.toLowerCase() === "m" ? 1_000_000 : 1_000);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

// The SDK infers Max Mode from a model list it never refreshes, so pass it from X Code's fresher catalog.
function cursorSdkMaxMode(
  sdkModel: SDKModel | undefined,
  params: ReadonlyArray<ModelParameterValue>,
): boolean {
  if (params.length === 0) return false;
  const variants = (sdkModel?.variants ?? []).filter((variant) =>
    params.every((param) =>
      variant.params.some(
        (candidate) =>
          candidate.id.trim() === param.id.trim() && candidate.value.trim() === param.value.trim(),
      ),
    ),
  );
  return variants.length > 0 && variants.every((variant) => variant.isMaxMode === true);
}

export function cursorSdkModelSelection(
  modelSelection: ModelSelection,
  models: ReadonlyArray<ServerHarnessModel> = [],
  sdkModels: ReadonlyArray<SDKModel> = [],
): CursorSdkModelSelection {
  const explicit = modelSelection.options ?? [];
  const descriptors =
    findCursorModel(models, modelSelection.model)?.capabilities?.optionDescriptors ?? [];
  // Some Cursor plans reject runs that leave a catalog parameter unset; X keeps Fast off until picked.
  const defaults = descriptors.flatMap((descriptor) => {
    if (explicit.some((option) => option.id === descriptor.id)) return [];
    const value = descriptor.id === "fastMode" ? false : getHarnessOptionCurrentValue(descriptor);
    return value === undefined ? [] : [{ id: descriptor.id, value }];
  });
  const params = [...explicit, ...defaults].map((option): ModelParameterValue => ({
    id: cursorSdkParameterId(option.id),
    value: String(option.value),
  }));
  const sdkModel =
    sdkModels.find((model) => model.id === modelSelection.model) ??
    sdkModels.find((model) => model.aliases?.includes(modelSelection.model));
  return {
    id: modelSelection.model === "auto" ? "default" : modelSelection.model,
    ...(params.length === 0 ? {} : { params }),
    ...(cursorSdkMaxMode(sdkModel, params) ? { maxMode: true } : {}),
  };
}

const CURSOR_SDK_EFFORT_PARAMETERS = new Set(["effort", "reasoning", "reasoning_effort"]);

/** The effort level a run sends, under whichever name the model gives it. */
export function cursorSdkReasoningEffort(selection: CursorSdkModelSelection): string | undefined {
  return selection.params?.find((param) => CURSOR_SDK_EFFORT_PARAMETERS.has(param.id))?.value;
}
