import { useAgentThreadOwner } from "../assistants/useAgentThreadOwner";
import { composerOwnerAcceptsDraftSettings } from "../../state/composer-turn-settings";
import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@xcode/client-runtime/model-traits";
import { Menu } from "../../components/ui/Menu";
import { T, useGT, useLocale, useMessages, plural, part } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { createV5StackNavigator as createNativeStackNavigator } from "../../native/createV5StackNavigator";
import { useSheetStackOptions } from "../layout/nested-stacks";
import { DEFAULT_SERVER_SETTINGS, HarnessInstanceId } from "@xcode/contracts";
import {
  modelFavoriteChanges,
  modelPreferencesMigrationPatch,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@xcode/shared/serverSettings";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  HarnessOptionDescriptor,
  HarnessOptionSelection,
  RuntimeMode,
  ServerSettings,
  ThreadId,
  ServerHarness,
} from "@xcode/contracts";
import type { LegendListRenderItemProps } from "@legendapp/list/react-native";
import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { getHarnessOptionCurrentLabel, getHarnessOptionCurrentValue } from "@xcode/shared/model";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { type NativeStackNavigationProp } from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import { AsyncResult } from "effect/reactivity";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Pressable, ScrollView, View, Platform } from "react-native";
import { READABLE_WIDTH_STYLE, ROW_MIN_HEIGHT } from "../../components/ui/listMetrics";
import { RefreshControl } from "../../components/ui/RefreshControl";
import Animated, {
  FadeIn,
  FadeOut,
  LinearTransition,
  useReducedMotion,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { AppBar } from "../../components/ui/AppBar";
import { HarnessIcon, HarnessInstanceIcon } from "../../components/HarnessIcon";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { withUniwind } from "uniwind";
import { cn } from "../../lib/cn";
import { useReduceMotionEnabled } from "../../lib/appState";
import {
  buildModelOptions,
  groupByHarness,
  serverConfigForCwd,
  type ModelOption,
  type HarnessGroup,
  withStoredThreadModelOptions,
} from "../../lib/modelOptions";
import { groupModelsByProvider } from "@xcode/client-runtime/harnessProviders";
import { applyHarnessOptionSelection } from "../../lib/harnessOptions";
import { resolveHarnessOptionDescriptors } from "../../lib/harnessOptions";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import { ChatGptSharingStatus } from "./ChatGptSharingStatus";
import { environmentCatalog } from "../../connection/catalog";
import { useEnvironmentQuery } from "../../state/query";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadReportedModelSelection } from "../../state/entities";
import {
  setComposerDraftText,
  updateComposerDraftSettings,
  useComposerDraft,
  useComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { activeComposerDraftKey, useQueuedRunEdit } from "../../state/queued-run-edit";
import { selectThreadModel } from "../../state/thread-model-selection";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { harnessWorkspaceSnapshotRefresh } from "../../state/harness-workspace-snapshot-refresh";
import { threadAllowsHarnessSwitch } from "../../state/thread-harness-switching";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { ScreenContent } from "../../components/ui/ScreenContent";
import {
  createHarnessCatalogRefreshRunner,
  harnessCatalogRefreshError,
} from "./harness-catalog-refresh";
import { useBarOverlap, useSearchToolbarInset } from "../../components/ui/useBarInset";
import type { AppBarSearch } from "../../components/ui/AppBar";
import { ModelRow } from "./ThreadSettingsRows";
import {
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
  withManagedRuntimeModeLimits,
  withHarnessRuntimeModeLimits,
  type RuntimeModeChoice,
  selectableChoices,
} from "./thread-settings-options";
import {
  canCommitPendingModel,
  favoriteCatalogModels,
  isCatalogModelVisible,
  modelFavoriteKey,
  pendingModelAfterPress,
  searchCatalogModels,
  harnessSectionIsCollapsed,
} from "./thread-settings-sheet-state";
import { formatHarnessUpdateRequiredNotice } from "@xcode/client-runtime/harnessUpdateRequiredModels";
import type { MessageResolver } from "../../i18n/messages";
import { RadioIndicator } from "../../components/ui/RadioIndicator";
import { textGenerationConfig } from "@xcode/client-runtime/settings-models";

/** Keep measured size changes stable; let catalog mutations return underflowing filtered lists to the top. */
const THREAD_SETTINGS_MAINTAIN_VISIBLE_CONTENT_POSITION = {
  data: false,
  size: true,
} as const;
const THREAD_SETTINGS_CATALOG_LAYOUT_TRANSITION = LinearTransition.duration(180);
const THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION = LinearTransition.duration(180);
const THREAD_SETTINGS_OPTION_ENTER_TRANSITION = FadeIn.duration(140);
const THREAD_SETTINGS_OPTION_EXIT_TRANSITION = FadeOut.duration(100);
const EMPTY_MODEL_FAVORITES: ReadonlyArray<{
  readonly harness: HarnessInstanceId;
  readonly model: string;
}> = [];
const FAVORITES_SECTION_KEY = "section:favorites";
// Servers that predate `migrateModelPreferences` drop it and keep reporting null favorites.
const attemptedMigrationGenerations = new Map<EnvironmentId, number>();
function HarnessHeader(props: {
  readonly label: string;
  /** Why the section has no usable models, such as a signed-out backend. */
  readonly detail?: string | undefined;
  readonly collapsible: boolean;
  readonly collapsed: boolean;
  readonly modelCount: number;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const content = (
    <>
      {props.detail ? (
        <View className="min-w-0 flex-1 py-1">
          <Text className="text-sm font-xcode-medium text-foreground-muted">{props.label}</Text>
          <Text className="text-xs text-foreground-muted">{props.detail}</Text>
        </View>
      ) : (
        <Text className="text-sm font-xcode-medium text-foreground-muted">{props.label}</Text>
      )}
      {props.collapsible ? (
        <>
          <View className="flex-1" />
          {props.collapsed ? (
            <Text className="text-2xs font-xcode-medium text-foreground-muted">
              {props.modelCount}
            </Text>
          ) : null}
          <SymbolView
            name={props.collapsed ? "chevron.down" : "chevron.up"}
            size={12}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </>
      ) : null}
    </>
  );

  if (props.collapsible) {
    return (
      <Pressable
        accessibilityLabel={gt`${{ harness: props.label }}, ${plural(
          { count: props.modelCount },
          {
            one: part`${{ count: props.modelCount }} model`,
            other: part`${{ count: props.modelCount }} models`,
          },
        )}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: !props.collapsed }}
        className="mx-4 mt-1 flex-row items-center gap-2 rounded-xl px-1 pt-2 active:opacity-60"
        style={{ minHeight: ROW_MIN_HEIGHT.control }}
        onPress={props.onToggle}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <View
      accessibilityRole="header"
      className="mx-4 mt-1 min-h-9 flex-row items-center gap-2 px-1 pt-1"
    >
      {content}
    </View>
  );
}

function OptionMenu(props: {
  readonly label: string;
  readonly value: string | undefined;
  readonly choices: ReadonlyArray<{
    id: string;
    label: string;
    description?: string | undefined;
    disabled?: boolean;
    selected: boolean;
    onPress: () => void;
  }>;
  readonly isLast?: boolean;
}) {
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.value].filter(Boolean).join(", ")}
      actions={props.choices.map((item) => ({
        id: item.id,
        title: item.label,
        ...(item.description ? { subtitle: item.description } : {}),
        state: item.selected ? "on" : "off",
        attributes: { disabled: !!item.disabled },
      }))}
      onPressAction={({ nativeEvent }) => {
        const choice = props.choices.find((item) => item.id === nativeEvent.event);
        if (choice && !choice.disabled) {
          void Haptics.selectionAsync();
          choice.onPress();
        }
      }}
    >
      <View
        className={cn(
          "min-h-[48px] flex-row items-center gap-2 ml-[16px] pr-[14px] py-[10px]",
          !props.isLast && "border-b border-border-subtle",
        )}
      >
        <Text className="shrink text-base text-foreground" numberOfLines={1}>
          {props.label}
        </Text>
        <View className="grow" />
        <Text className="shrink text-[15px] text-foreground-muted" numberOfLines={1}>
          {props.value}
        </Text>
        <SymbolView
          name={{ ios: "chevron.up.chevron.down", android: "keyboard_arrow_down" }}
          size={12}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      </View>
    </Menu>
  );
}

function SwitchRow(props: {
  readonly label: string;
  readonly value: boolean;
  readonly onValueChange: (value: boolean) => void;
  readonly isLast: boolean;
}) {
  return (
    <View
      className={cn(
        "ml-4 min-h-[48px] flex-row items-center justify-between gap-2 pr-3.5 py-2",
        !props.isLast && "border-b border-border-subtle",
      )}
    >
      <Text className="shrink text-base text-foreground" numberOfLines={1}>
        {props.label}
      </Text>
      <ThemedSwitch
        accessibilityLabel={props.label}
        onValueChange={props.onValueChange}
        value={props.value}
      />
    </View>
  );
}

type ThreadSettingsSessionProps = {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly cwd: string | null;
  readonly lockedHarnessInstanceId?: HarnessInstanceId;
  readonly harnessGroups: ReadonlyArray<HarnessGroup>;
  /** Leaves out harnesses the model can't come from, as `harnessGroups` already does. */
  readonly offersHarness?: (harness: ServerHarness) => boolean;
  readonly selectedModel: ModelSelection | null;
  readonly prompt: string;
  readonly onPromptChange: (prompt: string) => void;
  readonly reportedModelSelection?: ModelSelection | null;
  readonly onSelectModel: (option: ModelOption) => void;
  readonly onClose: () => void;
  readonly restoreSelection?: (selection: ModelSelection) => ModelSelection;
  readonly onUpdateOptionSelections: (selections: ReadonlyArray<HarnessOptionSelection>) => void;
  /** Left out where only a model is chosen. */
  readonly runtimeMode?: RuntimeMode;
  readonly onUpdateRuntimeMode?: (mode: RuntimeMode) => void;
  /** Lists only models that can write text such as titles. */
  readonly textGeneration?: boolean;
  /** A first row for choosing no model. */
  readonly noModel?: NoModelChoice;
};

type NoModelChoice = {
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
};

/** The composer draft the sheet edits: the thread's own, or a queued message being edited. */
export type ExistingThreadSettingsRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftKey: string;
};

type ThreadSettingsSessionValue = {
  readonly environmentId: EnvironmentId | null;
  readonly harnessInstanceId?: HarnessInstanceId;
  readonly harnessGroups: ReadonlyArray<HarnessGroup>;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly favoritesLoaded: boolean;
  readonly toggleFavorite: (option: ModelOption) => void;
  readonly runtimeMode: RuntimeMode | undefined;
  readonly runtimeModeChoices: ReadonlyArray<RuntimeModeChoice>;
  readonly onUpdateRuntimeMode: ((mode: RuntimeMode) => void) | undefined;
  readonly noModel: NoModelChoice | undefined;
  readonly displayedDescriptors: ReadonlyArray<HarnessOptionDescriptor>;
  readonly promptTraits: ReturnType<typeof getPromptControlledTraits>;
  readonly displayedModelSelection: ModelSelection | null;
  readonly currentModelLabel: string | undefined;
  readonly reportedModelSelection: ModelSelection | null;
  readonly harnessExpansionOverrides: ReadonlySet<string>;
  readonly rail: string;
  readonly selectRail: (key: string) => void;
  readonly searchQuery: string;
  readonly applyOptionChange: (id: string, value: string | boolean) => void;
  readonly isApplied: (option: ModelOption) => boolean;
  readonly pressModel: (option: ModelOption) => void;
  readonly setSearchQuery: (query: string) => void;
  readonly toggleHarness: (harnessKey: string) => void;
  /** The provider whose catalog for this folder the picker keeps fresh. */
  readonly workspaceScan: { readonly instanceId: HarnessInstanceId; readonly cwd: string } | null;
};

const ThreadSettingsSessionContext = createContext<ThreadSettingsSessionValue | null>(null);

function ThreadSettingsSessionProvider(
  props: ThreadSettingsSessionProps & { readonly children: ReactNode },
) {
  const gt = useGT();
  const messages = useMessages();
  const registry = use(RegistryContext);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const environmentConfig = props.environmentId ? configs.get(props.environmentId) : undefined;
  const config =
    props.textGeneration && environmentConfig
      ? textGenerationConfig(environmentConfig)
      : environmentConfig;
  const settings = config?.settings;
  const connection = useEnvironmentQuery(
    props.environmentId ? environmentCatalog.stateAtom(props.environmentId) : null,
  ).data;
  const connectionGeneration = connection?.phase === "connected" ? connection.generation : null;
  const pendingFavorites = useRef(
    new Map<string, { favorite: boolean; settings: ServerSettings; pending: boolean }>(),
  );
  const isApplied = (option: ModelOption) =>
    option.selection.instanceId === props.selectedModel?.instanceId &&
    option.selection.model === props.selectedModel.model;
  const needsHiddenSelection =
    props.selectedModel && !props.harnessGroups.some((group) => group.models.some(isApplied));
  const { offersHarness } = props;
  const harnessGroups =
    needsHiddenSelection && config
      ? groupByHarness(
          buildModelOptions(
            serverConfigForCwd(
              offersHarness
                ? { ...config, harnesses: config.harnesses.filter(offersHarness) }
                : config,
              props.cwd,
            ),
            props.selectedModel,
            props.lockedHarnessInstanceId,
            props.projectId,
            true,
          ).filter((model) => !model.isHidden || isApplied(model)),
        )
      : props.harnessGroups;
  const legacyFavorites = AsyncResult.isSuccess(preferences)
    ? (preferences.value.modelFavorites ?? EMPTY_MODEL_FAVORITES)
    : EMPTY_MODEL_FAVORITES;
  const favoritesLoaded =
    settings !== undefined && (settings.favorites !== null || AsyncResult.isSuccess(preferences));
  const modelFavorites = resolveModelPreferences(settings ?? DEFAULT_SERVER_SETTINGS, {
    favorites: legacyFavorites,
  }).favorites;
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, "model favorites update");
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- writes the one-time legacy model favorites migration to server settings once per connection
  useEffect(() => {
    if (
      !props.environmentId ||
      !settings ||
      !AsyncResult.isSuccess(preferences) ||
      connectionGeneration === null ||
      attemptedMigrationGenerations.get(props.environmentId) === connectionGeneration
    )
      return;
    const patch = modelPreferencesMigrationPatch(settings, { favorites: legacyFavorites });
    if (!patch) return;
    attemptedMigrationGenerations.set(props.environmentId, connectionGeneration);
    void saveSettings({ environmentId: props.environmentId, input: { patch } });
  }, [
    connectionGeneration,
    legacyFavorites,
    preferences,
    props.environmentId,
    saveSettings,
    settings,
  ]);
  // A favorite saved under an alias sits on its catalog row, in the catalog the rows come from.
  const catalogHarnesses = serverConfigForCwd(config, props.cwd)?.harnesses ?? [];
  const favoriteKeys = new Set(
    modelFavorites.map((favorite) =>
      modelFavoriteKey(favorite.harness, resolveModelFavoriteSlug(catalogHarnesses, favorite)),
    ),
  );
  const [railChoice, setRailChoice] = useState<string>();
  const rail =
    railChoice === FAVORITES_SECTION_KEY ||
    (railChoice !== undefined && harnessGroups.some((group) => group.harnessKey === railChoice))
      ? railChoice
      : favoriteCatalogModels(harnessGroups, favoriteKeys).length > 0
        ? FAVORITES_SECTION_KEY
        : (harnessGroups.find((group) => group.harnessKey === props.selectedModel?.instanceId)
            ?.harnessKey ??
          harnessGroups[0]?.harnessKey ??
          FAVORITES_SECTION_KEY);
  const toggleFavorite = async (option: ModelOption) => {
    const environmentId = props.environmentId;
    if (!favoritesLoaded || !environmentId) return;
    const currentConfig = registry.get(environmentServerConfigsAtom).get(environmentId);
    const currentSettings = currentConfig?.settings;
    if (!currentSettings) return;
    const harnesses = serverConfigForCwd(currentConfig, props.cwd)?.harnesses ?? [];
    const row = { harness: option.selection.instanceId, model: option.slug };
    const favorites = resolveModelPreferences(currentSettings, {
      favorites: legacyFavorites,
    }).favorites;
    const key = JSON.stringify([environmentId, option.selection.instanceId, option.slug]);
    const previous = pendingFavorites.current.get(key);
    const previousFavorite =
      previous && (previous.pending || previous.settings.favorites === currentSettings.favorites)
        ? previous.favorite
        : favorites.some(
            (favorite) =>
              favorite.harness === row.harness &&
              resolveModelFavoriteSlug(harnesses, favorite) === row.model,
          );
    const pending = { favorite: !previousFavorite, settings: currentSettings, pending: true };
    pendingFavorites.current.set(key, pending);
    setRailChoice(rail);
    void Haptics.selectionAsync();
    const result = await saveSettings({
      environmentId: environmentId,
      input: {
        patch: {
          setModelFavorites: modelFavoriteChanges(harnesses, favorites, row, pending.favorite),
          ...(currentSettings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
        },
      },
    });
    if (
      AsyncResult.isSuccess(result) &&
      registry.get(environmentServerConfigsAtom).get(environmentId)?.settings.favorites ===
        currentSettings.favorites
    ) {
      pending.pending = false;
    }
    if (pending.pending && pendingFavorites.current.get(key) === pending) {
      if (
        previous &&
        !previous.pending &&
        registry.get(environmentServerConfigsAtom).get(environmentId)?.settings.favorites ===
          previous.settings.favorites
      ) {
        pendingFavorites.current.set(key, previous);
      } else {
        pendingFavorites.current.delete(key);
      }
    }
  };
  const [searchQuery, setSearchQuery] = useState("");
  const [harnessExpansionOverrides, setHarnessExpansionOverrides] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const appliedModel =
    harnessGroups.flatMap((group) => group.models).find((option) => isApplied(option)) ?? null;
  const displayedDescriptors = resolveHarnessOptionDescriptors({
    capabilities: appliedModel?.capabilities,
    selections: props.selectedModel?.options,
  });
  const promptTraits = getPromptControlledTraits(displayedDescriptors, props.prompt);
  // The sheet mounts when it opens, which asks again once the last answer is a few seconds old.
  const runtimeModeLimitsFor = (model: ModelOption | null) =>
    props.environmentId && props.cwd && model
      ? serverEnvironment.harnessRuntimeModeLimits({
          environmentId: props.environmentId,
          input: { instanceId: model.selection.instanceId, cwd: props.cwd },
        })
      : null;
  const appliedRuntimeModeLimits = useEnvironmentQuery(runtimeModeLimitsFor(appliedModel)).data
    ?.limits;
  const runtimeModeChoices = withHarnessRuntimeModeLimits(
    withManagedRuntimeModeLimits(
      runtimeModeChoicesForSupportedModes(appliedModel?.supportedRuntimeModes),
      [config?.managedPolicy],
      messages,
    ),
    appliedRuntimeModeLimits,
    messages,
  );
  const compatibleRuntimeMode =
    props.runtimeMode && compatibleRuntimeModeForChoices(props.runtimeMode, runtimeModeChoices);

  const applyOptionChange = (id: string, value: string | boolean) => {
    const descriptor = displayedDescriptors.find((entry) => entry.id === id);
    const change =
      descriptor?.type === "select" && typeof value === "string"
        ? getTraitSelectChange(
            { ...promptTraits, descriptors: displayedDescriptors },
            descriptor,
            props.prompt,
            value,
          )
        : null;
    if (descriptor?.type === "select") {
      if (!change) return;
      if (change.prompt !== props.prompt) props.onPromptChange(change.prompt);
    }
    const next = change
      ? (change.modelOptions ?? [])
      : applyHarnessOptionSelection(displayedDescriptors, { id, value });
    if (next) props.onUpdateOptionSelections(next);
  };

  const toggleHarness = (harnessKey: string) => {
    setHarnessExpansionOverrides((current) => {
      const next = new Set(current);
      if (!next.delete(harnessKey)) {
        next.add(harnessKey);
      }
      return next;
    });
  };

  const pressModel = (option: ModelOption) => {
    const selection = pendingModelAfterPress({
      pressed: option,
      pressedIsApplied: isApplied(option),
      restoreSelection: props.restoreSelection,
    });
    if (selection && !canCommitPendingModel(selection, props.harnessGroups)) {
      Dialog.alert(
        gt`Model unavailable`,
        gt`Set up this provider on web or desktop, or select another model.`,
      );
      return;
    }
    void Haptics.selectionAsync();
    if (selection) {
      props.onSelectModel(selection);
      if (props.runtimeMode) {
        const mode = compatibleRuntimeModeForChoices(
          props.runtimeMode,
          runtimeModeChoicesForSupportedModes(selection.supportedRuntimeModes),
        );
        if (mode !== props.runtimeMode) props.onUpdateRuntimeMode?.(mode);
      }
    }
    props.onClose();
  };

  const environmentId = props.environmentId;
  // Like the web picker's open tab: scanning every provider would spawn a probe per provider.
  const harnessInstanceId = props.selectedModel?.instanceId;
  const scannedInstanceId =
    rail === FAVORITES_SECTION_KEY ? harnessInstanceId : HarnessInstanceId.make(rail);
  const workspaceScan =
    props.cwd && scannedInstanceId ? { instanceId: scannedInstanceId, cwd: props.cwd } : null;

  const value = {
    environmentId,
    ...(harnessInstanceId ? { harnessInstanceId } : {}),
    harnessGroups,
    runtimeMode: compatibleRuntimeMode,
    runtimeModeChoices,
    onUpdateRuntimeMode: props.onUpdateRuntimeMode,
    noModel: props.noModel && {
      ...props.noModel,
      onSelect: () => {
        void Haptics.selectionAsync();
        props.noModel?.onSelect();
        props.onClose();
      },
    },
    displayedDescriptors,
    promptTraits,
    displayedModelSelection: props.selectedModel,
    currentModelLabel: appliedModel?.shortName ?? props.selectedModel?.model,
    reportedModelSelection: props.reportedModelSelection ?? null,
    favoriteKeys,
    favoritesLoaded,
    harnessExpansionOverrides,
    searchQuery,
    applyOptionChange,
    isApplied,
    pressModel,
    rail,
    selectRail: setRailChoice,
    setSearchQuery,
    toggleHarness,
    toggleFavorite,
    workspaceScan,
  } satisfies ThreadSettingsSessionValue;

  return (
    <ThreadSettingsSessionContext.Provider value={value}>
      {environmentId && workspaceScan ? (
        <HarnessWorkspaceSnapshotScan
          key={workspaceScan.instanceId}
          environmentId={environmentId}
          instanceId={workspaceScan.instanceId}
          cwd={workspaceScan.cwd}
        />
      ) : null}
      {props.children}
    </ThreadSettingsSessionContext.Provider>
  );
}

/** A project's own provider config can add models only its workspace scan lists. */
function HarnessWorkspaceSnapshotScan(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: HarnessInstanceId;
  readonly cwd: string;
}) {
  useAtomMount(harnessWorkspaceSnapshotRefresh(props));
  return null;
}

function useThreadSettingsSession() {
  const value = use(ThreadSettingsSessionContext);
  if (!value) {
    throw new Error("useThreadSettingsSession must be used inside ThreadSettingsSessionProvider.");
  }
  return value;
}

type ThreadSettingsCatalogItem =
  | { readonly kind: "header"; readonly key: string; readonly group?: HarnessGroup }
  | { readonly kind: "legacy"; readonly key: string; readonly expanded: boolean }
  | {
      readonly kind: "provider";
      readonly key: string;
      readonly expansionKey: string;
      readonly label: string;
      readonly detail: string | undefined;
      readonly collapsed: boolean;
      readonly modelCount: number;
    }
  | {
      readonly kind: "model";
      readonly key: string;
      readonly option: ModelOption;
      readonly showHarness?: boolean;
    }
  | {
      readonly kind: "notice";
      readonly key: string;
      readonly text: string;
    }
  | {
      readonly kind: "empty";
      readonly key: "empty";
    }
  | { readonly kind: "noModel"; readonly key: "noModel"; readonly choice: NoModelChoice }
  | {
      readonly kind: "options";
      readonly key: "options";
    };

function ThreadSettingsModelListRow(props: {
  readonly option: ModelOption;
  readonly showHarness?: boolean | undefined;
}) {
  const session = useThreadSettingsSession();
  const onPress = () => session.pressModel(props.option);

  return (
    <ModelRow
      onPress={onPress}
      isFavorite={session.favoriteKeys.has(props.option.key)}
      favoritesLoaded={session.favoritesLoaded}
      onToggleFavorite={() => session.toggleFavorite(props.option)}
      option={props.option}
      showHarness={props.showHarness === true}
      selected={session.isApplied(props.option)}
    />
  );
}

function NoModelRow({ choice }: { readonly choice: NoModelChoice }) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={choice.label}
      accessibilityState={{ checked: choice.selected }}
      className={cn(
        "mx-[8px] mb-[2px] min-h-[48px] flex-row items-center gap-[8px] rounded-xl px-[12px] active:opacity-70 android:min-h-[56px]",
        choice.selected && "bg-grouped-card",
      )}
      onPress={choice.onSelect}
    >
      {Platform.OS === "android" ? <RadioIndicator selected={choice.selected} /> : null}
      <Text
        className={cn(
          "min-w-0 flex-1 text-base text-foreground",
          choice.selected ? "font-xcode-semibold" : "font-xcode-medium",
        )}
        numberOfLines={1}
      >
        {choice.label}
      </Text>
      {Platform.OS !== "android" && choice.selected ? (
        <SymbolView
          name="checkmark"
          size={17}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="semibold"
        />
      ) : null}
    </Pressable>
  );
}

function ThreadSettingsProviderListHeader(props: {
  readonly item: Extract<ThreadSettingsCatalogItem, { kind: "provider" }>;
}) {
  const session = useThreadSettingsSession();
  const onToggle = () => session.toggleHarness(props.item.expansionKey);

  return (
    <HarnessHeader
      collapsible={props.item.detail === undefined}
      collapsed={props.item.collapsed}
      detail={props.item.detail}
      label={props.item.label}
      modelCount={props.item.modelCount}
      onToggle={onToggle}
    />
  );
}

function modelItems(models: ReadonlyArray<ModelOption>, showHarness = false) {
  return models.map((option) => ({
    kind: "model" as const,
    key: `model:${option.key}`,
    option,
    showHarness,
  }));
}

/**
 * A provider whose models run on several backends, such as fx, lists each
 * backend under its own collapsible heading; the thread's backend opens.
 * Search and Favorites stay flat.
 */
function providerCatalogItems(
  session: ThreadSettingsSessionValue,
  group: HarnessGroup,
  models: ReadonlyArray<ModelOption>,
): ReadonlyArray<ThreadSettingsCatalogItem> | null {
  if (!group.providers?.length) {
    return null;
  }
  const { ungrouped, groups } = groupModelsByProvider(
    models,
    group.providers,
    (option) => option.subtitle,
  );
  return [
    ...modelItems(ungrouped),
    ...groups.flatMap(({ provider, models: backendModels }) => {
      const expansionKey = `${group.harnessKey}:provider:${provider.name}`;
      const collapsed =
        provider.unavailableReason !== undefined ||
        harnessSectionIsCollapsed({
          defaultExpanded: backendModels.some(session.isApplied),
          hasExpansionOverride: session.harnessExpansionOverrides.has(expansionKey),
        });
      return [
        {
          kind: "provider" as const,
          key: `provider:${expansionKey}`,
          expansionKey,
          label: provider.name,
          detail: provider.unavailableReason,
          collapsed,
          modelCount: backendModels.length,
        },
        // The heading names the backend, so rows drop it.
        ...(collapsed
          ? []
          : modelItems(backendModels.map((option) => ({ ...option, subtitle: "" })))),
      ];
    }),
  ];
}

function buildThreadSettingsCatalogItems(
  session: ThreadSettingsSessionValue,
  resolve: MessageResolver,
  locale: string,
): ThreadSettingsCatalogItem[] {
  const searching = session.searchQuery.trim().length > 0;
  const groups = session.harnessGroups;
  const items: ThreadSettingsCatalogItem[] = [];
  if (!searching && session.noModel) {
    items.push({ kind: "noModel", key: "noModel", choice: session.noModel });
  }
  if (searching || session.rail === FAVORITES_SECTION_KEY) {
    const models = searching
      ? searchCatalogModels(groups, session.searchQuery, session.favoriteKeys)
      : favoriteCatalogModels(groups, session.favoriteKeys);
    if (!searching) items.push({ kind: "header", key: FAVORITES_SECTION_KEY });
    items.push(...modelItems(models, true));
  }
  for (const group of groups) {
    if (!searching && group.harnessKey !== session.rail) continue;
    if (!searching) {
      items.push({ kind: "header", key: `header:${group.harnessKey}`, group });
      const key = `legacy:${group.harnessKey}`;
      const expanded = session.harnessExpansionOverrides.has(key);
      const models = group.models.filter(isCatalogModelVisible);
      const isOlder = (model: ModelOption) =>
        model.isLegacy && !session.favoriteKeys.has(model.key);
      const older = models.filter(isOlder);
      const visible = [
        ...models.filter((model) => !isOlder(model)),
        ...older.filter((model) => expanded || session.isApplied(model)),
      ];
      items.push(...(providerCatalogItems(session, group, visible) ?? modelItems(visible)));
      if (older.some((model) => !session.isApplied(model))) {
        items.push({ kind: "legacy", key, expanded });
      }
    }
    if (group.updateRequired) {
      const text = formatHarnessUpdateRequiredNotice(
        group.updateRequired,
        session.searchQuery,
        resolve,
        locale,
      );
      if (text) items.push({ kind: "notice", key: `notice:${group.harnessKey}`, text });
    }
  }
  if (!items.some((item) => item.kind !== "header" && item.kind !== "noModel"))
    return [...items, { kind: "empty", key: "empty" }];
  return items;
}

function ThreadSettingsOptionsItem(props: {
  readonly animationsReady: boolean;
  readonly showModel: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const session = useThreadSettingsSession();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const selectedHarness = session.environmentId
    ? (configs
        .get(session.environmentId)
        ?.harnesses.find((harness) => harness.instanceId === session.harnessInstanceId) ?? null)
    : null;

  return (
    <View className="px-[10px] pt-[10px] pb-[12px]">
      <ChatGptSharingStatus harness={selectedHarness} />
      <View className="mb-1.5 flex-row items-center gap-1.5 pl-1.5">
        <Text className="text-xs font-xcode-semibold text-foreground-muted">
          <T>Options</T>
        </Text>
        {props.showModel && session.currentModelLabel ? (
          <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
            {`· ${session.currentModelLabel}`}
          </Text>
        ) : null}
      </View>
      <Animated.View
        className="overflow-hidden rounded-2xl bg-grouped-card"
        layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}
      >
        {session.displayedDescriptors.map((descriptor, index) => {
          const isLast =
            session.runtimeMode === undefined && index === session.displayedDescriptors.length - 1;
          if (descriptor.type === "select") {
            const primary = descriptor.id === session.promptTraits.primarySelectDescriptor?.id;
            const controlled = primary && session.promptTraits.ultrathinkPromptControlled;
            const selected = controlled
              ? "ultrathink"
              : getHarnessOptionCurrentValue(
                  descriptor,
                  session.displayedModelSelection,
                  session.reportedModelSelection,
                );
            return (
              <Animated.View
                key={descriptor.id}
                entering={
                  props.animationsReady ? THREAD_SETTINGS_OPTION_ENTER_TRANSITION : undefined
                }
                exiting={props.animationsReady ? THREAD_SETTINGS_OPTION_EXIT_TRANSITION : undefined}
                layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}
              >
                <OptionMenu
                  isLast={isLast}
                  label={descriptor.label}
                  value={
                    controlled
                      ? "Ultrathink"
                      : getHarnessOptionCurrentLabel(
                          descriptor,
                          session.displayedModelSelection,
                          session.reportedModelSelection,
                        )
                  }
                  choices={selectableChoices(descriptor).map((choice) => ({
                    id: choice.id,
                    label: choice.label,
                    description: choice.description,
                    selected: choice.id === selected,
                    onPress: () => {
                      if (primary && session.promptTraits.ultrathinkInBodyText) {
                        Dialog.alert(
                          gt`Reasoning controlled by prompt`,
                          gt`Your prompt contains "ultrathink" in the text. Remove it to change this option.`,
                        );
                        return;
                      }
                      session.applyOptionChange(descriptor.id, choice.id);
                    },
                  }))}
                />
              </Animated.View>
            );
          }
          return (
            <Animated.View
              key={descriptor.id}
              entering={props.animationsReady ? THREAD_SETTINGS_OPTION_ENTER_TRANSITION : undefined}
              exiting={props.animationsReady ? THREAD_SETTINGS_OPTION_EXIT_TRANSITION : undefined}
              layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}
            >
              <SwitchRow
                isLast={isLast}
                label={descriptor.label}
                value={descriptor.currentValue ?? false}
                onValueChange={(value) => session.applyOptionChange(descriptor.id, value)}
              />
            </Animated.View>
          );
        })}
        {session.runtimeMode === undefined ? null : (
          <Animated.View layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}>
            <OptionMenu
              isLast
              label={gt({ context: "agent permission mode setting" })`Runtime`}
              value={(() => {
                const label = session.runtimeModeChoices.find(
                  (choice) => choice.mode === session.runtimeMode,
                )?.label;
                return label === undefined ? undefined : m(label);
              })()}
              choices={session.runtimeModeChoices.map((choice) => ({
                id: choice.mode,
                label: m(choice.label),
                description: choice.disabledReason ?? m(choice.description),
                disabled: choice.disabledReason !== undefined,
                selected: choice.mode === session.runtimeMode,
                onPress: () => session.onUpdateRuntimeMode?.(choice.mode),
              }))}
            />
          </Animated.View>
        )}
      </Animated.View>
    </View>
  );
}

function ModelRail() {
  const gt = useGT();
  const session = useThreadSettingsSession();
  const choices = [
    {
      key: FAVORITES_SECTION_KEY,
      label: gt({ context: "section heading for favorite models" })`Favorites`,
      model: undefined,
    },
    ...session.harnessGroups.map((group) => ({
      key: group.harnessKey,
      label: group.harnessLabel,
      model: group.models[0],
    })),
  ];
  return (
    <View className="w-[58px] items-center">
      <ScrollView
        className="w-full flex-1"
        contentContainerClassName="items-center gap-[4px] pt-[7px] pb-[12px]"
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {choices.map(({ key, label, model }) => {
          const selected = session.rail === key;
          return (
            <Pressable
              key={key}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected }}
              className={cn(
                "size-[46px] items-center justify-center rounded-xl active:opacity-60 android:size-[48px]",
                selected && "bg-grouped-card",
              )}
              onPress={() => session.selectRail(key)}
            >
              {model ? (
                <View style={{ opacity: selected ? 1 : 0.72 }}>
                  {model.harnessBadge?.showBadge ? (
                    <HarnessInstanceIcon
                      harness={model.harnessDriver}
                      iconUrl={model.harnessIconUrl}
                      displayName={model.harnessLabel}
                      accentColor={model.harnessBadge?.accentColor}
                      badgeText={model.harnessBadge.initials}
                      showBadge
                      surfaceClassName={selected ? "border-grouped-card" : "border-screen"}
                      size={24}
                    />
                  ) : (
                    <HarnessIcon
                      harness={model.harnessDriver}
                      iconUrl={model.harnessIconUrl}
                      size={24}
                    />
                  )}
                </View>
              ) : (
                <SymbolView
                  name="star.fill"
                  size={20}
                  tintColorClassName={selected ? "accent-foreground" : "accent-foreground-muted"}
                  type="monochrome"
                />
              )}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const PickerFade = withUniwind(
  function PickerFadeView({ edge, color }: { edge: "top" | "bottom"; color?: string }) {
    if (!color) return null;
    const clear = themeColorWithAlpha(color, 0);
    return (
      <View
        pointerEvents="none"
        className="absolute inset-x-0"
        style={{
          [edge]: 0,
          height: edge === "top" ? 12 : 20,
          experimental_backgroundImage: `linear-gradient(to ${edge}, ${clear}, ${color})`,
        }}
      />
    );
  },
  { color: { fromClassName: "colorClassName", styleProperty: "accentColor" } },
);

function ThreadSettingsMainContent(props: {
  readonly bottomInset: number;
  readonly topInset: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const session = useThreadSettingsSession();
  const refreshHarnessesCommand = useAtomCommand(serverEnvironment.refreshHarnesses, {
    reportFailure: false,
  });
  const refreshHarnessCatalog = createHarnessCatalogRefreshRunner(refreshHarnessesCommand);
  const registry = use(RegistryContext);
  const refreshModelCatalog = useEffectEvent(() => {
    const environmentId = session.environmentId;
    if (!environmentId) return;
    // An older server drops the field and probes every provider.
    const config = registry.get(environmentServerConfigsAtom).get(environmentId);
    if (config?.environment.capabilities.modelCatalogRefresh !== true) return;
    void refreshHarnessesCommand({ environmentId, input: { modelCatalogOnly: true } });
  });
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- asks the server for newly released models when the model list opens
  useEffect(() => {
    refreshModelCatalog();
  }, []);
  const [isRefreshingHarnesses, setIsRefreshingHarnesses] = useState(false);
  const refreshHarnesses = () => {
    if (!session.environmentId || isRefreshingHarnesses) return;
    setIsRefreshingHarnesses(true);
    const environmentId = session.environmentId;
    const workspaceScan = session.workspaceScan;
    void refreshHarnessCatalog(environmentId)
      .then(async (result) => {
        // A project's own models are read per folder, so the machine refresh alone keeps them stale.
        // A failed folder read keeps its previous models and retries, so only the machine result alerts.
        if (result._tag === "Success" && workspaceScan) {
          await refreshHarnessesCommand({
            environmentId,
            input: { ...workspaceScan, fresh: true },
          });
        }
        return result;
      })
      .then((result) => {
        setIsRefreshingHarnesses(false);
        const error = harnessCatalogRefreshError(result, m);
        if (error) Dialog.alert(gt`Could not refresh models`, error);
      });
  };
  const [listLoaded, setListLoaded] = useState(false);
  // Android can drop the first frame of a reduced-motion fade, leaving rows invisible.
  const reducedMotion = useReducedMotion();
  const reduceMotionEnabled = useReduceMotionEnabled();
  const animationsReady = listLoaded && !reducedMotion && !reduceMotionEnabled;
  const catalogItems = buildThreadSettingsCatalogItems(session, m, locale);
  const [height, setHeight] = useState(0);
  const searching = session.searchQuery.trim().length > 0;
  const hasOptions = session.runtimeMode !== undefined || session.displayedDescriptors.length > 0;
  const pinsOptions =
    hasOptions &&
    !searching &&
    height >= Math.max(400, 200 + session.displayedDescriptors.length * 50);
  const showModel = !catalogItems.some(
    (item) => item.kind === "model" && session.isApplied(item.option),
  );
  const listItems =
    searching || pinsOptions || !hasOptions
      ? catalogItems
      : [...catalogItems, { kind: "options", key: "options" } as const];
  const options = (
    <ThreadSettingsOptionsItem animationsReady={animationsReady} showModel={showModel} />
  );
  // Rows recycle without an entering fade: keyed fades remounted every row scrolled into view and
  // showed it half transparent. The list's item layout animation still moves rows on filter changes.
  const renderCatalogItem = (itemProps: LegendListRenderItemProps<ThreadSettingsCatalogItem>) => {
    const item = itemProps.item;
    if (item.kind === "header") {
      const model = item.group?.models[0];
      return (
        <View
          accessibilityRole="header"
          className="flex-row items-center gap-[6px] px-[14px] pt-[5px] pb-[6px]"
        >
          {model ? (
            <HarnessIcon harness={model.harnessDriver} iconUrl={model.harnessIconUrl} size={15} />
          ) : (
            <SymbolView
              name="star.fill"
              size={13}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          )}
          <Text
            className="shrink text-xs font-xcode-semibold text-foreground-muted"
            numberOfLines={1}
          >
            {item.group?.harnessLabel ??
              gt({ context: "section heading for favorite models" })`Favorites`}
          </Text>
        </View>
      );
    }
    if (item.kind === "legacy") {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: item.expanded }}
          className="mx-[8px] mb-[2px] min-h-[46px] justify-center rounded-xl px-[12px] active:opacity-60 android:min-h-[48px]"
          onPress={() => session.toggleHarness(item.key)}
        >
          <Text className="text-[15px] text-foreground-muted">
            {item.expanded
              ? gt({ context: "collapses the list of older models" })`Show less`
              : gt({ context: "expands the list of older models" })`Show more`}
          </Text>
        </Pressable>
      );
    }
    if (item.kind === "provider") {
      return <ThreadSettingsProviderListHeader item={item} />;
    }
    if (item.kind === "model") {
      return <ThreadSettingsModelListRow option={item.option} showHarness={item.showHarness} />;
    }
    if (item.kind === "noModel") return <NoModelRow choice={item.choice} />;
    if (item.kind === "notice") {
      return <Text className="mx-8 mt-2 text-xs text-foreground-muted">{item.text}</Text>;
    }
    if (item.kind === "empty") {
      return (
        <Text className="p-4 text-[15px] text-foreground-muted">
          {searching
            ? gt`No matching models`
            : session.rail === FAVORITES_SECTION_KEY
              ? gt`No favorite models`
              : gt`No available models`}
        </Text>
      );
    }
    return options;
  };

  return (
    <View
      className="flex-1 flex-row bg-screen"
      style={[
        READABLE_WIDTH_STYLE,
        { paddingTop: props.topInset, paddingBottom: props.bottomInset },
      ]}
    >
      <ModelRail />
      <View className="my-2 w-px bg-foreground/[0.08]" />
      <View className="flex-1" onLayout={(event) => setHeight(event.nativeEvent.layout.height)}>
        <View className="flex-1">
          {
            // oxlint-disable-next-line xcode/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling.
            <AnimatedLegendList
              alwaysBounceVertical
              automaticallyAdjustsScrollIndicatorInsets
              key={searching ? "search" : session.rail}
              className="flex-1"
              contentContainerStyle={{ paddingTop: 6, paddingBottom: pinsOptions ? 20 : 16 }}
              contentInsetAdjustmentBehavior="never"
              data={listItems}
              estimatedItemSize={50}
              extraData={animationsReady}
              getItemType={(item) =>
                item.kind === "model" && item.showHarness ? "favoriteModel" : item.kind
              }
              itemLayoutAnimation={THREAD_SETTINGS_CATALOG_LAYOUT_TRANSITION}
              keyExtractor={(item) => item.key}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              maintainVisibleContentPosition={THREAD_SETTINGS_MAINTAIN_VISIBLE_CONTENT_POSITION}
              recycleItems
              refreshControl={
                session.environmentId ? (
                  <RefreshControl refreshing={isRefreshingHarnesses} onRefresh={refreshHarnesses} />
                ) : undefined
              }
              onLoad={() => setListLoaded(true)}
              renderItem={renderCatalogItem}
              showImmediately
              showsVerticalScrollIndicator={false}
            />
          }
          {props.topInset > 0 ? <PickerFade edge="top" colorClassName="accent-screen" /> : null}
          {pinsOptions ? <PickerFade edge="bottom" colorClassName="accent-screen" /> : null}
        </View>
        {pinsOptions ? options : null}
      </View>
    </View>
  );
}

const ThreadSettingsPickerStack = createNativeStackNavigator<{ ThreadSettingsModels: undefined }>();

function ThreadSettingsModelsScreen() {
  const gt = useGT();
  const session = useThreadSettingsSession();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const overlap = useBarOverlap();
  const search: AppBarSearch = {
    value: session.searchQuery,
    onChangeText: session.setSearchQuery,
    placeholder: gt`Find a model`,
    clearAccessibilityLabel: gt`Clear model search`,
    mode: "inline",
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  return (
    <>
      <AppBar
        title=""
        onBack={() => navigation.goBack()}
        search={search}
        hideBarWithBottomSearch
        hideBottomBorder
      />
      <ScreenContent surface="screen" avoidsKeyboard>
        <ThreadSettingsMainContent
          topInset={Math.max(searchToolbarInset ? 12 : 0, overlap)}
          bottomInset={insets.bottom}
        />
      </ScreenContent>
    </>
  );
}

export function ThreadSettingsPickerScreen(props: ThreadSettingsSessionProps) {
  const screenOptions = useSheetStackOptions();
  return (
    <ThreadSettingsSessionProvider {...props}>
      <ThreadSettingsPickerStack.Navigator
        initialRouteName="ThreadSettingsModels"
        screenOptions={screenOptions}
      >
        <ThreadSettingsPickerStack.Screen
          name="ThreadSettingsModels"
          component={ThreadSettingsModelsScreen}
          options={{ headerBackVisible: false, title: "" }}
        />
      </ThreadSettingsPickerStack.Navigator>
    </ThreadSettingsSessionProvider>
  );
}

export function ExistingThreadSettingsRouteScreen({
  route,
}: StaticScreenProps<ExistingThreadSettingsRouteParams>) {
  const m = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  // Reads the same environmentId/threadId params as the Thread route beneath it.
  const { selectedThread, selectedThreadDetailRef, selectedEnvironmentRuntime } =
    useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  // Streamed text would otherwise re-render the whole model picker on every delta.
  const structure = useQuietThreadStructure(selectedThreadDetailRef);
  const reportedModelSelection = useThreadReportedModelSelection(selectedThreadDetailRef);
  const threadKey = scopedThreadKey(route.params.environmentId, route.params.threadId);
  const agentOwner = useAgentThreadOwner(route.params.environmentId, route.params.threadId);
  const acceptsDraftSettings = composerOwnerAcceptsDraftSettings(agentOwner.kind);
  const queuedRunEdit = useQueuedRunEdit(threadKey);
  // A queued edit can end while the sheet is open; the prompt then belongs to the thread's draft.
  const draftKey = activeComposerDraftKey(threadKey, route.params.draftKey, queuedRunEdit);
  const draftSettings = useComposerDraftSettings(draftKey);
  const threadDraftSettings = useComposerDraftSettings(threadKey);
  const prompt = useComposerDraft(draftKey).text;

  if (!selectedThread) {
    return <View className="flex-1 bg-sheet" />;
  }

  const serverConfig = serverConfigForCwd(
    selectedEnvironmentRuntime?.serverConfig ?? null,
    selectedThreadCwd,
  );
  const modelSelection =
    (agentOwner.kind === "canonical" ? undefined : draftSettings.modelSelection) ??
    selectedThread.modelSelection;
  const lockedHarnessInstanceId = threadAllowsHarnessSwitch({
    thread: selectedThread,
    projection: structure?.projection,
  })
    ? undefined
    : modelSelection.instanceId;
  const modelOptions = buildModelOptions(
    serverConfig,
    modelSelection,
    lockedHarnessInstanceId,
    selectedThread.projectId,
  );
  const updateModelSelection = (selection: ModelSelection) => {
    if (!acceptsDraftSettings) return;
    selectThreadModel(route.params, selection, m);
  };

  return (
    <ThreadSettingsPickerScreen
      key={draftKey}
      environmentId={selectedThread.environmentId}
      projectId={selectedThread.projectId}
      cwd={selectedThreadCwd}
      {...(lockedHarnessInstanceId ? { lockedHarnessInstanceId } : {})}
      harnessGroups={groupByHarness(modelOptions)}
      selectedModel={modelSelection}
      prompt={prompt}
      onPromptChange={(text) => setComposerDraftText(draftKey, text)}
      reportedModelSelection={reportedModelSelection}
      onSelectModel={(option) => {
        const selection = withStoredThreadModelOptions(option, selectedThread.modelSelection);
        rememberModelOptions(selection);
        updateModelSelection(selection);
      }}
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={(options) => {
        if (!acceptsDraftSettings) return;
        const selection = { ...modelSelection, options };
        rememberModelOptions(selection);
        updateModelSelection(selection);
      }}
      runtimeMode={
        (agentOwner.kind === "canonical" ? undefined : threadDraftSettings.runtimeMode) ??
        selectedThread.runtimeMode
      }
      onUpdateRuntimeMode={(runtimeMode) => {
        if (acceptsDraftSettings) updateComposerDraftSettings(threadKey, { runtimeMode });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}

export function NewTaskThreadSettingsRouteScreen() {
  const flow = useNewTaskFlow();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();

  return (
    <ThreadSettingsPickerScreen
      environmentId={flow.selectedEnvironmentId}
      projectId={flow.selectedProject?.id ?? null}
      cwd={flow.workspaceCwd}
      harnessGroups={flow.harnessGroups}
      selectedModel={flow.selectedModel}
      prompt={flow.prompt}
      onPromptChange={flow.setPrompt}
      onSelectModel={(option) => flow.setSelectedModelKey(option.key, option.selection.options)}
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={flow.setSelectedModelOptions}
      runtimeMode={flow.runtimeMode}
      onUpdateRuntimeMode={flow.setRuntimeMode}
      onClose={() => navigation.goBack()}
    />
  );
}
