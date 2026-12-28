import {
  resolveHarnessSkillSourceKind,
  type HarnessSkillSourceKind,
} from "@xcode/client-runtime/harnessSkills";
import type {
  IssueSearchEntry,
  ManagedTextResourceSummary,
  EnvironmentId,
  EnvironmentMachineKind,
  PullRequestContextMetadata,
  ScopedThreadRef,
  SkillManagedCatalogSummary,
  ServerHarnessSkill,
  ServerHarnessSlashCommand,
} from "@xcode/contracts";
import type { ComposerTriggerKind } from "@xcode/shared/composerTrigger";
import { formatHarnessSkillDisplayName } from "@xcode/shared/inlineSkills";
import { type M, msg, useMessages } from "gt-react-native";
import { memo } from "react";
import { Pressable, ScrollView, StyleSheet, View, type ViewStyle } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { usePreventHeaderMinimization } from "../../components/ui/useBarInset";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import { HarnessIcon } from "../../components/HarnessIcon";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import type { ModelOption } from "../../lib/modelOptions";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";
import { LegendList } from "@legendapp/list/react-native";

const MAX_LIST_HEIGHT = 180;
// Mounting every row only gets slow well past this; below it, plain rows cost less than a list.
const MAX_PLAIN_ROWS = 50;
const ESTIMATED_ROW_HEIGHT = 42;

export type ComposerCommandItem =
  | {
      readonly id: string;
      readonly type: "pull-request";
      readonly pullRequest: PullRequestContextMetadata;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "path";
      readonly path: string;
      readonly kind: "file" | "directory";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "thread";
      readonly thread: ScopedThreadRef;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "environment";
      readonly environmentId: EnvironmentId;
      readonly machine: EnvironmentMachineKind;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "slash-command";
      readonly command: string;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "harness-slash-command";
      readonly command: ServerHarnessSlashCommand;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "skill";
      readonly skill: ServerHarnessSkill;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "issue";
      readonly issue: IssueSearchEntry;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "managed-text";
      readonly entry: ManagedTextResourceSummary & {
        readonly id: NonNullable<ManagedTextResourceSummary["id"]>;
      };
      readonly collidesWithNative: boolean;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "managed-skill";
      readonly entry: SkillManagedCatalogSummary;
      readonly collidesWithNative: boolean;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "model";
      readonly option: ModelOption;
      readonly label: string;
      readonly description: string;
      readonly modelSearchText: string;
    };

interface ComposerCommandPopoverProps {
  readonly items: ReadonlyArray<ComposerCommandItem>;
  readonly triggerKind: ComposerTriggerKind | null;
  readonly isLoading: boolean;
  readonly error?: string | null;
  /** Re-runs a failed lookup; the draft is untouched. */
  readonly onRetry?: (() => void) | null;
  readonly onSelect: (item: ComposerCommandItem) => void;
}

function PopoverSurface(props: { readonly children: React.ReactNode; readonly style?: ViewStyle }) {
  const baseStyle: ViewStyle = {
    flexShrink: 1,
    borderRadius: 16,
    overflow: "hidden",
    ...props.style,
  };

  return (
    <GlassSurface
      glassEffectStyle="clear"
      tintColorClassName="accent-glass-surface"
      style={baseStyle}
    >
      {props.children}
    </GlassSurface>
  );
}

const SKILL_SOURCE_SYMBOL_BY_KIND: Record<HarnessSkillSourceKind, AppSymbolName> = {
  app: "square.grid.2x2",
  repo: "folder",
  project: "folder",
  personal: "person.crop.circle",
  system: "gearshape",
  other: "cube",
};

function itemIcon(item: ComposerCommandItem, m: M): AppSymbolName | null {
  switch (item.type) {
    case "pull-request":
      return pullRequestStatus(item.pullRequest, m).icon;
    case "slash-command":
    case "harness-slash-command":
      return "terminal";
    case "skill":
      return SKILL_SOURCE_SYMBOL_BY_KIND[resolveHarnessSkillSourceKind(item.skill)];
    case "path":
    case "model":
      return null;
    case "thread":
      return "text.bubble";
    case "issue":
      return "circle.inset.filled";
    case "managed-text":
      return item.entry.kind === "command" ? "terminal" : "text.alignleft";
    case "managed-skill":
      return "wrench.and.screwdriver";
    case "environment":
      return ENVIRONMENT_MACHINE_SYMBOLS[item.machine];
  }
}

function groupLabel(
  triggerKind: ComposerTriggerKind | null,
  items: ReadonlyArray<ComposerCommandItem>,
  resolve: MessageResolver,
): string | null {
  switch (triggerKind) {
    case "pull-request":
      return resolve(msg("Pull requests"));
    case "issue":
      return resolve(msg("Issues"));
    case "slash-command":
      return resolve(msg("Commands"));
    case "skill":
      return resolve(msg("Skills"));
    case "path":
      return items.every((item) => item.type === "path")
        ? resolve(msg("Files"))
        : resolve(msg("Mentions"));
    default:
      return null;
  }
}

