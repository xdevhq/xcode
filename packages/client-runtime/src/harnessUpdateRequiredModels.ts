import { HARNESS_DISPLAY_NAMES, type ServerHarness } from "@xcode/contracts";
import { compareSemverVersions, parseSemver } from "@xcode/shared/semver";
import { mFallback, msg } from "gt-i18n";
import { formatConjunctionList } from "./listFormat.ts";
import type { MFunctionType } from "gt-i18n/types";

const CLAUDE_CODE_NAME = "Claude Code";

function withV(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

// The stable cask lags npm; the conflicting claude-code@latest cask tracks it.
const HOMEBREW_STABLE_CASK_UPDATE_COMMAND = "brew upgrade --cask claude-code";
const HOMEBREW_LATEST_CASK_SWITCH_COMMAND =
  "brew uninstall --cask claude-code && brew install --cask claude-code@latest";

type UpdateRequiredHarness = Pick<
  ServerHarness,
  "driver" | "updateRequiredModels" | "versionAdvisory"
>;

function matchingUpdateRequiredModels(harness: UpdateRequiredHarness, searchQuery: string) {
  const query = searchQuery.trim().toLocaleLowerCase();
  return (harness.updateRequiredModels ?? []).filter(
    (model) =>
      query.length === 0 ||
      model.name.toLocaleLowerCase().includes(query) ||
      model.slug.toLocaleLowerCase().includes(query),
  );
}

function highestMinVersion(models: ReadonlyArray<{ readonly minVersion: string }>): string {
  return models
    .map((model) => model.minVersion)
    .reduce((highest, version) =>
      compareSemverVersions(version, highest) > 0 ? version : highest,
    );
}

function channelLatestVersionBelow(
  harness: UpdateRequiredHarness,
  minVersion: string,
): string | null {
  const latestVersion = harness.versionAdvisory?.latestVersion;
  return latestVersion &&
    parseSemver(latestVersion) &&
    parseSemver(minVersion) &&
    compareSemverVersions(latestVersion, minVersion) < 0
    ? latestVersion
    : null;
}

/** True when the provider's own update cannot reach the version its update-required models need. */
export function harnessUpdateChannelLags(
  harness: UpdateRequiredHarness,
  searchQuery = "",
): boolean {
  const models = matchingUpdateRequiredModels(harness, searchQuery);
  return (
    models.length > 0 && channelLatestVersionBelow(harness, highestMinVersion(models)) !== null
  );
}

export function formatHarnessUpdateRequiredNotice(
  harness: UpdateRequiredHarness,
  searchQuery = "",
  resolve: MFunctionType = mFallback,
  locale = "en",
): string | null {
  const models = matchingUpdateRequiredModels(harness, searchQuery);
  if (models.length === 0) return null;
  const minVersion = highestMinVersion(models);
  const harnessName =
    harness.driver === "claudeAgent"
      ? CLAUDE_CODE_NAME
      : (HARNESS_DISPLAY_NAMES[harness.driver] ?? harness.driver);
  const version = withV(minVersion);
  const names = formatConjunctionList(
    models.map((model) => model.name),
    locale,
    resolve,
  );
  const runtime = harness.driver === "codex" ? "codex" : "other";
  const latestVersion = channelLatestVersionBelow(harness, minVersion);
  if (
    latestVersion &&
    harness.driver === "claudeAgent" &&
    harness.versionAdvisory?.updateCommand === HOMEBREW_STABLE_CASK_UPDATE_COMMAND
  ) {
    return resolve(
      msg(
        "Using {names} requires {harnessName} {version} or newer, but the claude-code Homebrew cask only has {latestVersion}. Switch to the claude-code@latest cask: {command}",
        {
          harnessName,
          version,
          names,
          latestVersion: withV(latestVersion),
          command: HOMEBREW_LATEST_CASK_SWITCH_COMMAND,
        },
      ),
    );
  }
  if (latestVersion) {
    return resolve(
      msg(
        "{runtime, select, codex {Using {names} requires the Codex CLI {version} or newer, but the newest this install can update to is {latestVersion}. Install the Codex CLI another way or wait for a newer release.} other {Using {names} requires {harnessName} {version} or newer, but the newest this install can update to is {latestVersion}. Install {harnessName} another way or wait for a newer release.}}",
        { runtime, harnessName, version, names, latestVersion: withV(latestVersion) },
      ),
    );
  }
  return resolve(
    msg(
      "{runtime, select, codex {Update the Codex CLI to {version} or newer to use {names}.} other {Update {harnessName} to {version} or newer to use {names}.}}",
      {
        runtime,
        harnessName,
        version,
        names,
      },
    ),
  );
}
