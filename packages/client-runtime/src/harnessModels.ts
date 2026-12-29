import { isManagedSettingPath, type ManagedPolicySummary } from "@xcode/contracts";
import { type HarnessDriverKind, type HarnessInstanceId, modelProviderFor } from "@xcode/contracts";
import type { ServerHarness, ServerHarnessModel } from "@xcode/contracts";
import type {
  ModelPreferences,
  ServerSettings,
  ServerSettingsPatch,
} from "@xcode/contracts/settings";
import type { CustomModelDefinition } from "@xcode/shared/model";
import { foldSearchText } from "@xcode/shared/path";
import {
  applyServerSettingsPatch,
  enabledModelMentions,
  modelFavoriteChanges,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@xcode/shared/serverSettings";
import { type M, type Msg, msg, part, plural } from "gt-i18n";
import { readInstanceCustomModels, supportsCustomModels } from "./customModelEditor.ts";
import { sortModelsForHarnessInstance } from "./modelOrdering.ts";
import { isReasoningControl } from "./modelTraits.ts";
import type { HarnessInstanceDescription } from "./harnessInstanceSettings.ts";

const FILTER_THRESHOLD = 8;
const FOLD_ROWS = 20;
// Folding away only a few rows costs a click and saves no space.
const FOLD_THRESHOLD = 25;

const HARNESS_ALIAS_SLUGS = new Set(["default", "auto"]);

const hasReasoningControl = (model: ServerHarnessModel): boolean =>
  (model.capabilities?.optionDescriptors ?? []).some(isReasoningControl);

// Reasoning is the norm, so only its absence is labeled, and only when other models have it.
// Custom and null capabilities are fallbacks or user-written, not discovered, so they prove nothing.
// Alias slugs ("default", Cursor's "auto") defer to the harness's own model choice, so reasoning is unknown.
export function describeModelCapabilities(
  model: ServerHarnessModel,
  flagMissingReasoning: boolean,
  resolve: M,
): string[] {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const labels: string[] = [];
  const hasFastMode = descriptors.some(
    (descriptor) =>
      descriptor.id === "fastMode" ||
      (descriptor.id === "serviceTier" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === "fast" || option.label === "Fast")),
  );
  if (hasFastMode) labels.push(resolve(msg("Fast mode")));
  if (
    flagMissingReasoning &&
    !model.isCustom &&
    model.capabilities &&
    !HARNESS_ALIAS_SLUGS.has(model.slug) &&
    !hasReasoningControl(model)
  ) {
    labels.push(resolve(msg("No reasoning")));
  }
  return labels;
}

const unreportedModelProvider = (driver: HarnessDriverKind | null, slug: string): string =>
  driver === null ? slug : modelProviderFor(driver, slug);

/** The harness's reported models and the saved custom ones, which it may not report yet. */
export function harnessModelsForDisplay(
  driver: HarnessDriverKind | null,
  liveModels: ReadonlyArray<ServerHarnessModel> | undefined,
  customModels: ReadonlyArray<CustomModelDefinition>,
): ReadonlyArray<ServerHarnessModel> {
  const serverModels = (liveModels ?? []).filter((model) => !model.isCustom);
  const serverSlugs = new Set(serverModels.map((model) => model.slug));
  const liveCustom = new Map(
    (liveModels ?? []).flatMap((model) => (model.isCustom ? [[model.slug, model] as const] : [])),
  );
  return [
    ...serverModels,
    ...customModels
      .filter(({ slug }) => !serverSlugs.has(slug))
      .map(({ slug, name, capabilities }) => ({
        slug,
        name,
        provider: unreportedModelProvider(driver, slug),
        isCustom: true,
        capabilities: capabilities ?? liveCustom.get(slug)?.capabilities ?? null,
      })),
  ];
}

export type HarnessModelGroup = "favorite" | "visible" | "hidden";

export interface ListedModel {
  readonly model: ServerHarnessModel;
  readonly group: HarnessModelGroup;
  /** Left out of the model picker. A custom model always shows there. */
  readonly hidden: boolean;
}

export interface HarnessModelLists {
  /** Null when this app doesn't know the harness. */
  readonly driver: HarnessDriverKind | null;
  readonly models: ReadonlyArray<ServerHarnessModel>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
}

