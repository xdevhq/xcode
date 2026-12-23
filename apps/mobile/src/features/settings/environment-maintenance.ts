import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
  type ExecutionEnvironmentCapabilities,
  type ServerHarness,
} from "@xcode/contracts";
import {
  CLI_RELEASES_PAGE_URL,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
} from "@xcode/shared/cliRelease";
import { compareSemverVersions } from "@xcode/shared/semver";
import { getMessages, msg } from "gt-react-native";
import * as Schema from "effect/Schema";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

export function canUpdateEnvironmentHarness(harness: ServerHarness) {
  const compatibility = harness.compatibilityAdvisory?.latestVersionStatus;
  return (
    harness.installed &&
    harness.availability !== "unavailable" &&
    harness.versionAdvisory?.status === "behind_latest" &&
    harness.versionAdvisory.canUpdate &&
    harness.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    harness.updateState?.status !== "running" &&
    harness.updateState?.status !== "queued"
  );
}

const Release = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
});
const decodeRelease = Schema.decodeUnknownSync(Release);
const decodeReleases = Schema.decodeUnknownSync(Schema.Array(Release));

async function fetchReleases(url: string, accept: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { Accept: accept } });
  if (!response.ok) {
    throw new Error(
      (await getMessages())(
        msg`Could not check releases (${{ status: response.status }}). Try again.`,
      ),
    );
  }
  return response;
}

export async function findEnvironmentUpdate(currentVersion: string, signal: AbortSignal) {
  // The public release page avoids the anonymous API quota shared by devices on the same network.
  const response = await fetchReleases(
    `${CLI_RELEASES_PAGE_URL}/latest`,
    "application/json",
    signal,
  );
  let version = newestCliReleaseVersion([decodeRelease(await response.json())]);

  for (let page = 1; version === undefined; page++) {
    const response = await fetchReleases(
      cliReleaseIndexPageUrl(page),
      "application/vnd.github+json",
      signal,
    );
    const releases = decodeReleases(await response.json());
    version = newestCliReleaseVersion(releases);
    if (releases.length < 100) break;
  }

  if (version === undefined) throw new Error((await getMessages())(msg("No release was found.")));
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}
