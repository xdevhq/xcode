import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@xcode/client-runtime/environment";
import {
  resolveHandoffEndpoints,
  resolveModelSwitchChange,
  type HandoffEndpoints,
} from "@xcode/client-runtime/handoff";
import { resolveModelShortName } from "@xcode/client-runtime/harness-clients";
import {
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@xcode/client-runtime/state/harness-instance-display";
import { resolveEnvironmentMachineKind } from "@xcode/contracts";
import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationV2ModelSwitch,
  OrchestrationV2ProjectedTurnItem,
  HarnessInstanceId,
  ServerHarness,
} from "@xcode/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, View, type ColorValue } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { HarnessIcon, HarnessInstanceIcon } from "../../components/HarnessIcon";
import { environmentThreadDetails } from "../../state/threads";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { ThreadContextDivider } from "./thread-context-divider";

type HandoffHarness = ServerHarness & {
  readonly driverKind: ServerHarness["driver"];
  readonly acpRegistryAgentId: string | undefined;
};

function handoffEndpointsAtom(
  environmentId: EnvironmentId,
  { item, sourceThreadId }: OrchestrationV2ProjectedTurnItem,
) {
  let previous: ReturnType<typeof resolveHandoffEndpoints> | null = null;
  const ref = scopeThreadRef(environmentId, sourceThreadId);
  return Atom.make((get) => {
    if (item.type !== "handoff") return null;
    const projection = get(environmentThreadDetails.threadAtom(ref))?.projection;
    const next = resolveHandoffEndpoints(item, projection?.runs ?? []);
    // Run activity changes frequently; only endpoint changes affect this row.
    if (JSON.stringify(next) !== JSON.stringify(previous)) previous = next;
    return previous;
  });
}

/**
 * Where a thread that moved from another machine picks up; what is above it happened there.
 * Drawn as a context handoff is, with the two machines in place of the two models.
 */
