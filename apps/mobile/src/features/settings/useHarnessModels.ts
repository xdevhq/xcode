import { useAtomValue } from "@effect/atom-react";
import {
  describeHarnessInstance,
  harnessInstanceFailureText,
  selectedProjectIds,
} from "@xcode/client-runtime/harness-instance-settings";
import {
  type ModelPreferenceWrite,
  outstandingModelWrites,
  harnessModelLists,
  harnessModelLocks,
  settleModelWrite,
} from "@xcode/client-runtime/harness-models";
import { AuthSettingsWriteScope } from "@xcode/contracts";
import type { HarnessInstanceId } from "@xcode/contracts";
import type { ServerSettingsPatch } from "@xcode/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useHarnessInstanceEditor } from "./useHarnessInstanceEditor";

/** A harness's models and the changes to them, or null once the harness is gone. */
export function useHarnessModels(
  environment: SettingsTarget,
  instanceId: HarnessInstanceId,
  readOnly: boolean,
) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const { settings } = serverConfig;
  const { projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const projectIds = selectedProjectIds(projectGroups, selectedProjectKey, environmentId);
  const { row, harnesses, save } = useHarnessInstanceEditor(environment, instanceId, projectIds);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
    reportDefect: false,
  });
  const [storedWrites, setWrites] = useState<ReadonlyArray<ModelPreferenceWrite>>([]);
  const writes = outstandingModelWrites(storedWrites, settings);
  if (writes !== storedWrites) setWrites(writes);
  if (row === undefined) return null;

  const description = describeHarnessInstance(
    { config: serverConfig, harnesses, row, projectIds },
    m,
  );
  const lists = harnessModelLists({
    description,
    harnesses,
    settings,
    writes,
    legacyFavorites: AsyncResult.isSuccess(preferences)
      ? preferences.value.modelFavorites
      : undefined,
  });
  return {
    description,
    lists,
    harnesses,
    settings,
    locks: harnessModelLocks({
      description,
      policy: serverConfig.managedPolicy,
      environment: environment.label,
      readOnly,
      canWriteSettings,
    }),
    saveInstance: save,
    /** Hides, stars or orders models. The page shows it at once and takes it back if it fails. */
    write: async (patch: ServerSettingsPatch) => {
      setWrites((current) => [...current, { patch, saved: null }]);
      const result = await updateSettings({ environmentId, input: { patch } });
      const latest = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
      setWrites((current) =>
        settleModelWrite(current, patch, result._tag === "Success" ? (latest ?? settings) : null),
      );
      if (result._tag === "Success") return;
      Dialog.alert(
        gt`Model preferences not saved`,
        harnessInstanceFailureText(result, m) ?? gt`The connection dropped before this finished.`,
      );
    },
  };
}

export type HarnessModels = NonNullable<ReturnType<typeof useHarnessModels>>;
