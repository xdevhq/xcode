import { rankComposerModelMentions } from "@xcode/client-runtime/composer-model-mentions";
import type { HarnessInstanceId } from "@xcode/contracts";
import type { ModelPreferences } from "@xcode/contracts/settings";
import { enabledModelMentions } from "@xcode/shared/serverSettings";
import { isHarnessInstancePickerReady, type HarnessInstanceEntry } from "../../harnessInstances";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { getDisplayModelName, type ModelEsque } from "./harnessIconUtils";

type ComposerModelItem = Extract<ComposerCommandItem, { type: "model" }>;

export function matchComposerModelItems(input: {
  readonly instanceEntries: ReadonlyArray<HarnessInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<HarnessInstanceId, ReadonlyArray<ModelEsque>>;
  readonly query: string;
  readonly preferences: ModelPreferences;
}): ComposerModelItem[] {
  const candidates: Array<{ entry: HarnessInstanceEntry; option: ModelEsque }> = [];
  for (const entry of input.instanceEntries) {
    if (!isHarnessInstancePickerReady(entry)) continue;
    const enabled = enabledModelMentions(
      input.preferences.favorites
        .filter((favorite) => favorite.harness === entry.instanceId)
        .map((favorite) => favorite.model),
      input.preferences.harnessModelPreferences[entry.instanceId]?.mentions,
    );
    if (enabled.size === 0) continue;
    for (const option of input.modelOptionsByInstance.get(entry.instanceId) ?? []) {
      if (option.isUnavailable || !enabled.has(option.slug)) continue;
      candidates.push({ entry, option });
    }
  }

  return rankComposerModelMentions(candidates, input.query, ({ entry, option }) => ({
    name: option.name,
    slug: option.slug,
    ...(option.shortName ? { shortName: option.shortName } : {}),
    ...(option.provider ? { provider: option.provider } : {}),
    driverKind: entry.driverKind,
    harnessDisplayName: entry.displayName,
  })).map(({ candidate: { entry, option }, searchText }) => ({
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
    modelSearchText: searchText,
  }));
}
