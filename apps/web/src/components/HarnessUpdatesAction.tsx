import { useAtomSet } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import { AuthHarnessesManageScope, HARNESS_DISPLAY_NAMES } from "@xcode/contracts";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { useMessages, T, useGT } from "gt-react";
import {
  useEnvironments,
  useHarnessUpdateCandidates,
  useUncheckedHarnesses,
} from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  getHarnessUpdateRunToastView,
  type HarnessUpdateRun,
  uncheckedHarnessNames,
  uncheckedHarnessesNote,
  updateHarnessesOn,
} from "@xcode/client-runtime/harness-update-all";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export const harnessUpdateCheckFailedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("harness-update-check-failed"),
);

// `refreshModels` always drops the server's hour-long latest-version cache. `modelCatalogOnly`
// drops it only when the model manifest changed.
export function useCheckHarnessUpdates() {
  const m = useMessages();
  const gt = useGT();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthHarnessesManageScope);
  const refreshHarnesses = useAtomCommand(serverEnvironment.refreshHarnesses, {
    reportFailure: false,
  });
  const inFlight = useRef<Promise<void> | null>(null);
  const setCheckFailed = useAtomSet(harnessUpdateCheckFailedAtom);

  const check = async (quiet: boolean) => {
    const results = await Promise.all(
      environments
        .filter(
          (environment) =>
            environment.connection.phase === "connected" &&
            manageableIds.has(environment.environmentId),
        )
        .map(async ({ environmentId, label }) => {
          const result = await refreshHarnesses({
            environmentId,
            // The pushed state lags this reply, so a check that reports failures reads the reply.
            input: { refreshModels: true, ...(quiet ? {} : { omitHarnesses: false }) },
          });
          if (result._tag !== "Failure") {
            const names = quiet ? "" : uncheckedHarnessNames(result.value.harnesses);
            return { failed: [], unchecked: names === "" ? [] : [`${label}: ${names}`] };
          }
          if (isAtomCommandInterrupted(result)) return null;
          const error = squashAtomCommandFailure(result);
          return {
            failed: [`${label}: ${thrownErrorMessage(error, m) ?? gt`Refresh failed.`}`],
            unchecked: [],
          };
        }),
    );
    const failed = results.flatMap((result) => result?.failed ?? []);
    if (failed.length > 0 || (results.length > 0 && !results.includes(null))) {
      setCheckFailed(failed.length > 0);
    }
    const lines = [...failed, ...results.flatMap((result) => result?.unchecked ?? [])];
    if (quiet || lines.length === 0) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not check harness updates`,
        description: <span className="whitespace-pre-line">{lines.join("\n")}</span>,
        data: { copyText: lines.join("\n") },
      }),
    );
  };

  // A repeat click must not start a second model rediscovery while one is running.
  return ({ quiet = false }: { readonly quiet?: boolean } = {}) => {
    if (inFlight.current) return inFlight.current;
    const running = check(quiet).finally(() => {
      inFlight.current = null;
    });
    inFlight.current = running;
    return running;
  };
}

export function useHarnessUpdates() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthHarnessesManageScope);
  const candidatesByEnvironment = useHarnessUpdateCandidates();
  const updateHarness = useAtomCommand(serverEnvironment.updateHarness, {
    reportFailure: false,
  });
  const machines = environments.flatMap((environment) => {
    if (
      environment.connection.phase !== "connected" ||
      !manageableIds.has(environment.environmentId)
    ) {
      return [];
    }
    const candidates = candidatesByEnvironment.get(environment.environmentId) ?? [];
    return candidates.length > 0
      ? [{ environmentId: environment.environmentId, label: environment.label, candidates }]
      : [];
  });

  const updateAll = async ({
    quiet = false,
    onMachineFinished,
  }: {
    readonly quiet?: boolean;
    readonly onMachineFinished?: (
      environmentId: HarnessUpdateRun["environmentId"],
      runs: readonly HarnessUpdateRun[],
    ) => void;
  } = {}) => {
    const runs = await updateHarnessesOn(machines, updateHarness, onMachineFinished);
    const view = quiet ? null : getHarnessUpdateRunToastView(runs, m);
    if (view) {
      toastManager.add(
        stackedThreadToast({
          ...view,
          description: <span className="whitespace-pre-line">{view.description}</span>,
          data: { copyText: view.description },
        }),
      );
    }
    return runs;
  };

  return { machines, updateAll };
}

/** Names the machines whose harness versions could not be checked, or null. */
export function useUncheckedHarnessesNote() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthHarnessesManageScope);
  const uncheckedByEnvironment = useUncheckedHarnesses();
  return uncheckedHarnessesNote(
    environments.flatMap(({ environmentId, label, connection }) =>
      connection.phase === "connected" && manageableIds.has(environmentId)
        ? [{ label, names: uncheckedByEnvironment.get(environmentId) ?? "" }]
        : [],
    ),
    m,
  );
}

export function UncheckedHarnessesNote() {
  const note = useUncheckedHarnessesNote();
  return note === null ? null : <span className="wrap-anywhere">{note}</span>;
}

export function HarnessUpdatesAction() {
  const { machines, updateAll } = useHarnessUpdates();
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  if (machines.length === 0 && !isPending) {
    return null;
  }

  const handleUpdate = async () => {
    if (pending.current) return;
    pending.current = true;
    setIsPending(true);
    await settlePromise(() => updateAll());
    pending.current = false;
    setIsPending(false);
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={isPending}
          onClick={() => void handleUpdate()}
        >
          {isPending ? <T>Updating…</T> : <T>Update all</T>}
        </Button>
      }
      label={machines.map((machine) => (
        <div key={machine.environmentId}>
          {machine.label}:{" "}
          {machine.candidates
            .map((candidate) => HARNESS_DISPLAY_NAMES[candidate.driver] ?? candidate.driver)
            .join(", ")}
        </div>
      ))}
    />
  );
}
