import {
  HarnessSetupError,
  TrimmedNonEmptyString,
  ServerHarnessCompatibilityStatus,
  type HarnessDriverKind,
  type HarnessInstanceId,
  type ServerHarness,
  type ServerHarnessCompatibilityAdvisory,
} from "@xcode/contracts";
import { brokenVersionDetail } from "@xcode/harness-core/server/compatibility";
import { satisfiesSemverRange } from "@xcode/shared/semver";
import * as Schema from "effect/Schema";
import packageJson from "../../package.json" with { type: "json" };

const StableVersion = TrimmedNonEmptyString.pipe(
  Schema.check(Schema.makeFilter((value) => /^\d+\.\d+\.\d+$/.test(value))),
);
const VersionRange = TrimmedNonEmptyString.pipe(
  Schema.check(
    Schema.makeFilter((value) =>
      value.split("||").every((group) => {
        const tokens = group.trim().split(/\s+/);
        return tokens.every((token) => /^(?:\^|>=|>|<=|<|=)?v?\d+(?:\.\d+){0,2}$/.test(token));
      }),
    ),
  ),
);
const compilePattern = (pattern: string) => {
  try {
    return new RegExp(pattern, "u");
  } catch {
    return undefined;
  }
};
const Policy = Schema.Struct({
  driver: TrimmedNonEmptyString,
  xcodeCodeRange: VersionRange,
  /** Matches a reported version that is not plain `X.Y.Z`; its first group is the version to rate. */
  versionPattern: Schema.optionalKey(
    TrimmedNonEmptyString.pipe(
      Schema.check(Schema.makeFilter((value) => compilePattern(value) !== undefined)),
    ),
  ),
  recommendedRange: Schema.optionalKey(VersionRange),
  recommendedVersion: Schema.optionalKey(StableVersion),
  ranges: Schema.Array(
    Schema.Struct({
      range: VersionRange,
      status: ServerHarnessCompatibilityStatus,
    }),
  ),
});

export const HarnessCompatibilityPolicy = Policy.pipe(
  Schema.check(
    Schema.makeFilter(
      (policy) => {
        const version = policy.recommendedVersion;
        if (version === undefined) return true;
        return (
          (policy.recommendedRange === undefined ||
            satisfiesSemverRange(version, policy.recommendedRange)) &&
          policy.ranges.find((entry) => satisfiesSemverRange(version, entry.range))?.status ===
            "supported"
        );
      },
      { expected: "a recommended version in a supported range" },
    ),
  ),
);
export type HarnessCompatibilityPolicy = typeof HarnessCompatibilityPolicy.Type;

export function resolveHarnessCompatibility(
  policies: ReadonlyArray<HarnessCompatibilityPolicy> | undefined,
  driver: HarnessDriverKind,
  version: string | null,
  xcodeCodeVersion = packageJson.version,
): ServerHarnessCompatibilityAdvisory | undefined {
  const policy = policies?.find(
    (entry) =>
      entry.driver === driver && satisfiesSemverRange(xcodeCodeVersion, entry.xcodeCodeRange),
  );
  if (!policy) return undefined;
  const unprefixed = version?.replace(/^v/, "");
  // Without a pattern, build hashes, revisions and prereleases stay unknown.
  const pattern = policy.versionPattern ? compilePattern(policy.versionPattern) : undefined;
  const stable = (pattern && unprefixed?.match(pattern)?.[1]) || unprefixed;
  const status =
    stable && /^\d+\.\d+\.\d+$/.test(stable)
      ? (policy.ranges.find((entry) => satisfiesSemverRange(stable, entry.range))?.status ??
        "unknown")
      : "unknown";
  const message =
    status === "broken"
      ? "This provider version is known to be incompatible with this X Code release."
      : status === "unsupported"
        ? "This provider version is outside the supported range for this X Code release."
        : status === "graceful"
          ? "This provider version has limited compatibility with this X Code release."
          : null;
  const recommendedVersion = policy.recommendedVersion ?? null;
  const recommendedRange = policy.recommendedRange ?? null;
  const recommendation = recommendedVersion ?? recommendedRange;
  return {
    status,
    message: message && recommendation ? `${message} Use ${recommendation}.` : message,
    recommendedVersion,
    recommendedRange,
  };
}

/** The one refusal for a runtime the policy rates `broken`; `action` names how this runtime is updated. */
export function brokenRuntimeError(input: {
  readonly instanceId: HarnessInstanceId;
  readonly name: string;
  readonly version: string;
  readonly advisory: ServerHarnessCompatibilityAdvisory | undefined;
  readonly action?: string;
}): HarnessSetupError | undefined {
  const detail = brokenVersionDetail(input);
  return detail === undefined
    ? undefined
    : new HarnessSetupError({ instanceId: input.instanceId, operation: "runtime", detail });
}

export function applyHarnessCompatibility(
  snapshot: ServerHarness,
  policies: ReadonlyArray<HarnessCompatibilityPolicy> | undefined,
  fallback: ReadonlyArray<HarnessCompatibilityPolicy> | undefined,
): ServerHarness {
  const { compatibilityAdvisory: _previous, ...base } = snapshot;
  if (!snapshot.enabled || !snapshot.installed) return base;
  const resolve = (version: string | null) =>
    resolveHarnessCompatibility(policies, snapshot.driver, version) ??
    resolveHarnessCompatibility(fallback, snapshot.driver, version);
  const advisory = resolve(snapshot.version);
  const latestVersion = snapshot.versionAdvisory?.latestVersion;
  const latestAdvisory = latestVersion ? resolve(latestVersion) : undefined;
  const updateCommand = snapshot.versionAdvisory?.updateCommand;
  // The maintenance resolver emits this command only for confirmed Homebrew installs.
  const needsHomebrewRefresh =
    updateCommand?.startsWith("brew upgrade ") &&
    (advisory?.status === "unsupported" || advisory?.status === "broken") &&
    (latestAdvisory?.status === "unsupported" || latestAdvisory?.status === "broken");
  return advisory
    ? {
        ...base,
        compatibilityAdvisory: {
          ...advisory,
          message: needsHomebrewRefresh
            ? `${advisory.message} Homebrew's local package metadata may be stale. Run brew update && ${updateCommand} on this environment's host, then refresh provider status.`
            : advisory.message,
          ...(latestAdvisory ? { latestVersionStatus: latestAdvisory.status } : {}),
        },
      }
    : base;
}
