import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  buildHistoryGraph,
  disconnectSourceControlHistoryEntry,
  type HistoryGraphRow,
  sourceControlFailureMessage,
  sourceControlHistoryAtom,
  type SourceControlRepositoryTarget,
} from "@xcode/client-runtime/state/source-control-workspace";
import type { GitHistoryResult } from "@xcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { type ReactElement, useContext, useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Circle, Line, Svg } from "react-native-svg";

import { RelativeTime } from "../../../components/RelativeTime";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { sourceControlWorkspaceEnvironment } from "../../../state/sourceControlWorkspace";
import { environmentConnectedAtom } from "../../../state/use-remote-environment-registry";
import { GitCommitDiff } from "./GitCommitDiff";

const LANE_WIDTH = 10;
const ROW_HEIGHT = 56;
const MAX_LANES = 6;
const LANE_COLORS = ["#3b82f6", "#a855f7", "#ec4899", "#f97316", "#22c55e", "#14b8a6"];
const laneColor = (lane: number) => LANE_COLORS[lane % LANE_COLORS.length]!;

type Commit = GitHistoryResult["commits"][number];

export function GitHistoryView(props: {
  readonly target: SourceControlRepositoryTarget;
  readonly header: ReactElement;
}) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const registry = useContext(RegistryContext);
  const { environmentId, rootPath } = props.target;
  const connected = useAtomValue(environmentConnectedAtom(environmentId));
  const entry = useAtomValue(sourceControlHistoryAtom(props.target));
  const [selectedSha, setSelectedSha] = useState<string | null>(null);

  // Reconnecting starts a new chain even when HEAD did not move: refs, tags and remotes
  // the history includes may have changed while the connection was down.
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- loads or disconnects the shared history atom as the connection changes
  useEffect(() => {
    const target = { environmentId, rootPath };
    if (connected) void sourceControlWorkspaceEnvironment.loadHistory(registry, target, "reset");
    else disconnectSourceControlHistoryEntry(registry, target);
  }, [connected, environmentId, registry, rootPath]);

  const load = (mode: "reset" | "more") =>
    void sourceControlWorkspaceEnvironment.loadHistory(registry, props.target, mode);
  const history = entry?.history ?? null;
  const commits = history?.commits ?? [];
  const graph = buildHistoryGraph(commits);
  const lanes = Math.min(graph.laneCount, MAX_LANES);

  const footer =
    history === null || history.loading ? (
      <FooterText>{gt`Loading history…`}</FooterText>
    ) : history.stale ? (
      <View className="items-center gap-3 p-4">
        <FooterText>
          {entry?.failure
            ? sourceControlFailureMessage(entry.failure, messages)
            : gt`History changed while it was loading.`}
        </FooterText>
        <Button label={gt`Reload`} size="compact" onPress={() => load("reset")} />
      </View>
    ) : commits.length === 0 ? (
      <FooterText>{gt`No commits yet.`}</FooterText>
    ) : commits.length >= 500 ? (
      <FooterText>{gt`Showing the latest 500 commits.`}</FooterText>
    ) : null;

  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      data={commits}
      keyExtractor={(commit) => commit.sha}
      extraData={`${selectedSha}:${lanes}`}
      estimatedItemSize={ROW_HEIGHT}
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) }}
      ListHeaderComponent={props.header}
      ListFooterComponent={footer}
      onEndReachedThreshold={0.5}
      onEndReached={() => load("more")}
      renderItem={({ item, index }) => (
        <HistoryRow
          commit={item}
          graphRow={graph.rows[index]}
          lanes={lanes}
          target={props.target}
          expanded={selectedSha === item.sha}
          onPress={() => setSelectedSha((current) => (current === item.sha ? null : item.sha))}
        />
      )}
    />
  );
}

function FooterText(props: { readonly children: string }) {
  return (
    <Text className="px-4 py-3 text-center text-xs text-foreground-muted">{props.children}</Text>
  );
}

function HistoryRow(props: {
  readonly commit: Commit;
  readonly graphRow: HistoryGraphRow | undefined;
  readonly lanes: number;
  readonly target: SourceControlRepositoryTarget;
  readonly expanded: boolean;
  readonly onPress: () => void;
}) {
  const { commit } = props;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${commit.subject}, ${commit.author}`}
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onPress}
        className="flex-row items-center gap-2 pl-3 pr-4 active:opacity-60"
        style={{ height: ROW_HEIGHT }}
      >
        {props.graphRow ? <GraphCell row={props.graphRow} lanes={props.lanes} /> : null}
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm" numberOfLines={1}>
            {commit.subject}
          </Text>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {commit.author} · <RelativeTime timestamp={commit.authoredAt} />
          </Text>
        </View>
        <Text className="font-mono text-xs text-foreground-muted">{commit.sha.slice(0, 7)}</Text>
      </Pressable>
      {props.expanded ? <GitCommitDiff target={props.target} commitSha={commit.sha} /> : null}
    </View>
  );
}

function GraphCell(props: { readonly row: HistoryGraphRow; readonly lanes: number }) {
  const width = Math.max(props.lanes, 1) * LANE_WIDTH + 6;
  const x = (lane: number) => Math.min(lane, MAX_LANES - 1) * LANE_WIDTH + 8;
  const middle = ROW_HEIGHT / 2;
  const node = x(props.row.lane);
  return (
    <Svg width={width} height={ROW_HEIGHT} accessibilityElementsHidden>
      {props.row.segments.map((segment) => (
        <Line
          key={`${segment.from ?? "n"}-${segment.to ?? "n"}`}
          x1={segment.from === null ? node : x(segment.from)}
          y1={segment.from === null ? middle : 0}
          x2={segment.to === null ? node : x(segment.to)}
          y2={segment.to === null ? middle : ROW_HEIGHT}
          stroke={laneColor(segment.from ?? segment.to ?? props.row.lane)}
          strokeWidth={1.5}
          strokeLinecap="round"
        />
      ))}
      <Circle cx={node} cy={middle} r={3.5} fill={laneColor(props.row.lane)} />
    </Svg>
  );
}
