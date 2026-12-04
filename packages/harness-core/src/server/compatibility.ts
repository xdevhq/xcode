import type { HarnessDriverKind, ServerHarnessCompatibilityAdvisory } from "@xcode/contracts";
import * as Effect from "effect/Effect";

/** Rates a detected provider version against the host's compatibility policy. */
export type HarnessCompatibilityLookup = (
  driver: HarnessDriverKind,
  version: string,
) => Effect.Effect<ServerHarnessCompatibilityAdvisory | undefined>;

export const noCompatibilityPolicy: HarnessCompatibilityLookup = () => Effect.undefined;

/** The one message for a version the policy rates `broken`; `action` names how it is updated. */
export function brokenVersionDetail(input: {
  readonly name: string;
  readonly version: string;
  readonly advisory: ServerHarnessCompatibilityAdvisory | undefined;
  readonly action?: string;
}): string | undefined {
  if (input.advisory?.status !== "broken") return undefined;
  const target =
    input.advisory.recommendedVersion ?? input.advisory.recommendedRange ?? "a newer version";
  return `${input.name} ${input.version} does not work with this X Code release. ${input.action ?? `Update ${input.name}`} to ${target}, then retry.`;
}
