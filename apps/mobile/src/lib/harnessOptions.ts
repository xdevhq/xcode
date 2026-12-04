import type {
  ModelCapabilities,
  ModelSelection,
  HarnessInstanceId,
  HarnessOptionDescriptor,
  HarnessOptionSelection,
  ServerHarnessModel,
} from "@xcode/contracts";
import {
  buildHarnessOptionSelectionsFromDescriptors,
  getHarnessOptionDescriptors,
  withImplicitFastModeDefault,
} from "@xcode/shared/model";

export function resolveHarnessOptionDescriptors(input: {
  readonly capabilities: ModelCapabilities | null | undefined;
  readonly selections: ReadonlyArray<HarnessOptionSelection> | null | undefined;
}): ReadonlyArray<HarnessOptionDescriptor> {
  if (!input.capabilities) {
    return [];
  }
  return getHarnessOptionDescriptors({
    caps: input.capabilities,
    selections: withImplicitFastModeDefault(input.capabilities, input.selections),
  });
}

/** Spells out the Fast off the picker shows, or a provider such as Cursor applies its own default. */
export function withImplicitFastModeSelection(
  selection: ModelSelection,
  harnesses: ReadonlyArray<{
    readonly instanceId: HarnessInstanceId;
    readonly models: ReadonlyArray<Pick<ServerHarnessModel, "slug" | "capabilities">>;
  }>,
): ModelSelection {
  const capabilities = harnesses
    .find((harness) => harness.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model)?.capabilities;
  const options = capabilities
    ? withImplicitFastModeDefault(capabilities, selection.options)
    : selection.options;
  return options === selection.options ? selection : { ...selection, options };
}

export function applyHarnessOptionSelection(
  descriptors: ReadonlyArray<HarnessOptionDescriptor>,
  change: HarnessOptionSelection,
): ReadonlyArray<HarnessOptionSelection> | null {
  const descriptor = descriptors.find((candidate) => candidate.id === change.id);
  if (!descriptor) {
    return null;
  }
  if (
    (descriptor.type === "boolean" && typeof change.value !== "boolean") ||
    (descriptor.type === "select" &&
      (typeof change.value !== "string" ||
        !descriptor.options.some((option) => option.id === change.value)))
  ) {
    return null;
  }

  const nextDescriptors = descriptors.map((candidate) =>
    candidate.id === descriptor.id
      ? {
          ...candidate,
          currentValue: change.value,
        }
      : candidate,
  ) as ReadonlyArray<HarnessOptionDescriptor>;

  return buildHarnessOptionSelectionsFromDescriptors(nextDescriptors) ?? [];
}
