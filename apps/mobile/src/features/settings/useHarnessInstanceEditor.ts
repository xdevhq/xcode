import { useAtomValue } from "@effect/atom-react";
import {
  finishHarnessInstanceSave,
  observeHarnessInstance,
  savedHarnessInstanceRow,
  startHarnessInstanceSave,
  trackHarnessInstance,
} from "@xcode/client-runtime/harness-instance-saves";
import {
  buildHarnessInstanceOverridePatch,
  canWriteHarnessOverride,
  deriveHarnessInstanceRows,
  planHarnessInstanceUpdate,
  harnessInstanceFailureText,
  removedInstanceManagedAgent,
  settleHarnessInstanceSave,
} from "@xcode/client-runtime/harness-instance-settings";
import { AuthHarnessesManageScope, AuthSettingsWriteScope } from "@xcode/contracts";
import type { ProjectId } from "@xcode/contracts/baseSchemas";
import type { HarnessInstanceConfig, HarnessInstanceId } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const NO_HARNESSES: readonly ServerHarness[] = [];
const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false };

interface SaveOutcome {
  readonly saved: boolean;
  readonly error: string | null;
}

/** One harness instance and its writes, one at a time. A failed write shows its error. */
export function useHarnessInstanceEditor(
  environment: SettingsTarget,
  instanceId: HarnessInstanceId,
  /** Null without a selected project. */
  projectIds: readonly ProjectId[] | null,
) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = environment;
  const { settings } = environment.serverConfig;
  const harnesses =
    useAtomValue(serverEnvironment.harnessesValueAtom(environmentId)) ?? NO_HARNESSES;
  const mutate = useAtomCommand(serverEnvironment.mutateHarnessInstance, COMMAND_OPTIONS);
  const uninstallAgent = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    COMMAND_OPTIONS,
  );
  const writeSettings = useSettingsWriter();
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const canSetProjectEnabled =
    projectIds !== null &&
    projectIds.length > 0 &&
    canWriteHarnessOverride(
      session._tag === "Failure" ? null : AsyncResult.getOrElse(session, () => null),
      settings,
      projectIds,
      instanceId,
    );
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const streamedRow = deriveHarnessInstanceRows(settings, harnesses, instanceId).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  const [storedSaves, setSaves] = useState(() =>
    trackHarnessInstance(streamedRow?.explicitInstance),
  );
  const saves = observeHarnessInstance(storedSaves, streamedRow?.explicitInstance);
  if (saves !== storedSaves) setSaves(saves);
  const row = savedHarnessInstanceRow(saves, streamedRow);

  async function run<Result>(write: () => Promise<Result>, busy: Result) {
    if (pendingRef.current) return busy;
    pendingRef.current = true;
    setPending(true);
    const done = await write();
    pendingRef.current = false;
    setPending(false);
    return done;
  }

  /** Resolves the error to show, or null once saved or when the save was interrupted. */
  async function save(next: HarnessInstanceConfig): Promise<SaveOutcome> {
    if (!row || !readEnvironmentScope(environmentId, AuthHarnessesManageScope)) {
      return { saved: false, error: null };
    }
    return run<SaveOutcome>(
      async () => {
        const { patch, harnessInstanceMutation } = planHarnessInstanceUpdate({
          settings,
          harnesses,
          instanceId,
          previous: row.explicitInstance ?? { driver: row.driver },
          next,
          canWriteSettings: readEnvironmentScope(environmentId, AuthSettingsWriteScope),
        });
        setSaves(startHarnessInstanceSave);
        const result = settleHarnessInstanceSave(
          await mutate({ environmentId, input: { patch, harnessInstanceMutation } }),
          harnessInstanceMutation,
          m,
        );
        const reply = result.saved && result.instance ? { instance: result.instance } : null;
        setSaves((current) => finishHarnessInstanceSave(current, reply));
        return { saved: result.saved, error: result.saved ? null : result.error };
      },
      { saved: false, error: gt`Another change is still being saved. Try again.` },
    );
  }

  /** For a control without a place of its own for an error. */
  async function saveNow(next: HarnessInstanceConfig) {
    const { saved, error } = await save(next);
    if (error !== null) Dialog.alert(gt`Could not save harness settings`, error);
    return saved;
  }

  function remove() {
    if (!row || !readEnvironmentScope(environmentId, AuthHarnessesManageScope)) {
      return Promise.resolve(false);
    }
    return run(async () => {
      setSaves(startHarnessInstanceSave);
      const result = await mutate({
        environmentId,
        input: { patch: {}, harnessInstanceMutation: { operation: "remove", instanceId } },
      });
      setSaves((current) =>
        finishHarnessInstanceSave(
          current,
          result._tag === "Success" ? { instance: undefined } : null,
        ),
      );
      if (result._tag === "Failure") {
        const error = harnessInstanceFailureText(result, m);
        if (error !== null) {
          Dialog.alert(
            row.isDefault ? gt`Could not reset harness` : gt`Could not remove harness`,
            error,
          );
        }
        return false;
      }
      const agentId =
        row.isDefault || row.explicitInstance === undefined
          ? null
          : removedInstanceManagedAgent(row.explicitInstance);
      if (agentId === null) return true;
      const cleanup = await uninstallAgent({ environmentId, input: { agentId } });
      if (cleanup._tag === "Failure") {
        const error = harnessInstanceFailureText(cleanup, m);
        if (error !== null)
          Dialog.alert(gt`Harness removed, but its installed files remain`, error);
      }
      return true;
    }, false);
  }

  /** Undefined drops the project's choice, so it follows the device again. */
  function setProjectEnabled(enabled: boolean | undefined) {
    if (projectIds === null || !canSetProjectEnabled) return;
    void run(async () => {
      await writeSettings(
        resolveMobileSettingsTargets(
          [environment],
          projectIds.map((id) => ({ environmentId, id })),
        ),
        ([current]) => [
          {
            environmentId,
            patch: {
              projectSettingsOverrides: buildHarnessInstanceOverridePatch(
                current?.environment.serverConfig.settings ?? settings,
                projectIds,
                instanceId,
                enabled,
              ),
            },
          },
        ],
      );
      return true;
    }, false);
  }

  return {
    row,
    harnesses,
    pending,
    save,
    saveNow,
    remove,
    canSetProjectEnabled,
    setProjectEnabled,
  };
}