/** Favorites, then the shown models, then the hidden ones, each in the saved order. */
export function listHarnessModels(
  { driver, models, hiddenModels, favoriteModels, modelOrder }: HarnessModelLists,
  /** Keeps a model toggled on its own in its group: true for hidden. */
  held: ReadonlyMap<string, boolean>,
  filter: string,
) {
  const hidden = new Set(hiddenModels);
  const favorites = new Set(favoriteModels);
  const reported = new Set(models.map((model) => model.slug));
  // A favorite the harness no longer reports (disabled, signed out, model removed)
  // still needs a row, or its star could never be cleared.
  const unreported = favoriteModels.flatMap((slug): ServerHarnessModel[] =>
    reported.has(slug)
      ? []
      : [
          {
            slug,
            name: slug,
            provider: unreportedModelProvider(driver, slug),
            isCustom: false,
            capabilities: null,
          },
        ],
  );
  const placed = sortModelsForHarnessInstance([...models, ...unreported], { modelOrder }).map(
    (model): ListedModel => ({
      model,
      hidden: !model.isCustom && hidden.has(model.slug),
      group: favorites.has(model.slug)
        ? "favorite"
        : !model.isCustom && (held.get(model.slug) ?? hidden.has(model.slug))
          ? "hidden"
          : "visible",
    }),
  );
  const rows = (["favorite", "visible", "hidden"] as const).flatMap((group) =>
    placed.filter((row) => row.group === group),
  );
  const builtIn = models.filter((model) => !model.isCustom);
  const filterable = models.length > FILTER_THRESHOLD;
  const needle = foldSearchText(filter.trim());
  const filtering = filterable && needle.length > 0;
  return {
    rows,
    /** The rows the filter leaves. */
    shown: filtering
      ? rows.filter(
          ({ model }) =>
            foldSearchText(model.name).includes(needle) ||
            foldSearchText(model.slug).includes(needle),
        )
      : rows,
    filterable,
    filtering,
    builtIn,
    allBuiltInHidden: builtIn.length > 0 && builtIn.every(({ slug }) => hidden.has(slug)),
    favoriteCount: rows.filter(({ group }) => group === "favorite").length,
    hiddenCount: rows.filter((row) => row.hidden).length,
    flagMissingReasoning: models.some(hasReasoningControl),
  };
}

export type HarnessModelListing = ReturnType<typeof listHarnessModels>;

/** The first rows of a long list, plus every favorite, custom model and `kept` one further down. */
export const foldHarnessModels = (
  rows: ReadonlyArray<ListedModel>,
  kept: ReadonlySet<string>,
): ReadonlyArray<ListedModel> =>
  rows.length <= FOLD_THRESHOLD
    ? rows
    : rows.filter(
        ({ model, group }, index) =>
          index < FOLD_ROWS || group === "favorite" || model.isCustom || kept.has(model.slug),
      );

/** What one press hides or shows: only the models the filter leaves, and only those it changes. */
export function bulkHideModels({ shown, builtIn }: HarnessModelListing) {
  const reported = new Set(builtIn.map(({ slug }) => slug));
  const targets = shown.filter(({ model }) => reported.has(model.slug));
  const visible = targets.filter((row) => !row.hidden);
  const hidden = visible.length > 0;
  return { hidden, slugs: (hidden ? visible : targets).map(({ model }) => model.slug) };
}

/** The order to save with a model moved to `to` within its group, or null when it can't move. */
export function moveHarnessModel(
  rows: ReadonlyArray<ListedModel>,
  slug: string,
  to: number | "up" | "down",
): ReadonlyArray<string> | null {
  const from = rows.findIndex(({ model }) => model.slug === slug);
  const group = rows[from]?.group;
  const start = rows.findIndex((row) => row.group === group);
  const target = to === "up" ? from - 1 : to === "down" ? from + 1 : start + to;
  if (from < 0 || target === from || target < 0 || rows[target]?.group !== group) return null;
  const order = rows.map(({ model }) => model.slug);
  order.splice(target, 0, ...order.splice(from, 1));
  return order;
}

/** Whether dragging a shown model could change anything. */
const canReorderModels = (rows: ReadonlyArray<ListedModel>): boolean =>
  rows.some(
    (row) => !row.hidden && rows.some((other) => other !== row && other.group === row.group),
  );

/** "40 models · 3 favorites · 28 hidden" */
export function harnessModelCounts(
  models: ReadonlyArray<ServerHarnessModel>,
  { favoriteCount, hiddenCount }: HarnessModelListing,
  resolve: M,
): string {
  return [
    msg`${plural(
      { count: models.length },
      {
        one: part`${{ count: models.length }} model`,
        other: part`${{ count: models.length }} models`,
      },
    )}`,
    ...(favoriteCount > 0
      ? [
          msg`${plural(
            { count: favoriteCount },
            {
              one: part`${{ count: favoriteCount }} favorite`,
              other: part`${{ count: favoriteCount }} favorites`,
            },
          )}`,
        ]
      : []),
    ...(hiddenCount > 0
      ? [msg`${plural({ count: hiddenCount }, { other: part`${{ count: hiddenCount }} hidden` })}`]
      : []),
  ]
    .map((text) => resolve(text))
    .join(" · ");
}

