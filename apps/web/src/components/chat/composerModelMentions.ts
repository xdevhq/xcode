import { rankComposerModelMentions } from "@xcode/client-runtime/composer-model-mentions";
import type { HarnessInstanceId } from "@xcode/contracts";

import { isHarnessInstancePickerReady, type HarnessInstanceEntry } from "../../harnessInstances";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { getDisplayModelName, type ModelEsque } from "./harnessIconUtils";

type ComposerModelItem = Extract<ComposerCommandItem, { type: "model" }>;

export function matchComposerModelItems(input: {
  readonly instanceEntries: ReadonlyArray<HarnessInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<HarnessInstanceId, ReadonlyArray<ModelEsque>>;
  readonly query: string;
}): ComposerModelItem[] {
  const candidates: Array<{ entry: HarnessInstanceEntry; option: ModelEsque }> = [];
  for (const entry of input.instanceEntries) {
    if (!isHarnessInstancePickerReady(entry)) continue;
    for (const option of input.modelOptionsByInstance.get(entry.instanceId) ?? []) {
      // The picker hides legacy models by default; skip them so they don't fill the result cap.
      if (option.isLegacy || option.isUnavailable) continue;
      candidates.push({ entry, option });
    }
  }

  return rankComposerModelMentions(candidates, input.query, ({ entry, option }) => ({
    name: option.name,
    ...(option.shortName ? { shortName: option.shortName } : {}),
    ...(option.provider ? { provider: option.provider } : {}),
    driverKind: entry.driverKind,
    harnessDisplayName: entry.displayName,
  })).map(({ entry, option }) => ({
    id: `model:${entry.instanceId}:${option.slug}`,
    type: "model",
    instanceId: entry.instanceId,
    model: option.slug,
    driverKind: entry.driverKind,
    harnessDisplayName: entry.displayName,
    acpRegistryAgentId: entry.acpRegistryAgentId,
    acpRegistryIconUrl: entry.acpRegistryIconUrl,
    label: getDisplayModelName(option),
    description: option.provider ?? entry.displayName,
  }));
}