function emptyText(
  triggerKind: ComposerTriggerKind | null,
  isLoading: boolean,
  resolve: MessageResolver,
): string {
  if (isLoading) {
    return triggerKind === "path" ? resolve(msg("Searching files…")) : resolve(msg("Loading…"));
  }
  switch (triggerKind) {
    case "pull-request":
      return resolve(msg("No matching pull requests."));
    case "issue":
      return resolve(msg("Type after #issue: to search issues."));
    case "path":
      return resolve(msg("No matching mentions."));
    case "skill":
      return resolve(msg("No skills found."));
    case "slash-command":
      return resolve(msg("No matching commands."));
    default:
      return resolve(msg("No results."));
  }
}

const CommandRow = memo(function CommandRow(props: {
  readonly item: ComposerCommandItem;
  readonly onPress: () => void;
  readonly isLast: boolean;
  readonly isSlashSkill: boolean;
}) {
  const m = useMessages();
  const iconName = itemIcon(props.item, m);

  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="flex-row items-center gap-2.5 border-border px-3.5 py-2.5 active:opacity-60"
      style={{ borderBottomWidth: props.isLast ? 0 : StyleSheet.hairlineWidth }}
    >
      {props.item.type === "path" ? (
        <PierreEntryIcon path={props.item.path} kind={props.item.kind} size={16} />
      ) : props.item.type === "model" ? (
        <HarnessIcon
          iconUrl={props.item.option.harnessIconUrl}
          harness={props.item.option.harnessDriver}
          size={16}
        />
      ) : iconName ? (
        <SymbolView
          name={iconName}
          size={14}
          tintColorClassName={
            props.item.type === "pull-request"
              ? pullRequestStatus(props.item.pullRequest, m).tint
              : "accent-icon-subtle"
          }
          type="monochrome"
        />
      ) : null}
      <Text
        className={cn(
          "shrink-0 text-base font-xcode-medium text-foreground",
          props.item.type === "thread" && "max-w-[45%]",
        )}
        numberOfLines={1}
      >
        {props.isSlashSkill && props.item.type === "skill" ? (
          <>
            <Text className="text-foreground-muted">skill:</Text>
            {formatHarnessSkillDisplayName(props.item.skill)}
          </>
        ) : (
          props.item.label
        )}
      </Text>
      {props.item.description ? (
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {props.item.description}
        </Text>
      ) : null}
      {props.item.type === "managed-text" || props.item.type === "managed-skill" ? (
        <Text
          className={
            props.item.collidesWithNative
              ? "shrink-0 text-2xs font-xcode-medium text-warning"
              : "shrink-0 text-2xs text-foreground-muted"
          }
          numberOfLines={1}
        >
          {props.item.type === "managed-skill"
            ? m(msg("Managed"))
            : props.item.entry.kind === "command"
              ? m(msg("Managed"))
              : m(msg("Snippet"))}
          {props.item.collidesWithNative ? m(msg(" · same name as harness")) : ""}
        </Text>
      ) : null}
    </Pressable>
  );
});

export const ComposerCommandPopover = memo(function ComposerCommandPopover(
  props: ComposerCommandPopoverProps,
) {
  const m = useMessages();
  // UIKit can treat the results as the screen's main scroll view and resize the menu mid-swipe.
  usePreventHeaderMinimization();
  const label = groupLabel(props.triggerKind, props.items, m);
  const renderRow = ({ item, index }: { item: ComposerCommandItem; index: number }) => (
    <CommandRow
      key={item.id}
      item={item}
      onPress={() => props.onSelect(item)}
      isLast={index === props.items.length - 1}
      isSlashSkill={props.triggerKind === "slash-command" && item.type === "skill"}
    />
  );

  return (
    <PopoverSurface>
      {label ? (
        <View className="px-3.5 pt-2.5 pb-1">
          <Text className="text-3xs font-xcode-bold tracking-[0.8px] text-foreground-muted">
            {label.toUpperCase()}
          </Text>
        </View>
      ) : null}
      {props.items.length > 0 && props.error ? (
        <View className="px-3.5 pb-1">
          <Text className="text-xs text-foreground-tertiary">{props.error}</Text>
        </View>
      ) : null}
      {props.items.length > MAX_PLAIN_ROWS ? (
        // oxlint-disable-next-line xcode/require-registered-list-scroll -- Floats above the composer, outside the screen's own scroll view.
        <LegendList
          data={props.items}
          keyExtractor={(item) => item.id}
          renderItem={renderRow}
          extraData={renderRow}
          estimatedItemSize={ESTIMATED_ROW_HEIGHT}
          estimatedListSize={{ height: MAX_LIST_HEIGHT, width: 0 }}
          showImmediately
          recycleItems={false}
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
          style={{ height: MAX_LIST_HEIGHT, flexGrow: 0, flexShrink: 1 }}
        />
      ) : props.items.length > 0 ? (
        <ScrollView
          style={{ maxHeight: MAX_LIST_HEIGHT }}
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
        >
          {props.items.map((item, index) => renderRow({ item, index }))}
        </ScrollView>
      ) : (
        <View className="px-3.5 py-2.5">
          <Text className="text-xs text-foreground-tertiary">
            {props.error ?? emptyText(props.triggerKind, props.isLoading, m)}
          </Text>
        </View>
      )}
      {props.error && props.onRetry ? (
        <Pressable
          accessibilityRole="button"
          className="px-3.5 pb-2.5"
          hitSlop={8}
          onPress={props.onRetry}
        >
          <Text className="text-xs font-xcode-medium text-primary">{m(msg("Try again"))}</Text>
        </Pressable>
      ) : null}
    </PopoverSurface>
  );
});
