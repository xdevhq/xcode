import type { ModelSelection, HarnessDriverKind } from "@xcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@xcode/client-runtime/model-traits";
import type { ModelOption } from "../lib/modelOptions";
import { resolveHarnessOptionDescriptors } from "../lib/harnessOptions";
import { AppText as Text } from "./ui/AppText";
import { ComposerInlineControl } from "./ComposerToolbar";
import { HarnessIcon, HarnessInstanceIcon, harnessInstanceNameLabel } from "./HarnessIcon";

/** The model, provider instance and reasoning summary the composer's model button shows. */
export function useComposerModelDisplay(props: {
  readonly modelOption: ModelOption | null;
  readonly selection: ModelSelection | null;
  readonly harness: HarnessDriverKind | undefined;
  readonly reportedSelection?: ModelSelection | null | undefined;
  readonly prompt: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const descriptors = resolveHarnessOptionDescriptors({
    capabilities: props.modelOption?.capabilities,
    selections: props.selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const summary = props.harness
    ? buildTraitsTriggerDisplay(
        {
          descriptors,
          primarySelectDescriptorId: promptTraits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: promptTraits.ultrathinkPromptControlled,
          modelSelection: props.selection,
          reportedModelSelection: props.reportedSelection,
        },
        m,
      ).label
    : "";
  const badge = props.modelOption?.harnessBadge;
  const label = props.modelOption?.label ?? props.selection?.model ?? gt`Choose model`;
  const harnessNameLabel = badge
    ? harnessInstanceNameLabel({
        harness: props.modelOption?.harnessDriver,
        iconUrl: props.modelOption?.harnessIconUrl,
        displayName: badge.displayName,
        showBadge: badge.showBadge,
      })
    : null;
  const shortLabel = props.modelOption?.shortName ?? label;
  return { summary, badge, label, harnessNameLabel, shortLabel };
}

export function ComposerModelControl(props: {
  readonly modelOption: ModelOption | null;
  readonly selection: ModelSelection | null;
  readonly harness: HarnessDriverKind | undefined;
  readonly reportedSelection?: ModelSelection | null | undefined;
  readonly prompt: string;
  readonly surfaceColor: string;
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly iconOnly?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { summary, badge, label, harnessNameLabel, shortLabel } = useComposerModelDisplay(props);
  return (
    <ComposerInlineControl
      accessibilityLabel={[
        gt`Model and reasoning settings`,
        label,
        badge?.showBadge ? badge.displayName : null,
        summary,
      ]
        .filter(Boolean)
        .join(", ")}
      size={props.size}
      disabled={props.disabled}
      emphasized
      renderIcon={(size) =>
        badge?.showBadge ? (
          <HarnessInstanceIcon
            iconUrl={props.modelOption?.harnessIconUrl}
            harness={props.modelOption?.harnessDriver}
            displayName={badge.displayName}
            accentColor={badge.accentColor}
            badgeText={badge.initials}
            showBadge
            surfaceColor={props.surfaceColor}
            size={size}
          />
        ) : (
          <HarnessIcon
            iconUrl={props.modelOption?.harnessIconUrl}
            harness={props.modelOption?.harnessDriver}
            size={size}
          />
        )
      }
      label={harnessNameLabel ?? shortLabel}
      labelEllipsizeMode={harnessNameLabel ? "middle" : undefined}
      iconOnly={props.iconOnly}
      suffixWidth={harnessNameLabel ? 96 : undefined}
      suffix={
        harnessNameLabel ? (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {shortLabel}
            {summary ? ` · ${summary}` : ""}
          </Text>
        ) : summary ? (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {summary}
          </Text>
        ) : undefined
      }
      maxWidth="100%"
      onPress={props.onPress}
    />
  );
}
