import type { EnvironmentId } from "@xcode/contracts/baseSchemas";
import { HARNESS_DISPLAY_NAMES } from "@xcode/contracts";
import {
  defaultInstanceIdForDriver,
  type HarnessDriverKind,
  type HarnessInstanceId,
} from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import { thrownErrorMessage } from "./errors/translatable.ts";
import {
  getHarnessRestartNotice,
  isHarnessUpdateActive,
  harnessUpdateCheckFailed,
} from "./harnessUpdate.ts";
import type { HarnessesEnvironment } from "./harnessesMatrix.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

export type HarnessUpdateCandidate = ServerHarness & {
  readonly versionAdvisory: NonNullable<ServerHarness["versionAdvisory"]> & {
    readonly status: "behind_latest";
    readonly latestVersion: string;
  };
};

function chooseRepresentativeHarness(
  current: ServerHarness | undefined,
  candidate: ServerHarness,
): ServerHarness {
  if (!current) {
    return candidate;
  }
  const defaultInstanceId = defaultInstanceIdForDriver(candidate.driver);
  if (candidate.instanceId === defaultInstanceId) {
    return candidate;
  }
  if (current.instanceId === defaultInstanceId) {
    return current;
  }
  return candidate.checkedAt.localeCompare(current.checkedAt) >= 0 ? candidate : current;
}

export function dedupeHarnessesByDriver<T extends ServerHarness>(harnesses: ReadonlyArray<T>): T[] {
  const latestHarnessByDriver = new Map<HarnessDriverKind, T>();

  for (const harness of harnesses) {
    latestHarnessByDriver.set(
      harness.driver,
      chooseRepresentativeHarness(latestHarnessByDriver.get(harness.driver), harness) as T,
    );
  }

  return [...latestHarnessByDriver.values()];
}

export function isHarnessUpdateCandidate(
  harness: ServerHarness,
): harness is HarnessUpdateCandidate {
  return (
    harness.enabled &&
    harness.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
    harness.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
    harness.versionAdvisory?.status === "behind_latest" &&
    harness.versionAdvisory.latestVersion !== null
  );
}

function collectHarnessUpdateCandidates(
  harnesses: ReadonlyArray<ServerHarness>,
): HarnessUpdateCandidate[] {
  return dedupeHarnessesByDriver(harnesses.filter(isHarnessUpdateCandidate));
}

function hasOneClickUpdateHarnessCandidate(
  candidate: HarnessUpdateCandidate,
  harnesses: ReadonlyArray<ServerHarness>,
): boolean {
  if (candidate.versionAdvisory.canUpdate !== true) {
    return false;
  }

  const driverHarnesses = harnesses.filter((harness) => harness.driver === candidate.driver);
  if (driverHarnesses.length === 0) {
    return false;
  }

  // A null command is an installer X Code runs itself, such as a managed runtime.
  const updateCommands = new Set<string | null>();
  for (const harness of driverHarnesses) {
    if (!isHarnessUpdateCandidate(harness)) {
      continue;
    }
    const advisory = harness.versionAdvisory;
    if (!advisory || advisory.canUpdate !== true) {
      return false;
    }
    updateCommands.add(advisory.updateCommand);
  }

  return updateCommands.size === 1;
}

export function canOneClickUpdateHarnessCandidate(
  candidate: HarnessUpdateCandidate,
  harnesses: ReadonlyArray<ServerHarness>,
): boolean {
  return (
    !isHarnessUpdateActive(candidate) && hasOneClickUpdateHarnessCandidate(candidate, harnesses)
  );
}

/** What "Update all" updates on one environment: each driver once, where X Code can do it itself. */
export const harnessUpdateTargets = (
  harnesses: ReadonlyArray<ServerHarness>,
): ReadonlyArray<HarnessUpdateCandidate> =>
  collectHarnessUpdateCandidates(harnesses).filter((candidate) =>
    canOneClickUpdateHarnessCandidate(candidate, harnesses),
  );

