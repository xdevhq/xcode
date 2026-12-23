import { scopeProjectRef, scopeThreadRef } from "@xcode/client-runtime/environment";
import {
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@xcode/client-runtime/state/harness-instance-display";
import { resolveSubagentMetadata } from "@xcode/client-runtime/state/subagent-display";
import { formatSubagentEffort } from "@xcode/client-runtime/state/thread-execution";
import type {
  EnvironmentId,
  OrchestrationProjectShell,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ProjectId,
  HarnessInstanceId,
  ServerConfig,
} from "@xcode/contracts";
import { msg, T, useMessages, Var } from "gt-react-native";
import type { ComponentProps, ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { HarnessIcon, HarnessInstanceIcon } from "../../components/HarnessIcon";
import { cn } from "../../lib/cn";
import { useEnvironmentServerConfig, useProject, useQuietThreadShell } from "../../state/entities";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveSubagentRowPresentation, subagentEffortText } from "./threadAgentsPresentation";

type SubagentRowSubagent = Pick<
  OrchestrationV2Subagent,
  | "threadId"
  | "childThreadId"
  | "model"
  | "modelSelection"
  | "harnessInstanceId"
  | "title"
  | "prompt"
  | "status"
  | "progress"
  | "result"
  | "remoteChild"
> & {
  readonly driver?: OrchestrationV2Subagent["driver"] | undefined;
};

export function SubagentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
  readonly elapsed: ReactNode;
  /** The task runs in a linked environment this app is connected to. */
  readonly canOpenRemote?: boolean;
}) {
  const messages = useMessages();
  const presentation = resolveSubagentRowPresentation(
    props.subagent,
    props.canOpenRemote,
    messages,
  );
  const detail = presentation.detail;
  return (
    <View className="flex-row gap-3">
      <View className="h-5 justify-center">
        <SubagentStatusDot tone={presentation.tone} placement="sheet" />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="min-h-5 flex-row items-center gap-2">
          <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
            <Text
              numberOfLines={1}
              className="min-w-0 shrink font-xcode-medium text-sm text-foreground"
            >
              {presentation.title}
            </Text>
            <Text
              accessibilityElementsHidden
              importantForAccessibility="no"
              className="shrink-0 text-xs text-foreground-muted"
            >
              ·
            </Text>
            <Text
              className={cn(
                "shrink-0 text-xs font-xcode-medium",
                SUBAGENT_TONE_TEXT_CLASS[presentation.tone],
              )}
            >
              {presentation.statusLabel}
            </Text>
            {presentation.runsOn !== null ? (
              <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
                <T>
                  on <Var>{presentation.runsOn}</Var>
                </T>
              </Text>
            ) : null}
          </View>
          {props.elapsed}
          {presentation.canOpenThread ? (
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
          ) : null}
        </View>
        <SubagentMetadata environmentId={props.environmentId} subagent={props.subagent} />
        {detail ? (
          <Text
            numberOfLines={3}
            className={cn(
              "text-xs text-foreground-muted",
              presentation.tone === "failed" && SUBAGENT_TONE_TEXT_CLASS.failed,
            )}
          >
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function SubagentMetadata(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
}) {
  return (
    <View className="min-w-0 flex-row items-center gap-1.5">
      <SubagentMetadataSegments {...props} />
    </View>
  );
}

export interface SubagentHarnessLookup {
  readonly byInstanceId: ReadonlyMap<
    HarnessInstanceId,
    {
      readonly harness: ReturnType<typeof normalizeServerHarnesses>[number];
      readonly showBadge: boolean;
    }
  >;
}

function normalizeServerHarnesses(config: ServerConfig | null | undefined) {
  return (config?.harnesses ?? []).map((candidate) => {
    const rawConfig = config?.settings.harnessInstances[candidate.instanceId]?.config;
    const instanceConfig =
      rawConfig !== null && typeof rawConfig === "object"
        ? (rawConfig as Readonly<Record<string, unknown>>)
        : null;
    const agentId = instanceConfig?.source === "local" ? undefined : instanceConfig?.agentId;
    return {
      ...candidate,
      driverKind: candidate.driver,
      accentColor: normalizeHarnessAccentColor(candidate.accentColor),
      acpRegistryAgentId: typeof agentId === "string" ? agentId.trim() || undefined : undefined,
    };
  });
}

/** Precomputes normalized harness entries and instance badge flags once per server config. */
export function buildSubagentHarnessLookup(
  config: ServerConfig | null | undefined,
): SubagentHarnessLookup {
  const harnesses = normalizeServerHarnesses(config);
  const byInstanceId = new Map<
    HarnessInstanceId,
    { readonly harness: (typeof harnesses)[number]; readonly showBadge: boolean }
  >();
  for (const harness of harnesses) {
    byInstanceId.set(harness.instanceId, {
      harness,
      showBadge: shouldShowInstanceBadge(harness, harnesses),
    });
  }
  return { byInstanceId };
}

export function resolveSubagentHarnessFromLookup(
  lookup: SubagentHarnessLookup,
  subagent: Pick<SubagentRowSubagent, "harnessInstanceId" | "remoteChild" | "driver">,
) {
  const entry = lookup.byInstanceId.get(subagent.harnessInstanceId);
  return {
    harness: entry?.harness,
    showBadge: entry?.showBadge ?? false,
    driver:
      entry?.harness.driver ?? (subagent.remoteChild === undefined ? subagent.driver : undefined),
  };
}

/**
 * The harness instance a subagent runs on. A task in a linked environment runs a harness
 * instance of that environment, and its own driver is only a "remote" label.
 */
export function useSubagentHarness(
  environmentId: EnvironmentId,
  subagent: Pick<SubagentRowSubagent, "harnessInstanceId" | "remoteChild" | "driver">,
) {
  const config = useEnvironmentServerConfig(subagent.remoteChild?.environmentId ?? environmentId);
  const harnesses = normalizeServerHarnesses(config);
  const harness = harnesses.find(
    (candidate) => candidate.instanceId === subagent.harnessInstanceId,
  );
  return {
    harness,
    showBadge: harness !== undefined && shouldShowInstanceBadge(harness, harnesses),
    driver: harness?.driver ?? (subagent.remoteChild === undefined ? subagent.driver : undefined),
  };
}

export type SubagentHarness = ReturnType<typeof useSubagentHarness>;

export function SubagentHarnessMark(props: {
  readonly harness: SubagentHarness;
  readonly size: number;
}) {
  const { harness, showBadge, driver } = props.harness;
  return showBadge && harness ? (
    <HarnessInstanceIcon
      harness={harness.driver}
      iconUrl={harness.iconUrl}
      size={props.size}
      displayName={resolveHarnessInstanceDisplayName(harness)}
      accentColor={harness.accentColor}
      showBadge
    />
  ) : driver === undefined ? (
    <SymbolView name="robot" size={props.size - 1} tintColorClassName="accent-icon-muted" />
  ) : (
    <HarnessIcon harness={driver} iconUrl={harness?.iconUrl} size={props.size} />
  );
}

/** The provider's icon, then its name and the given labels as one truncating line. */
export function SubagentHarnessSegment(props: {
  readonly harness: SubagentHarness;
  readonly labels: ReadonlyArray<string>;
}) {
  const { harness } = props.harness;
  const name = harness ? resolveHarnessInstanceDisplayName(harness) : null;
  return (
    <View className="min-w-0 shrink flex-row items-center gap-1.5">
      <SubagentHarnessMark harness={props.harness} size={12} />
      <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
        {[...(name === null ? [] : [name]), ...props.labels].join(" · ")}
      </Text>
    </View>
  );
}

export interface HoistedSubagentMetadataContext {
  readonly harnessLookup: SubagentHarnessLookup;
  readonly parentShell: OrchestrationV2ThreadShell | null;
  readonly childShell: OrchestrationV2ThreadShell | null;
  readonly projectsById: ReadonlyMap<ProjectId, OrchestrationProjectShell>;
}

/** Provider, model and workspace, as segments of a metadata line the caller lays out. */
export function SubagentMetadataSegments(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
  readonly hoisted?: HoistedSubagentMetadataContext;
}) {
  const { hoisted, subagent } = props;
  if (hoisted === undefined) return <SubscribedSubagentMetadataSegments {...props} />;
  const shells = {
    parent: hoisted.parentShell ?? undefined,
    child: hoisted.childShell ?? undefined,
    parentProject: hoisted.parentShell
      ? (hoisted.projectsById.get(hoisted.parentShell.projectId) ?? null)
      : null,
    childProject: hoisted.childShell
      ? (hoisted.projectsById.get(hoisted.childShell.projectId) ?? null)
      : null,
  };
  // A linked environment's task runs a harness of that environment, outside the screen's lookup.
  return subagent.remoteChild === undefined ? (
    <ResolvedSubagentMetadataSegments
      subagent={subagent}
      subagentHarness={resolveSubagentHarnessFromLookup(hoisted.harnessLookup, subagent)}
      {...shells}
    />
  ) : (
    <RemoteSubagentMetadataSegments
      environmentId={props.environmentId}
      subagent={subagent}
      {...shells}
    />
  );
}

function RemoteSubagentMetadataSegments(
  props: Omit<ComponentProps<typeof ResolvedSubagentMetadataSegments>, "subagentHarness"> & {
    readonly environmentId: EnvironmentId;
  },
) {
  const { environmentId, ...rest } = props;
  return (
    <ResolvedSubagentMetadataSegments
      {...rest}
      subagentHarness={useSubagentHarness(environmentId, props.subagent)}
    />
  );
}

function SubscribedSubagentMetadataSegments(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
}) {
  const { environmentId, subagent } = props;
  const subagentHarness = useSubagentHarness(environmentId, subagent);
  const parent = useQuietThreadShell(scopeThreadRef(environmentId, subagent.threadId))?.source;
  const child = useQuietThreadShell(
    subagent.childThreadId === null ? null : scopeThreadRef(environmentId, subagent.childThreadId),
  )?.source;
  const parentProject = useProject(
    parent ? scopeProjectRef(environmentId, parent.projectId) : null,
  );
  const childProject = useProject(child ? scopeProjectRef(environmentId, child.projectId) : null);
  return (
    <ResolvedSubagentMetadataSegments
      subagent={subagent}
      subagentHarness={subagentHarness}
      parent={parent}
      child={child}
      parentProject={parentProject}
      childProject={childProject}
    />
  );
}

function ResolvedSubagentMetadataSegments(props: {
  readonly subagent: SubagentRowSubagent;
  readonly subagentHarness: SubagentHarness;
  readonly parent: OrchestrationV2ThreadShell | undefined;
  readonly child: OrchestrationV2ThreadShell | undefined;
  readonly parentProject: OrchestrationProjectShell | null;
  readonly childProject: OrchestrationProjectShell | null;
}) {
  const { subagent, subagentHarness, parent, child, parentProject, childProject } = props;
  const messages = useMessages();
  const { harness } = subagentHarness;
  const selection = subagent.modelSelection;
  const { modelLabel, modelSlug, workspace } = resolveSubagentMetadata(
    {
      model: subagent.model,
      modelSelection: selection,
      harness,
      parentThread: parent,
      childThread: child,
      parentProject,
      childProject,
    },
    messages,
  );
  const branchLabel = messages(msg({ context: "field label" })`Branch`);
  const effort = formatSubagentEffort({ modelSlug, modelSelection: selection, harness });
  return (
    <>
      <SubagentHarnessSegment
        harness={subagentHarness}
        labels={[modelLabel, effort ?? subagentEffortText(subagent, messages)]}
      />
      {workspace.map(({ label, value }) => (
        // Preserve the label against flattening without making it a separate accessibility stop.
        <View
          key={label}
          collapsable={false}
          accessibilityLabel={`${label}: ${value}`}
          className="min-w-0 shrink flex-row items-center gap-1.5"
        >
          <Text className="text-xs text-foreground-muted">·</Text>
          <SymbolView
            name={label === branchLabel ? "arrow.triangle.branch" : "folder"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
          <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
            {value}
          </Text>
        </View>
      ))}
    </>
  );
}
