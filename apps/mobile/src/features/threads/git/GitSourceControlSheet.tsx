import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  repositoryDisplayName,
  resolveSelectedRepositoryRoot,
  shortBranchName,
  sourceControlRepositoryKey,
  sourceControlSelectedRootAtom,
} from "@xcode/client-runtime/state/source-control-workspace";
import { EnvironmentId } from "@xcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { SheetStaticBody } from "../../../components/ui/SheetListBody";
import { SheetPane } from "../../../components/ui/SheetPane";
import { useEnvironmentQuery } from "../../../state/query";
import { sourceControlWorkspaceEnvironment } from "../../../state/sourceControlWorkspace";
import {
  gitRepositoryTargetFromRoute,
  type GitRepositoryRouteParams,
} from "../../../state/thread-git-target";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { GitHistoryView } from "./GitHistoryView";
import { GitStagedChangesView } from "./GitStagedChangesView";

type GitSourceControlSheetProps = StaticScreenProps<
  {
    readonly environmentId: string;
    readonly threadId: string;
  } & GitRepositoryRouteParams
>;

export function GitSourceControlSheet(props: GitSourceControlSheetProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const [view, setView] = useState<"changes" | "history">("changes");
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const workspaceRoot = repository?.cwd ?? selectedThreadCwd;

  const discovery = useEnvironmentQuery(
    workspaceRoot === null
      ? null
      : sourceControlWorkspaceEnvironment.discoverRepositories({
          environmentId,
          input: { cwd: workspaceRoot },
        }),
  );
  const selectedRootAtom = sourceControlSelectedRootAtom({
    environmentId,
    workspaceRoot: workspaceRoot ?? "",
  });
  const rootPath = resolveSelectedRepositoryRoot(discovery.data, useAtomValue(selectedRootAtom));
  const outermostRoot = resolveSelectedRepositoryRoot(discovery.data, undefined);
  const status = useEnvironmentQuery(
    rootPath === null
      ? null
      : sourceControlWorkspaceEnvironment.indexStatus({ environmentId, input: { cwd: rootPath } }),
  );
  const repositories = discovery.data?.repositories ?? [];
  const target = rootPath === null ? null : { environmentId, rootPath };
  const fingerprint = status.data?.fingerprint;
  const branch = fingerprint
    ? (shortBranchName(fingerprint.headRef) ?? gt`Detached HEAD`)
    : undefined;

  const refresh = () => {
    discovery.refresh();
    if (target === null) return;
    sourceControlWorkspaceEnvironment.refresh(target, registry);
    if (view === "history") {
      void sourceControlWorkspaceEnvironment.loadHistory(registry, target, "reset");
    }
  };

  const header = (
    <View className="px-4 pb-3 pt-2">
      <SegmentedControl
        options={[
          { value: "changes", label: gt({ context: "source control tab" })`Changes` },
          { value: "history", label: gt({ context: "source control tab, past commits" })`History` },
        ]}
        selected={view}
        onSelect={setView}
        role="tab"
      />
    </View>
  );

  return (
    <SheetPane>
      <AppBar
        title={
          rootPath === null ? gt`Source control` : repositoryDisplayName(rootPath, outermostRoot)
        }
        subtitle={branch}
        hideBottomBorder
        onClose={() => navigation.goBack()}
        refresh={{ accessibilityLabel: gt`Refresh source control`, onPress: refresh }}
        {...(repositories.length > 1
          ? {
              menus: [
                {
                  title: gt`Repository`,
                  icon: "folder" as const,
                  items: repositories.map((candidate) => ({
                    id: candidate.rootPath,
                    title: repositoryDisplayName(candidate.rootPath, outermostRoot),
                    selected: candidate.rootPath === rootPath,
                    onPress: () => registry.set(selectedRootAtom, candidate.rootPath),
                  })),
                },
              ],
            }
          : {})}
      />
      <ScreenContent>
        {target === null ? (
          <SheetStaticBody>
            <Text
              accessibilityRole={discovery.error ? "alert" : undefined}
              className="p-6 text-center text-sm text-foreground-muted"
            >
              {discovery.error ??
                (discovery.data === null && workspaceRoot !== null
                  ? gt`Looking for repositories…`
                  : gt`No Git repository in this workspace.`)}
            </Text>
          </SheetStaticBody>
        ) : view === "changes" ? (
          <GitStagedChangesView
            key={sourceControlRepositoryKey(target)}
            target={target}
            status={status.data}
            statusError={status.error}
            statusRefreshing={status.isPending}
            header={header}
          />
        ) : (
          <GitHistoryView
            // A new HEAD starts a new history chain from the first page.
            key={`${sourceControlRepositoryKey(target)}:${fingerprint?.headRef ?? ""}:${fingerprint?.headCommit ?? ""}`}
            target={target}
            header={header}
          />
        )}
      </ScreenContent>
    </SheetPane>
  );
}