export function getHarnessUpdatedDescription(harnessCount: number, resolve: M): string {
  return harnessCount === 1
    ? resolve(msg("New sessions will use the updated harness."))
    : resolve(msg("New sessions will use the updated harnesses."));
}

export interface HarnessUpdateRun {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
  readonly driver: HarnessDriverKind;
  readonly instanceId: HarnessInstanceId;
  readonly result: AtomCommandResult<{ readonly harnesses: ReadonlyArray<ServerHarness> }, unknown>;
}

export type HarnessUpdateRunOutcome =
  | { readonly status: "interrupted" }
  | {
      readonly status: "updated";
      readonly driver: HarnessDriverKind;
      readonly message: string | null;
    }
  | { readonly status: "failed"; readonly line: string };

export function getHarnessUpdateRunOutcome(
  run: HarnessUpdateRun,
  resolve: M = mSource,
): HarnessUpdateRunOutcome {
  if (isAtomCommandInterrupted(run.result)) return { status: "interrupted" };
  const label = `${run.machineLabel} · ${HARNESS_DISPLAY_NAMES[run.driver] ?? run.driver}`;
  if (run.result._tag === "Failure") {
    const error = squashAtomCommandFailure(run.result);
    return {
      status: "failed",
      line: `${label}: ${thrownErrorMessage(error, resolve) ?? resolve(msg("Harness update failed."))}`,
    };
  }
  const harness = run.result.value.harnesses.find(
    (candidate) => candidate.instanceId === run.instanceId,
  );
  const updateState = harness?.updateState;
  const restartNotice = harness ? getHarnessRestartNotice(harness) : null;
  return updateState?.status === "succeeded"
    ? {
        status: "updated",
        driver: run.driver,
        message: restartNotice ? `${label}: ${restartNotice}` : null,
      }
    : {
        status: "failed",
        line: `${label}: ${updateState?.message ?? resolve(msg("Harness update did not finish."))}`,
      };
}

export function countUpdatedHarnesses(outcomes: ReadonlyArray<HarnessUpdateRunOutcome>) {
  return new Set(
    outcomes.flatMap((outcome) => (outcome.status === "updated" ? [outcome.driver] : [])),
  ).size;
}

export function getHarnessUpdateRunToastView(
  runs: ReadonlyArray<HarnessUpdateRun>,
  resolve: M = mSource,
): {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description: string;
} | null {
  const settled = runs
    .map((run) => getHarnessUpdateRunOutcome(run, resolve))
    .filter((outcome) => outcome.status !== "interrupted");
  if (settled.length === 0) {
    return null;
  }
  const failureLines = settled.flatMap((outcome) =>
    outcome.status === "failed" ? [outcome.line] : [],
  );
  const successMessages = [
    ...new Set(
      settled.flatMap((outcome) =>
        outcome.status === "updated" && outcome.message ? [outcome.message] : [],
      ),
    ),
  ];
  if (failureLines.length === 0) {
    const count = countUpdatedHarnesses(settled);
    return {
      type: "success",
      title:
        count === 1
          ? resolve(msg("Harness updated"))
          : resolve(
              msg`${plural(
                { count },
                {
                  one: part`${{ count }} harness updated`,
                  other: part`${{ count }} harnesses updated`,
                },
              )}`,
            ),
      description: successMessages.join("\n") || getHarnessUpdatedDescription(count, resolve),
    };
  }
  return {
    type: "error",
    title:
      failureLines.length < settled.length
        ? resolve(
            msg`${plural(
              { total: settled.length },
              {
                one: part`${{ failed: failureLines.length }} of ${{ total: settled.length }} harness updates failed`,
                other: part`${{ failed: failureLines.length }} of ${{ total: settled.length }} harness updates failed`,
              },
            )}`,
          )
        : settled.length === 1
          ? resolve(msg("Harness update failed"))
          : resolve(msg("Harness updates failed")),
    description: [...failureLines, ...successMessages].join("\n"),
  };
}

export interface HarnessUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly candidates: ReadonlyArray<Pick<ServerHarness, "driver" | "instanceId">>;
}

