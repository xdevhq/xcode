import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  COMMIT_BLOCKER_LABELS,
  commitOutcomePresentation,
  indexMutationPaths,
  shortBranchName,
  SOURCE_CONTROL_VISIBLE_FILE_LIMIT,
  type SourceControlChangesState,
  sourceControlFailureMessage,
  type SourceControlIndexGroup,
  type SourceControlRepositoryTarget,
  stagedCommitBlocker,
} from "@xcode/client-runtime/state/source-control-workspace";
import type { GitIndexStatusResult } from "@xcode/contracts";
import { useGT, useMessages, part, plural } from "gt-react-native";
import { type ReactElement, useContext } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { IconButton } from "../../../components/ui/IconButton";
import { SheetListBody, SheetStaticBody } from "../../../components/ui/SheetListBody";
import { cn } from "../../../lib/cn";
import { uuidv4 } from "../../../lib/uuid";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { sourceControlWorkspaceEnvironment } from "../../../state/sourceControlWorkspace";
import { vcsActionManager } from "../../../state/vcs";

type IndexFile = GitIndexStatusResult["staged"][number];
type Row =
  | { readonly kind: "header"; readonly group: SourceControlIndexGroup; readonly count: number }
  | { readonly kind: "file"; readonly group: SourceControlIndexGroup; readonly file: IndexFile }
  | { readonly kind: "hidden"; readonly group: SourceControlIndexGroup; readonly count: number };

function groupRows(group: SourceControlIndexGroup, files: ReadonlyArray<IndexFile>): Row[] {
  if (files.length === 0) return [];
  const hidden = files.length - SOURCE_CONTROL_VISIBLE_FILE_LIMIT;
  return [
    { kind: "header", group, count: files.length },
    ...files
      .slice(0, SOURCE_CONTROL_VISIBLE_FILE_LIMIT)
      .map((file): Row => ({ kind: "file", group, file })),
    ...(hidden > 0 ? [{ kind: "hidden" as const, group, count: hidden }] : []),
  ];
}

const rowKey = (row: Row) => `${row.group}:${row.kind}:${row.kind === "file" ? row.file.path : ""}`;