type SavedModelLists = Pick<ServerSettings, "favorites" | "harnessModelPreferences">;

/** A change to the saved lists, shown at once and until the environment's settings catch up. */
export interface ModelPreferenceWrite {
  readonly patch: ServerSettingsPatch;
  /** The settings as they were when the environment took it, or null while it's on its way. */
  readonly saved: SavedModelLists | null;
}

/** Drops what the settings have shown since. Returns `writes` itself when nothing did. */
export function outstandingModelWrites(
  writes: ReadonlyArray<ModelPreferenceWrite>,
  settings: SavedModelLists,
): ReadonlyArray<ModelPreferenceWrite> {
  const waiting = writes.filter(
    ({ saved }) =>
      saved === null ||
      (saved.favorites === settings.favorites &&
        saved.harnessModelPreferences === settings.harnessModelPreferences),
  );
  return waiting.length === writes.length ? writes : waiting;
}

/** Notes the reply. A write that failed, with null settings, is dropped: the old lists show again. */
export const settleModelWrite = (
  writes: ReadonlyArray<ModelPreferenceWrite>,
  patch: ServerSettingsPatch,
  saved: SavedModelLists | null,
): ReadonlyArray<ModelPreferenceWrite> =>
  writes.flatMap((write) =>
    write.patch !== patch ? [write] : saved === null ? [] : [{ patch, saved }],
  );

export interface HarnessModelsInput {
  readonly description: HarnessInstanceDescription;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly settings: ServerSettings;
  readonly writes: ReadonlyArray<ModelPreferenceWrite>;
  /** Favorites an older version of the app kept on the device. */
  readonly legacyFavorites?: ModelPreferences["favorites"] | undefined;
}

/** A harness's models as its page shows them, with what was just changed. */
export function harnessModelLists({
  description,
  harnesses,
  settings,
  writes,
  legacyFavorites,
}: HarnessModelsInput) {
  const { driver, instanceId } = description.row;
  const current = writes.reduce(
    (applied, { patch }) => applyServerSettingsPatch(applied, patch),
    settings,
  );
  const { favorites, harnessModelPreferences } = resolveModelPreferences(
    current,
    legacyFavorites === undefined ? {} : { favorites: legacyFavorites },
  );
  const preferences = harnessModelPreferences[instanceId];
  const customModels = readInstanceCustomModels(description.instance);
  // Older mobile builds saved a favorite under an alias of its model.
  const favoriteModels = [
    ...new Set(
      favorites
        .filter((favorite) => favorite.harness === instanceId)
        .map((favorite) => resolveModelFavoriteSlug(harnesses, favorite)),
    ),
  ];
  return {
    driver,
    customModels,
    favorites,
    models: harnessModelsForDisplay(driver, description.harness?.models, customModels),
    hiddenModels: preferences?.hiddenModels ?? [],
    modelOrder: preferences?.modelOrder ?? [],
    favoriteModels,
    /** The ones `@` offers in the composer. */
    mentionedModels: enabledModelMentions(favoriteModels, preferences?.mentions),
  };
}

/** "12 of 40 shown", for the row that opens the models. */
export function shownModelsLabel({
  models,
  hiddenModels,
}: Pick<HarnessModelLists, "models" | "hiddenModels">): Msg | string {
  const hidden = new Set(hiddenModels);
  const shown = models.filter((model) => model.isCustom || !hidden.has(model.slug)).length;
  return models.length === 0
    ? msg({ context: "a harness's models" })`None yet`
    : msg`${{ shown }} of ${{ total: models.length }} shown`;
}

export const hideModelsPatch = (
  harness: HarnessInstanceId,
  models: ReadonlyArray<string>,
  hidden: boolean,
): ServerSettingsPatch => ({
  setModelsHidden: models.map((model) => ({ harness, model, hidden })),
});