/** The environments that "Update all" reaches, of those a page covers. */
export const harnessUpdateMachines = (
  environments: ReadonlyArray<HarnessesEnvironment>,
): ReadonlyArray<HarnessUpdateMachine> =>
  environments.flatMap(({ environmentId, label, online, canManage, harnesses }) => {
    const candidates = online && canManage ? harnessUpdateTargets(harnesses) : [];
    return candidates.length === 0 ? [] : [{ environmentId, label, candidates }];
  });

/** Names the harnesses X Code could update here, but whose latest version it could not look up. */
export const uncheckedHarnessNames = (harnesses: ReadonlyArray<ServerHarness>): string => {
  const names = harnesses
    .filter(
      (harness) =>
        harness.enabled &&
        harness.versionAdvisory?.canUpdate === true &&
        harnessUpdateCheckFailed(harness.versionAdvisory, harness.compatibilityAdvisory),
    )
    .map((harness) => HARNESS_DISPLAY_NAMES[harness.driver] ?? harness.driver);
  return Array.from(new Set(names)).join(", ");
};

/** Says which machines "Update all" may leave out because it could not check them, or null. */
export function uncheckedHarnessesNote(
  machines: ReadonlyArray<{ readonly label: string; readonly names: string }>,
  resolve: M = mSource,
): string | null {
  const unchecked = machines.filter(({ names }) => names !== "");
  if (unchecked.length === 0) return null;
  const list = unchecked.map(({ label, names }) => `${label} (${names})`).join(", ");
  return resolve(msg`Could not check for harness updates: ${{ machines: list }}`);
}

/** What "Update all" says on a page: what it updates, if anything, then what it could not check. */
export function harnessUpdateFooter(
  summary: string | null,
  environments: ReadonlyArray<HarnessesEnvironment>,
  resolve: M = mSource,
): string | null {
  const note = uncheckedHarnessesNote(
    environments.flatMap(({ label, online, canManage, harnesses }) =>
      online && canManage ? [{ label, names: uncheckedHarnessNames(harnesses) }] : [],
    ),
    resolve,
  );
  return [summary, note].filter((line) => line !== null).join("\n") || null;
}

/** Updates every machine's harnesses at once. */
export async function updateHarnessesOn(
  machines: ReadonlyArray<HarnessUpdateMachine>,
  updateHarness: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly harness: HarnessDriverKind;
      readonly instanceId: HarnessInstanceId;
    };
  }) => Promise<HarnessUpdateRun["result"]>,
  onMachineFinished?: (environmentId: EnvironmentId, runs: ReadonlyArray<HarnessUpdateRun>) => void,
): Promise<ReadonlyArray<HarnessUpdateRun>> {
  const batches = await Promise.all(
    machines.map(async ({ environmentId, label, candidates }) => {
      const runs = await Promise.all(
        candidates.map(async ({ driver, instanceId }): Promise<HarnessUpdateRun> => ({
          environmentId,
          machineLabel: label,
          driver,
          instanceId,
          result: await updateHarness({
            environmentId,
            input: { harness: driver, instanceId },
          }),
        })),
      );
      onMachineFinished?.(environmentId, runs);
      return runs;
    }),
  );
  return batches.flat();
}

/** One line on what "Update all" is about to update: "3 updates on Mac mini." */
export function harnessUpdateSummary(
  machines: ReadonlyArray<HarnessUpdateMachine>,
  resolve: M = mSource,
): string {
  const count = machines.reduce((total, { candidates }) => total + candidates.length, 0);
  const [only] = machines;
  return resolve(
    machines.length === 1 && only !== undefined
      ? msg`${plural(
          { count },
          {
            one: part`${{ count }} update on ${{ environment: only.label }}.`,
            other: part`${{ count }} updates on ${{ environment: only.label }}.`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`${{ count }} update on ${{ environments: machines.length }} environments.`,
            other: part`${{ count }} updates on ${{ environments: machines.length }} environments.`,
          },
        )}`,
  );
}