export function GitStagedChangesView(props: {
  readonly target: SourceControlRepositoryTarget;
  readonly status: GitIndexStatusResult | null;
  readonly statusError: string | null;
  readonly statusRefreshing: boolean;
  readonly header: ReactElement;
}) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const { target, status } = props;
  const { changes, mutateIndex } = sourceControlWorkspaceEnvironment;
  const allowed = useAtomValue(mutateIndex.permissionAtom(target.environmentId));
  const { message, busy, generating, failure, lastCommit, pushRetry } = useAtomValue(
    changes.stateAtom(target),
  );

  if (status === null) {
    return (
      <SheetStaticBody>
        {props.header}
        <Text
          accessibilityRole={props.statusError ? "alert" : undefined}
          className="p-6 text-center text-sm text-foreground-muted"
        >
          {props.statusError ?? gt`Reading changes…`}
        </Text>
      </SheetStaticBody>
    );
  }

  const locked = busy || props.statusRefreshing || !allowed;
  const blocker = stagedCommitBlocker({
    status,
    statusStale: props.statusRefreshing,
    message,
    busy,
    allowed,
  });
  const move = (group: SourceControlIndexGroup, paths: ReadonlyArray<string>) => {
    if (locked) return;
    void changes.mutate(registry, target, status, group === "staged" ? "unstage" : "stage", paths);
  };
  const rows = [...groupRows("staged", status.staged), ...groupRows("unstaged", status.unstaged)];

  const footer = (
    <>
      {failure ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {sourceControlFailureMessage(failure, messages)}
        </Text>
      ) : null}
      {lastCommit ? (
        <CommitOutcome
          result={lastCommit}
          currentHeadRef={status.fingerprint.headRef}
          pushRetry={pushRetry}
          onRetryPush={() =>
            void changes.retryPush(
              registry,
              target,
              vcsActionManager.runStackedAction({
                environmentId: target.environmentId,
                cwd: target.rootPath,
              }),
              uuidv4(),
            )
          }
        />
      ) : null}
      <TextInput
        multiline
        accessibilityLabel={gt`Commit message`}
        placeholder={gt`Commit message`}
        value={message}
        editable={allowed}
        onChangeText={(next) => changes.setMessage(registry, target, next)}
        textAlignVertical="top"
        className="max-h-32 min-h-12 rounded-xl bg-subtle px-4 py-3 text-base"
      />
      {blocker !== null && blocker !== "no-message" ? (
        <Text className="text-xs text-foreground-muted">
          {messages(COMMIT_BLOCKER_LABELS[blocker])}
        </Text>
      ) : null}
      <View className="flex-row gap-3">
        <View className="flex-1">
          <Button
            label={gt({ context: "write a commit message for the staged files" })`Generate`}
            fullWidth
            loading={generating}
            disabled={!allowed || busy || status.staged.length === 0}
            onPress={() => void changes.generateMessage(registry, target, status)}
          />
        </View>
        <View className="flex-1">
          <Button
            label={gt`Commit staged`}
            tone="primary"
            fullWidth
            loading={busy}
            disabled={blocker !== null}
            accessibilityHint={gt`Commits only what is staged. Repository hooks don't run for this commit.`}
            onPress={() => {
              if (blocker === null) void changes.commit(registry, target, status);
            }}
          />
        </View>
      </View>
    </>
  );

  return (
    <SheetListBody footer={footer}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={rows}
        keyExtractor={rowKey}
        extraData={locked}
        estimatedItemSize={48}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={props.header}
        ListEmptyComponent={
          <Text className="p-6 text-center text-sm text-foreground-muted">
            {gt`No changes in this repository.`}
          </Text>
        }
        renderItem={({ item }) => {
          const staged = item.group === "staged";
          if (item.kind === "hidden") {
            return (
              <Text className="px-4 py-2 text-xs text-foreground-muted">
                {gt`${plural({ count: item.count }, { one: part`${{ count: item.count }} more file not shown.`, other: part`${{ count: item.count }} more files not shown.` })}`}
              </Text>
            );
          }
          if (item.kind === "header") {
            return (
              <View className="min-h-11 flex-row items-center justify-between px-4">
                <Text accessibilityRole="header" className="text-sm font-xcode-bold">
                  {staged
                    ? gt`Staged (${{ count: item.count }})`
                    : gt`Not staged (${{ count: item.count }})`}
                </Text>
                <Button
                  label={staged ? gt`Unstage all` : gt`Stage all`}
                  tone="text"
                  size="compact"
                  disabled={locked}
                  onPress={() => move(item.group, indexMutationPaths(status, item.group))}
                />
              </View>
            );
          }
          const { path, status: change } = item.file;
          return (
            <View className="min-h-12 flex-row items-center gap-3 pl-4 pr-2">
              <Text
                accessibilityLabel={gt`Status ${{ change }}`}
                className={cn(
                  "w-6 font-mono text-xs",
                  change.startsWith("D")
                    ? "text-adaptive-rose-700-300"
                    : change.startsWith("A") || change === "??"
                      ? "text-adaptive-emerald-700-300"
                      : "text-warning-foreground",
                )}
              >
                {change}
              </Text>
              <Text className="min-w-0 flex-1 text-sm" numberOfLines={1} ellipsizeMode="middle">
                {path}
              </Text>
              <IconButton
                icon={staged ? "minus" : "plus"}
                accessibilityLabel={staged ? gt`Unstage ${{ path }}` : gt`Stage ${{ path }}`}
                disabled={locked}
                onPress={() => move(item.group, [path])}
              />
            </View>
          );
        }}
      />
    </SheetListBody>
  );
}

function CommitOutcome(props: {
  readonly result: NonNullable<SourceControlChangesState["lastCommit"]>;
  readonly currentHeadRef: string | null;
  readonly pushRetry: SourceControlChangesState["pushRetry"];
  readonly onRetryPush: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const outcome = commitOutcomePresentation(props.result);
  const sha = props.result.commitSha.slice(0, 7);
  const branch = shortBranchName(props.result.branchRef) ?? props.result.branchRef;
  const moved = outcome.checkoutMoved || props.currentHeadRef !== props.result.branchRef;
  return (
    <View className="gap-2" accessibilityLiveRegion="polite">
      <Text className="text-xs text-foreground">
        {outcome.pushed
          ? gt`Committed and pushed ${{ sha }} to ${{ branch }}.`
          : outcome.pushFailed
            ? gt`Committed ${{ sha }} to ${{ branch }}. The push didn't finish; the commit is kept.`
            : gt`Committed ${{ sha }} to ${{ branch }}.`}
      </Text>
      {moved ? (
        <Text className="text-xs text-warning-foreground">
          {gt`The checkout is no longer on ${{ branch }}. Check out ${{ branch }} again before committing more.`}
        </Text>
      ) : null}
      {props.pushRetry.state === "failed" ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {sourceControlFailureMessage(props.pushRetry.failure, messages)}
        </Text>
      ) : null}
      {outcome.canRetryPush ? (
        <Button
          label={gt`Push ${{ branch }}`}
          size="compact"
          loading={props.pushRetry.state === "running"}
          onPress={props.onRetryPush}
        />
      ) : null}
    </View>
  );
}
