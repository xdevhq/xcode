import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ModelSelection,
  HarnessInstanceId,
  RuntimeMode,
} from "@xcode/contracts";
import type { ClientSettings } from "@xcode/contracts/settings";
import { useMessages } from "gt-react";

import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { harnessInstanceEntriesFor } from "../../harnessInstances";
import { EMPTY_SERVER_HARNESSES, serverEnvironment } from "../../state/server";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
  hasComposerSpeedControl,
} from "./ComposerModelEffort";
import { HarnessModelPicker } from "./HarnessModelPicker";
import { resolveCompatibleRuntimeMode, runtimeModeConfig } from "./runtimeModeConfig";
import type { TraitsSelectionInput } from "./TraitsPicker";

/**
 * The environment's actual provider instances, the same entries the composer
 * and scheduled tasks offer. A plain selection carries no project defaults.
 */
function useModelSelectionChoices(environmentId: EnvironmentId, selection: ModelSelection | null) {
  const settings = useEnvironmentSettings(environmentId);
  const harnesses =
    useAtomValue(serverEnvironment.harnessesValueAtom(environmentId)) ?? EMPTY_SERVER_HARNESSES;
  const instanceEntries = harnessInstanceEntriesFor(harnesses, settings, null);
  const fallback = instanceEntries.find((entry) => entry.enabled) ?? instanceEntries[0];
  const activeInstanceId =
    selection?.instanceId ?? fallback?.instanceId ?? ("" as HarnessInstanceId);
  const activeModel = selection?.model ?? "";
  return {
    instanceEntries,
    activeInstanceId,
    activeModel,
    modelOptionsByInstance: getCustomModelOptionsByInstance(
      settings,
      harnesses,
      activeInstanceId,
      activeModel,
    ),
  };
}

const effortDisplaySetting = (settings: ClientSettings) => settings.effortDisplay;

/**
 * The composer's model control: models, the chosen model's effort beside them, and a footer with
 * speed and, when given, the agent's permissions.
 */
export function ModelSelectionPicker({
  environmentId,
  selection,
  disabled,
  onChange,
  runtimeMode,
  onRuntimeModeChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection | null;
  readonly disabled: boolean;
  readonly onChange: (selection: ModelSelection) => void;
  readonly runtimeMode?: RuntimeMode;
  readonly onRuntimeModeChange?: (mode: RuntimeMode) => void;
}) {
  const m = useMessages();
  const choices = useModelSelectionChoices(environmentId, selection);
  const effortDisplay = useClientSettings(effortDisplaySetting);
  const entry =
    choices.instanceEntries.find(
      (candidate) => candidate.instanceId === choices.activeInstanceId,
    ) ?? null;
  const traits: TraitsSelectionInput | null =
    selection === null || entry === null
      ? null
      : {
          harness: entry.driverKind,
          instanceId: selection.instanceId,
          models: entry.models,
          model: selection.model,
          modelOptions: selection.options ?? null,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            const { options: _previous, ...rest } = selection;
            onChange(options === undefined ? rest : { ...rest, options });
          },
        };
  const effort = describeComposerEffort(traits, effortDisplay, "sm");
  const modes = resolveCompatibleRuntimeMode(
    runtimeMode ?? "approval-required",
    entry?.snapshot.supportedRuntimeModes,
  );
  return (
    <HarnessModelPicker
      environmentId={environmentId}
      disabled={disabled}
      activeInstanceId={choices.activeInstanceId}
      model={choices.activeModel}
      lockedHarness={null}
      instanceEntries={choices.instanceEntries}
      modelOptionsByInstance={choices.modelOptionsByInstance}
      isComposerOwned={false}
      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
      // The picker would otherwise display the instance's first model, which isn't chosen.
      {...(selection === null ? { triggerLabel: "Choose a model" } : {})}
      triggerSuffix={effort.suffix}
      triggerDetail={effort.detail}
      effortColumn={<ComposerEffortColumn traits={traits} />}
      footer={
        runtimeMode !== undefined && onRuntimeModeChange ? (
          <ComposerPickerFooter
            traits={traits}
            permissions={{
              runtimeMode: modes.mode,
              runtimeModeOptions: modes.modes.map((mode) => ({
                mode,
                ...runtimeModeConfig[mode],
                label: m(runtimeModeConfig[mode].label),
              })),
              onRuntimeModeChange,
            }}
          />
        ) : hasComposerSpeedControl(traits) ? (
          // Without permissions of its own, a selection still offers the model's speed.
          <ComposerPickerFooter traits={traits} />
        ) : undefined
      }
      onInstanceModelChange={(instanceId, model) =>
        // Provider options belong to the previous instance; a new instance starts clean.
        onChange(
          selection !== null && selection.instanceId === instanceId
            ? { ...selection, model }
            : { instanceId, model },
        )
      }
    />
  );
}