/** Asked before all are hidden: which ones were hidden before isn't kept. */
export const hideAllQuestion = (count: number, environment: string, resolve: M) => ({
  title: resolve(
    msg`${plural(
      { count },
      { one: part`Hide ${{ count }} model?`, other: part`Hide all ${{ count }} models?` },
    )}`,
  ),
  message: resolve(
    msg`They leave the model picker on ${{ environment }}. Which ones you had hidden before isn't kept.`,
  ),
  confirmText: resolve(msg("Hide all")),
});

export const orderModelsPatch = (
  harness: HarnessInstanceId,
  modelOrder: ReadonlyArray<string>,
): ServerSettingsPatch => ({ setHarnessModelOrder: { harness, modelOrder } });

export const mentionModelPatch = (
  harness: HarnessInstanceId,
  model: string,
  enabled: boolean,
): ServerSettingsPatch => ({ setModelMentions: [{ harness, model, enabled }] });

export const favoriteModelPatch = (
  settings: Pick<ServerSettings, "favorites">,
  harnesses: ReadonlyArray<ServerHarness>,
  favorites: ModelPreferences["favorites"],
  harness: HarnessInstanceId,
  model: string,
  favorite: boolean,
): ServerSettingsPatch => ({
  setModelFavorites: modelFavoriteChanges(harnesses, favorites, { harness, model }, favorite),
  // The first write claims the list, so it takes the ones this device kept along.
  ...(settings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
});

/** A removed custom model also leaves the saved order, favorites and mentions that can be changed. */
export function forgetModelPatch(
  settings: SavedModelLists,
  harnesses: ReadonlyArray<ServerHarness>,
  harness: HarnessInstanceId,
  {
    modelOrder,
    favoriteModels,
    favorites,
  }: HarnessModelLists & Pick<ModelPreferences, "favorites">,
  locks: Pick<HarnessModelLocks, "lists" | "favorites">,
  slug: string,
): ServerSettingsPatch | null {
  const ordered = locks.lists === null && modelOrder.includes(slug);
  const starred = locks.favorites === null && favoriteModels.includes(slug);
  const mentioned =
    locks.lists === null &&
    settings.harnessModelPreferences?.[harness]?.mentions?.some((entry) => entry.model === slug) ===
      true;
  if (!ordered && !starred && !mentioned) return null;
  return {
    ...(ordered
      ? orderModelsPatch(
          harness,
          modelOrder.filter((model) => model !== slug),
        )
      : {}),
    ...(starred ? favoriteModelPatch(settings, harnesses, favorites, harness, slug, false) : {}),
    ...(mentioned ? { setModelMentions: [{ harness, model: slug, enabled: null }] } : {}),
  };
}

/** Why each kind of change is unavailable, or null when it is allowed. */
export function harnessModelLocks(input: {
  readonly description: HarnessInstanceDescription;
  readonly policy: ManagedPolicySummary | undefined;
  readonly environment: string;
  /** The session may not change harnesses. */
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
}) {
  const { description, policy } = input;
  const project = description.enablement.projectScoped
    ? msg("These models apply to the whole environment. Select All projects to change them.")
    : null;
  const managed = (path: string) =>
    policy !== undefined && isManagedSettingPath(policy, path)
      ? msg`Managed by ${{ organization: policy.organization }}.`
      : null;
  const settings = input.canWriteSettings
    ? null
    : msg("This connection lacks permission to change settings on the selected environment.");
  return {
    /** Hiding and ordering. */
    lists: project ?? settings ?? managed(`harnessModelPreferences.${description.row.instanceId}`),
    favorites: project ?? settings ?? managed("favorites"),
    customModels:
      project ??
      (input.readOnly
        ? msg`This session can view ${{ environment: input.environment }}'s harnesses but can't change their settings.`
        : (managed(`harnessInstances.${description.row.instanceId}`) ??
          (description.locks?.configKeys.has("customModels") ? description.locks.reason : null))),
  };
}

export type HarnessModelLocks = ReturnType<typeof harnessModelLocks>;

/** What the page says under its actions: how the lists are shared, and each reason once. */
export function harnessModelsNote(
  locks: HarnessModelLocks,
  driver: string,
  environment: string,
  rows: ReadonlyArray<ListedModel>,
  resolve: M,
): string {
  const reasons = [
    locks.lists,
    locks.favorites,
    ...(supportsCustomModels(driver) ? [locks.customModels] : []),
  ].flatMap((reason) => (reason === null ? [] : [resolve(reason)]));
  return [
    ...(locks.lists === null && canReorderModels(rows)
      ? [resolve(msg("Hold and drag to reorder."))]
      : []),
    ...new Set([resolve(msg`Saved on ${{ environment }} for all your devices.`), ...reasons]),
  ].join("\n");
}