export function ThreadMovedDivider(props: {
  fromEnvironmentId: EnvironmentId | undefined;
  toEnvironmentId: EnvironmentId;
  iconColor: ColorValue;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const find = (id: EnvironmentId | undefined) =>
    environments.find((environment) => environment.environmentId === id);
  const from = find(props.fromEnvironmentId);
  const to = find(props.toEnvironmentId);
  const endpoint = (environment: NonNullable<typeof from>) => (
    <View className="max-w-full flex-row items-center gap-1.5">
      <EnvironmentMachineSymbol
        kind={resolveEnvironmentMachineKind(environment.serverConfig)}
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
      <Text numberOfLines={1} className="shrink font-xcode-medium text-xs text-foreground-muted">
        {environment.label}
      </Text>
    </View>
  );
  const arrives = to !== undefined && to.environmentId !== from?.environmentId ? to : null;
  return (
    // Imported messages above have no footer row, so the divider brings its own space.
    <View className="mt-3">
      <ThreadContextDivider
        icon="arrow.up.right"
        iconColor={props.iconColor}
        label={
          from !== undefined && arrives === null ? gt("Thread moved from") : gt("Thread moved")
        }
      >
        <View className="flex-row flex-wrap items-center justify-center gap-1.5">
          {from === undefined ? (
            <Text className="text-xs text-foreground-muted">{gt("from another machine")}</Text>
          ) : (
            endpoint(from)
          )}
          {arrives !== null ? (
            <>
              <SymbolView name="arrow.right" size={12} tintColor={props.iconColor} />
              {endpoint(arrives)}
            </>
          ) : null}
        </View>
      </ThreadContextDivider>
    </View>
  );
}

/** A same-harness model or effort change. Shows only what changed. */
export function ThreadModelSwitchDivider(props: {
  environmentId: EnvironmentId;
  modelSwitch: OrchestrationV2ModelSwitch;
  iconColor: ColorValue;
}) {
  const harnesses = useAtomValue(serverEnvironment.harnessesValueAtom(props.environmentId)) ?? [];
  const change = resolveModelSwitchChange(props.modelSwitch, harnesses);
  if (change === null) return null;
  const describe = (selection: ModelSelection, effort: string | undefined) => {
    const harness = harnesses.find((candidate) => candidate.instanceId === selection.instanceId);
    const model = harness?.models.find((candidate) => candidate.slug === selection.model);
    const modelName =
      (model ? resolveModelShortName(model, harness?.driver) : undefined) ??
      model?.name ??
      selection.model;
    return [change.modelChanged ? modelName : null, effort].filter(Boolean).join(" ");
  };
  const { from, to } = props.modelSwitch;
  return (
    <ThreadContextDivider
      label={`${describe(from, change.effort?.from)} → ${describe(to, change.effort?.to)}`}
      iconColor={props.iconColor}
    />
  );
}

export function ThreadHandoffRow(props: {
  environmentId: EnvironmentId;
  projectedItem: OrchestrationV2ProjectedTurnItem;
  iconColor: ColorValue;
  surfaceColor: string;
}) {
  const gt = useGT();
  const { item } = props.projectedItem;
  const endpointsAtom = useMemo(
    () => handoffEndpointsAtom(props.environmentId, props.projectedItem),
    [props.environmentId, props.projectedItem],
  );
  const endpoints = useAtomValue(endpointsAtom);
  if (item.type !== "handoff" || endpoints === null) return null;
  const color = item.status === "failed" ? "#e11d48" : props.iconColor;
  return (
    <ThreadHandoffDivider
      environmentId={props.environmentId}
      endpoints={endpoints}
      iconColor={color}
      surfaceColor={props.surfaceColor}
      label={gt("Context handoff")}
      failed={item.status === "failed"}
    />
  );
}

export function ThreadHandoffDivider(props: {
  environmentId: EnvironmentId;
  endpoints: HandoffEndpoints;
  iconColor: ColorValue;
  surfaceColor: string;
  label: string;
  failed?: boolean;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const { endpoints } = props;
  const endpointProps = {
    harnesses: (config?.harnesses ?? []).map((harness) => {
      const rawConfig = config?.settings.harnessInstances[harness.instanceId]?.config;
      const instanceConfig =
        rawConfig !== null && typeof rawConfig === "object"
          ? (rawConfig as Readonly<Record<string, unknown>>)
          : null;
      const agentId = instanceConfig?.source === "local" ? undefined : instanceConfig?.agentId;
      return {
        ...harness,
        driverKind: harness.driver,
        accentColor: normalizeHarnessAccentColor(harness.accentColor),
        acpRegistryAgentId: typeof agentId === "string" ? agentId.trim() || undefined : undefined,
      };
    }),
    surfaceColor: props.surfaceColor,
  };
  return (
    <ThreadContextDivider
      label={props.label}
      icon="arrow.left.arrow.right"
      iconColor={props.iconColor}
      failed={props.failed}
    >
      <View className="flex-row flex-wrap items-center justify-center gap-1.5">
        {endpoints.from.map((endpoint, index) => (
          <View
            key={`${endpoint.instanceId}:${endpoint.model ?? ""}`}
            className="max-w-full flex-row items-center"
          >
            <HandoffEndpoint {...endpoint} {...endpointProps} />
            {index < endpoints.from.length - 1 ? (
              <Text accessible={false} className="text-xs text-foreground-muted">
                ,
              </Text>
            ) : null}
          </View>
        ))}
        {endpoints.from.length > 0 ? (
          <SymbolView name="arrow.right" size={12} tintColor={props.iconColor} />
        ) : null}
        <HandoffEndpoint {...endpoints.to} {...endpointProps} />
      </View>
    </ThreadContextDivider>
  );
}

function HandoffEndpoint(props: {
  instanceId: HarnessInstanceId;
  model?: string | undefined;
  harnesses: ReadonlyArray<HandoffHarness>;
  surfaceColor: string;
}) {
  const gt = useGT();
  const harness = props.harnesses.find((candidate) => candidate.instanceId === props.instanceId);
  const model = harness?.models.find((candidate) => candidate.slug === props.model);
  const label =
    (model ? resolveModelShortName(model, harness?.driver) : undefined) ??
    model?.name ??
    props.model ??
    (harness ? resolveHarnessInstanceDisplayName(harness) : props.instanceId);
  const showBadge = harness !== undefined && shouldShowInstanceBadge(harness, props.harnesses);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={gt("Show harness account")}
      className="min-h-6 max-w-full flex-row items-center justify-center gap-1.5"
      hitSlop={{ top: 8, bottom: 8 }}
      onPress={() =>
        Dialog.alert(label, harness ? resolveHarnessInstanceDisplayName(harness) : props.instanceId)
      }
    >
      {showBadge && harness !== undefined ? (
        <HarnessInstanceIcon
          harness={harness.driver}
          iconUrl={harness.iconUrl}
          size={14}
          displayName={resolveHarnessInstanceDisplayName(harness)}
          accentColor={harness.accentColor}
          showBadge
          surfaceColor={props.surfaceColor}
        />
      ) : (
        <HarnessIcon
          harness={harness?.driver ?? props.instanceId}
          iconUrl={harness?.iconUrl}
          size={12}
        />
      )}
      <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
        {label}
      </Text>
    </Pressable>
  );
}
