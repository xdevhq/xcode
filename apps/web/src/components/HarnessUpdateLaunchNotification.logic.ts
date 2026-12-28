import { formatConjunctionList } from "@xcode/client-runtime/list-format";
import {
  HARNESS_DISPLAY_NAMES,
  type HarnessDriverKind,
  type ServerHarness,
} from "@xcode/contracts";
import { getLocale, mSource, msg, plural, part } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { reuseHarnessesIgnoringCheckedAt } from "../state/serverHarnesses.logic";
import {
  dedupeHarnessesByDriver,
  getHarnessUpdatedDescription,
  type HarnessUpdateCandidate,
  harnessUpdateTargets,
} from "@xcode/client-runtime/harness-update-all";
import {
  getHarnessRestartNotice,
  isHarnessUpdateActive,
} from "@xcode/client-runtime/harness-update";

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

/** Picks targets from fresh check times, then keeps `previous` while only check times change. */
export function reuseHarnessUpdateCandidates(
  previous: ReadonlyArray<HarnessUpdateCandidate> | null,
  harnesses: ReadonlyArray<ServerHarness>,
): ReadonlyArray<HarnessUpdateCandidate> {
  return reuseHarnessesIgnoringCheckedAt(previous, harnessUpdateTargets(harnesses));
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
