import type { HarnessDriverKind } from "@xcode/contracts";

import type { ModelEsque } from "./harnessIconUtils";

/** Keeps a hidden model visible while its provider is locked or turned off. */
export function retainedModelWhileHarnessLocked(
  entry: {
    readonly driverKind: HarnessDriverKind;
    readonly enabled: boolean;
    readonly isAvailable: boolean;
    readonly models: ReadonlyArray<Pick<ModelEsque, "slug" | "name" | "shortName" | "provider">>;
  } | null,
  model: string,
): ModelEsque | undefined {
  if (!entry || (entry.enabled && entry.isAvailable) || !model) return undefined;
  if (entry.driverKind === "opencode" || entry.driverKind === "antigravity") return undefined;
  return entry.models.find((candidate) => candidate.slug === model) ?? { slug: model, name: model };
}
