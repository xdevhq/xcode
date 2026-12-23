import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import { formatConjunctionList } from "@xcode/client-runtime/list-format";
import {
  defaultInstanceIdForDriver,
  HARNESS_DISPLAY_NAMES,
  type EnvironmentId,
  type HarnessDriverKind,
  type HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@xcode/client-runtime/state/runtime";
import { getLocale, mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { reuseHarnessesIgnoringCheckedAt } from "../state/serverHarnesses.logic";

export type HarnessUpdateCandidate = ServerHarness & {
  readonly versionAdvisory: NonNullable<ServerHarness["versionAdvisory"]> & {
    readonly status: "behind_latest";
    readonly latestVersion: string;
  };
};

export type HarnessSettingsUpdateCandidate = ServerHarness & {
  readonly versionAdvisory: NonNullable<ServerHarness["versionAdvisory"]> & {
    readonly canUpdate: true;
  };
};

export type HarnessUpdateSidebarPillTone = "loading" | "warning" | "error" | "success";

export interface HarnessUpdateSidebarPillView {
  readonly key: string;
  readonly tone: HarnessUpdateSidebarPillTone;
  readonly title: string;
  readonly description: string;
  readonly dismissible?: boolean;
  readonly dismissAfterVisibleMs?: number;
  readonly dismissKeys?: ReadonlyArray<string>;
}

interface HarnessUpdateSidebarPillOptions {
  readonly visibleAfterIso?: string;
  readonly dismissedKeys?: ReadonlySet<string>;
}

const HARNESS_UPDATE_SUCCESS_VISIBLE_MS = 3_000;

function formatVersion(value: string): string {
  return value.startsWith("v") ? value : `v${value}`;
}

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

function dedupeHarnessesByDriver<T extends ServerHarness>(harnesses: ReadonlyArray<T>): T[] {
  const latestHarnessByDriver = new Map<HarnessDriverKind, T>();

  for (const harness of harnesses) {
    latestHarnessByDriver.set(
      harness.driver,
      chooseRepresentativeHarness(latestHarnessByDriver.get(harness.driver), harness) as T,
    );
  }

  return [...latestHarnessByDriver.values()];
}

function getHarnessUpdatedTitle(
  harness: Pick<ServerHarness, "driver" | "version" | "installedVersion">,
  resolve: MessageResolver,
): string {
  const harnessName = HARNESS_DISPLAY_NAMES[harness.driver] ?? harness.driver;
  const version = harness.installedVersion ?? harness.version;
  return version
    ? resolve(msg`${{ provider: harnessName }} updated: ${{ version: formatVersion(version) }}`)
    : resolve(msg`${{ provider: harnessName }} updated`);
}

// Only OpenCode reports an installed CLI apart from a running external server.
export function getHarnessRestartNotice(
  harness: Pick<ServerHarness, "version" | "installedVersion" | "updateState">,
): string | null {
  return harness.updateState?.status === "succeeded" &&
    harness.installedVersion != null &&
    harness.version != null &&
    harness.installedVersion !== harness.version
    ? harness.updateState.message
    : null;
}

function getHarnessUpdatedDescription(harnessCount: number, resolve: MessageResolver): string {
  return harnessCount === 1
    ? resolve(msg("New sessions will use the updated harness."))
    : resolve(msg("New sessions will use the updated harnesses."));
}

function getHarnessFailedUpdateTitle(
  harness: Pick<ServerHarness, "driver" | "versionAdvisory">,
  resolve: MessageResolver,
): string {
  const harnessName = HARNESS_DISPLAY_NAMES[harness.driver] ?? harness.driver;
  const attemptedVersion = harness.versionAdvisory?.latestVersion;
  return attemptedVersion
    ? resolve(
        msg`${{ provider: harnessName }} ${{ version: formatVersion(attemptedVersion) }} update failed`,
      )
    : resolve(msg`${{ provider: harnessName }} update failed`);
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

export function isHarnessUpdateActive(harness: Pick<ServerHarness, "updateState">): boolean {
  return harness.updateState?.status === "queued" || harness.updateState?.status === "running";
}

function collectHarnessUpdateCandidates(
  harnesses: ReadonlyArray<ServerHarness>,
): HarnessUpdateCandidate[] {
  return dedupeHarnessesByDriver(harnesses.filter(isHarnessUpdateCandidate));
}

export function isHarnessSettingsUpdateCandidate(
  harness: ServerHarness,
): harness is HarnessSettingsUpdateCandidate {
  return (
    harness.enabled &&
    harness.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
    harness.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
    harness.versionAdvisory?.status === "behind_latest" &&
    harness.versionAdvisory.canUpdate === true
  );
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

/** Picks targets from fresh check times, then keeps `previous` while only check times change. */
export function reuseHarnessUpdateCandidates(
  previous: ReadonlyArray<HarnessUpdateCandidate> | null,
  harnesses: ReadonlyArray<ServerHarness>,
): ReadonlyArray<HarnessUpdateCandidate> {
  const candidates = collectHarnessUpdateCandidates(harnesses).filter((candidate) =>
    canOneClickUpdateHarnessCandidate(candidate, harnesses),
  );
  return reuseHarnessesIgnoringCheckedAt(previous, candidates);
}

function formatHarnessList(
  harnesses: ReadonlyArray<Pick<ServerHarness, "driver">>,
  resolve: MessageResolver,
) {
  const names = harnesses.map(
    (provider) => HARNESS_DISPLAY_NAMES[provider.driver] ?? provider.driver,
  );
  return formatConjunctionList(names, getLocale(), resolve);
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
  resolve: MessageResolver = mSource,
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
  resolve: MessageResolver = mSource,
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

function getUpdateFinishedAt(harness: ServerHarness): string | null {
  return harness.updateState?.finishedAt ?? null;
}

function isRecentTerminalHarness(
  harness: ServerHarness,
  visibleAfterIso: string | undefined,
): boolean {
  const status = harness.updateState?.status;
  if (status !== "failed" && status !== "unchanged" && status !== "succeeded") {
    return false;
  }
  if (visibleAfterIso === undefined) {
    return true;
  }
  const finishedAt = getUpdateFinishedAt(harness);
  return finishedAt !== null && finishedAt >= visibleAfterIso;
}

function latestFinishedAtForHarnesses(harnesses: ReadonlyArray<ServerHarness>): string | null {
  return harnesses.reduce<string | null>((latest, harness) => {
    const finishedAt = getUpdateFinishedAt(harness);
    if (finishedAt === null) {
      return latest;
    }
    return latest === null || finishedAt > latest ? finishedAt : latest;
  }, null);
}

function terminalUpdateKey(harness: ServerHarness): string {
  return `${harness.updateState?.status}:${harness.driver}:${harness.updateState?.finishedAt ?? "pending"}:${harness.updateState?.message ?? ""}`;
}

function terminalPillIdentity(harnesses: ReadonlyArray<ServerHarness>) {
  const dismissKeys = harnesses.map(terminalUpdateKey).toSorted();
  return { key: dismissKeys.join("|"), dismissKeys };
}

/** Use each driver's latest finished instance so an older default-instance result cannot hide it. */
function latestTerminalHarnessesByDriver(harnesses: ReadonlyArray<ServerHarness>) {
  const latestHarnessByDriver = new Map<HarnessDriverKind, ServerHarness>();

  for (const harness of harnesses) {
    const current = latestHarnessByDriver.get(harness.driver);
    if (!current || (getUpdateFinishedAt(harness) ?? "") >= (getUpdateFinishedAt(current) ?? "")) {
      latestHarnessByDriver.set(harness.driver, harness);
    }
  }

  return [...latestHarnessByDriver.values()];
}

export function getHarnessUpdateSidebarPillView(
  harnesses: ReadonlyArray<ServerHarness>,
  options?: HarnessUpdateSidebarPillOptions,
  resolve: MessageResolver = mSource,
): HarnessUpdateSidebarPillView | null {
  // Filter active instances before deduplicating drivers because update state is per instance.
  const activeHarnesses = dedupeHarnessesByDriver(harnesses.filter(isHarnessUpdateActive));
  if (activeHarnesses.length > 0) {
    const activeHarness = activeHarnesses[0]!;
    const activeHarnessName = HARNESS_DISPLAY_NAMES[activeHarness.driver] ?? activeHarness.driver;
    return {
      key: `loading:${activeHarnesses
        .map((harness) => `${harness.driver}:${harness.updateState?.status ?? "idle"}`)
        .toSorted()
        .join("|")}`,
      tone: "loading",
      title:
        activeHarnesses.length === 1
          ? resolve(msg`Updating ${{ provider: activeHarnessName }}`)
          : resolve(
              msg`${plural({ count: activeHarnesses.length }, { one: part`Updating ${{ count: activeHarnesses.length }} harness`, other: part`Updating ${{ count: activeHarnesses.length }} harnesses` })}`,
            ),
      description:
        activeHarnesses.length === 1
          ? resolve(
              msg`${{ providers: formatHarnessList(activeHarnesses, resolve) }} update in progress.`,
            )
          : resolve(
              msg`${{ providers: formatHarnessList(activeHarnesses, resolve) }} updates are in progress.`,
            ),
    };
  }

  const recentTerminalHarnesses = latestTerminalHarnessesByDriver(
    harnesses.filter((harness) => isRecentTerminalHarness(harness, options?.visibleAfterIso)),
  ).filter((harness) => !options?.dismissedKeys?.has(terminalUpdateKey(harness)));
  const terminalCandidates: HarnessUpdateSidebarPillView[] = [];

  const failedHarnesses = recentTerminalHarnesses.filter(
    (harness) => harness.updateState?.status === "failed",
  );
  if (failedHarnesses.length > 0) {
    const failedHarness = failedHarnesses[0]!;
    terminalCandidates.push({
      ...terminalPillIdentity(failedHarnesses),
      tone: "error",
      title:
        failedHarnesses.length === 1
          ? getHarnessFailedUpdateTitle(failedHarness, resolve)
          : resolve(
              msg`${plural({ count: failedHarnesses.length }, { one: part`${{ count: failedHarnesses.length }} harness updates failed`, other: part`${{ count: failedHarnesses.length }} harness updates failed` })}`,
            ),
      description: getFailedHarnessUpdateDescription(failedHarnesses, resolve),
      dismissible: true,
    });
  }

  const unchangedHarnesses = recentTerminalHarnesses.filter(
    (harness) => harness.updateState?.status === "unchanged",
  );
  if (unchangedHarnesses.length > 0) {
    const unchangedHarness = unchangedHarnesses[0]!;
    const unchangedHarnessName =
      HARNESS_DISPLAY_NAMES[unchangedHarness.driver] ?? unchangedHarness.driver;
    terminalCandidates.push({
      ...terminalPillIdentity(unchangedHarnesses),
      tone: "warning",
      title:
        unchangedHarnesses.length === 1
          ? resolve(msg`${{ provider: unchangedHarnessName }} still needs an update`)
          : resolve(
              msg`${plural({ count: unchangedHarnesses.length }, { one: part`${{ count: unchangedHarnesses.length }} harness still needs updates`, other: part`${{ count: unchangedHarnesses.length }} harnesses still need updates` })}`,
            ),
      description:
        unchangedHarnesses.length === 1
          ? resolve(
              msg`${{ providers: formatHarnessList(unchangedHarnesses, resolve) }} still appears outdated. Review harness settings for details.`,
            )
          : resolve(
              msg`${{ providers: formatHarnessList(unchangedHarnesses, resolve) }} still appear outdated. Review harness settings for details.`,
            ),
      dismissible: true,
    });
  }

  const succeededHarnesses = recentTerminalHarnesses.filter(
    (harness) => harness.updateState?.status === "succeeded",
  );
  if (succeededHarnesses.length > 0) {
    const succeededHarness = succeededHarnesses[0]!;
    terminalCandidates.push({
      ...terminalPillIdentity(succeededHarnesses),
      tone: "success",
      title:
        succeededHarnesses.length === 1
          ? getHarnessUpdatedTitle(succeededHarness, resolve)
          : resolve(
              msg`${plural({ count: succeededHarnesses.length }, { one: part`${{ count: succeededHarnesses.length }} harness updated`, other: part`${{ count: succeededHarnesses.length }} harnesses updated` })}`,
            ),
      description:
        [...new Set(succeededHarnesses.map(getHarnessRestartNotice).filter(Boolean))].join("\n") ||
        getHarnessUpdatedDescription(succeededHarnesses.length, resolve),
      dismissAfterVisibleMs: HARNESS_UPDATE_SUCCESS_VISIBLE_MS,
    });
  }

  return (
    terminalCandidates
      .toSorted((left, right) => {
        const leftHarnesses =
          left.tone === "error"
            ? failedHarnesses
            : left.tone === "warning"
              ? unchangedHarnesses
              : succeededHarnesses;
        const rightHarnesses =
          right.tone === "error"
            ? failedHarnesses
            : right.tone === "warning"
              ? unchangedHarnesses
              : succeededHarnesses;
        const leftFinishedAt = latestFinishedAtForHarnesses(leftHarnesses) ?? "";
        const rightFinishedAt = latestFinishedAtForHarnesses(rightHarnesses) ?? "";
        return rightFinishedAt.localeCompare(leftFinishedAt);
      })
      .at(0) ?? null
  );
}

function getFailedHarnessUpdateDescription(
  harnesses: ReadonlyArray<ServerHarness>,
  resolve: MessageResolver,
): string {
  if (harnesses.length === 1) {
    const harness = harnesses[0]!;
    if (harness.updateState?.message) {
      return harness.updateState.message;
    }
  }
  return resolve(
    msg`${{ providers: formatHarnessList(harnesses, resolve) }} failed to update. Check harness settings for details.`,
  );
}
