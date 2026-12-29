import type { SourceControlRepositoryTarget } from "@xcode/client-runtime/state/source-control-workspace";
import { formatDiffCount } from "@xcode/client-runtime/diff-count";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { useEnvironmentQuery } from "../../../state/query";
import { sourceControlWorkspaceEnvironment } from "../../../state/sourceControlWorkspace";
import { resolveNativeReviewDiffView } from "../../diffs/nativeReviewDiffSurface";
import { buildNativeReviewDiffData } from "../../review/nativeReviewDiffAdapter";
import { buildReviewParsedDiff, type ReviewParsedDiff } from "../../review/reviewModel";
import { useNativeReviewDiffBridge } from "../../review/useNativeReviewDiffBridge";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useAppearanceCodeSurface } from "../../settings/appearance/useAppearanceCodeSurface";

const EMPTY_IDS: readonly string[] = [];
/** A file taller than this scrolls inside its own frame instead of stretching the list row. */
const MAX_DIFF_HEIGHT = 420;

type ParsedFiles = Extract<ReviewParsedDiff, { readonly kind: "files" }>;

/** The files one commit changed, each opening its diff in place. */
export function GitCommitDiff(props: {
  readonly target: SourceControlRepositoryTarget;
  readonly commitSha: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, rootPath } = props.target;
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const commitDiff = useEnvironmentQuery(
    sourceControlWorkspaceEnvironment.historyDiff({
      environmentId,
      input: { cwd: rootPath, commitSha: props.commitSha },
    }),
  );
  // A truncated commit patch may cut a file short, so a selected file is fetched alone.
  const fileDiff = useEnvironmentQuery(
    commitDiff.data?.truncated && selectedPath !== null
      ? sourceControlWorkspaceEnvironment.historyDiff({
          environmentId,
          input: { cwd: rootPath, commitSha: props.commitSha, path: selectedPath },
        })
      : null,
  );
  if (commitDiff.data === null) {
    return <Note>{commitDiff.error ?? gt`Loading changes…`}</Note>;
  }
  const scope = `source-control:${props.commitSha}`;
  const parsed = buildReviewParsedDiff(commitDiff.data.patch, scope, messages);
  if (parsed.kind === "empty") return <Note>{gt`No file changes.`}</Note>;
  if (parsed.kind === "raw") {
    return (
      <Text selectable className="px-4 py-2 font-mono text-xs">
        {parsed.text}
      </Text>
    );
  }
  const source = commitDiff.data.truncated
    ? buildReviewParsedDiff(fileDiff.data?.patch, `${scope}:${selectedPath}`, messages)
    : parsed;
  const selectedFile =
    source.kind === "files" ? source.files.find((file) => file.path === selectedPath) : undefined;

  return (
    <View className="border-y border-border-subtle bg-subtle/40">
      {parsed.files.map((file) => {
        const open = file.path === selectedPath;
        return (
          <View key={file.id}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={file.path}
              accessibilityState={{ expanded: open }}
              onPress={() => setSelectedPath(open ? null : file.path)}
              className="min-h-11 flex-row items-center gap-2 px-4 active:opacity-60"
            >
              <SymbolView
                name={open ? "chevron.down" : "chevron.right"}
                size={12}
                tintColorClassName="accent-icon-muted"
              />
              <Text
                className="min-w-0 flex-1 font-mono text-xs"
                numberOfLines={1}
                ellipsizeMode="middle"
              >
                {file.path}
              </Text>
              <Text className="text-xs text-adaptive-emerald-700-300">
                +{formatDiffCount(file.additions)}
              </Text>
              <Text className="text-xs text-adaptive-rose-700-300">
                −{formatDiffCount(file.deletions)}
              </Text>
            </Pressable>
            {!open ? null : selectedFile && source.kind === "files" ? (
              <FileDiff
                key={selectedFile.id}
                sectionId={`${scope}:${file.path}`}
                parsed={{ ...source, files: [selectedFile], fileCount: 1 }}
              />
            ) : (
              <Note>{fileDiff.error ?? gt`Loading diff…`}</Note>
            )}
          </View>
        );
      })}
      {commitDiff.data.truncated ? (
        <Note>{gt`This commit is large; some files may be listed only partly.`}</Note>
      ) : null}
    </View>
  );
}

function Note(props: { readonly children: string }) {
  return <Text className="px-4 py-3 text-xs text-foreground-muted">{props.children}</Text>;
}

function FileDiff(props: { readonly sectionId: string; readonly parsed: ParsedFiles }) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const { themeAppearance } = useAppearancePreferences();
  const [NativeDiff] = useState(() => resolveNativeReviewDiffView());
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const built = buildNativeReviewDiffData({ parsedDiff: props.parsed, locale, resolve: messages });
  const data = { ...built, rows: built.rows.filter((row) => row.kind !== "file") };
  const bridge = useNativeReviewDiffBridge({
    threadKey: null,
    sectionId: props.sectionId,
    diff: props.sectionId,
    data,
    collapsedFileIds: EMPTY_IDS,
    viewedFileIds: EMPTY_IDS,
    selectedRowIds: EMPTY_IDS,
    canHighlight: true,
  });
  if (NativeDiff === null || data.rows.length === 0) {
    return <Note>{gt`This file has no text changes to show.`}</Note>;
  }
  const height = contentHeight ?? data.rows.length * nativeReviewDiffStyle.rowHeight;
  return (
    <View style={{ height: Math.min(height, MAX_DIFF_HEIGHT) }}>
      <NativeDiff
        scrollEnabled={height > MAX_DIFF_HEIGHT}
        bounces={false}
        appearanceScheme={themeAppearance}
        rowHeight={nativeReviewDiffStyle.rowHeight}
        contentWidth={2800}
        style={{ flex: 1 }}
        rowsJson={bridge.rowsJson}
        themeJson={bridge.themeJson}
        styleJson={bridge.styleJson}
        tokensPatchJson={bridge.tokensPatchJson}
        tokensResetKey={bridge.tokensResetKey}
        onDebug={(event) => {
          bridge.onDebug(event);
          const metrics = event.nativeEvent;
          if (metrics.message === "metrics" && typeof metrics.contentHeight === "number") {
            setContentHeight(metrics.contentHeight);
          }
        }}
      />
    </View>
  );
}
