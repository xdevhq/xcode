import {
  activeAutomationWatches,
  type AutomationWatch,
} from "@xcode/client-runtime/automation-watches";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
} from "@xcode/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

export function AutomationWatches({
  environments,
  projects,
}: {
  readonly environments: ReadonlyMap<EnvironmentId, boolean>;
  readonly projects: ReadonlyMap<EnvironmentId, ReadonlySet<ProjectId>> | null;
}) {
  const gt = useGT();
  const watches = activeAutomationWatches(
    useQuietThreadShells(),
    (thread) =>
      environments.has(thread.environmentId) &&
      (projects === null || projects.get(thread.environmentId)?.has(thread.projectId) === true),
  );
  return (
    <ListSection title={gt`Active watches`} separated>
      {watches.length === 0 ? (
        <ListRowLayout label={gt`No active watches.`} />
      ) : (
        watches.map((watch) => (
          <WatchRow
            key={watch.key}
            watch={watch}
            online={environments.get(watch.thread.environmentId) === true}
          />
        ))
      )}
    </ListSection>
  );
}

function WatchRow({
  watch,
  online,
}: {
  readonly watch: AutomationWatch;
  readonly online: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId } = watch.thread;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const unwatchCi = useAtomCommand(threadEnvironment.unwatchCiRun);
  const unwatchPr = useAtomCommand(threadEnvironment.watchPullRequest);
  const selectDetail = useSelectWorkspaceDetail();
  const [pending, setPending] = useState(false);
  const threadTitle = watch.threadTitle || gt`Open thread`;
  async function stop() {
    setPending(true);
    if (watch.type === "ci") {
      await unwatchCi({ environmentId, input: { threadId, watchId: watch.watchId } });
    } else {
      await unwatchPr({
        environmentId,
        input: { threadId, ...watch.pullRequest, watching: false },
      });
    }
    setPending(false);
  }
  return (
    <View className="flex-row items-center gap-2 py-2 pl-4 pr-2">
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={threadTitle}
        className="min-h-11 min-w-0 flex-1 justify-center"
        onPress={() => selectDetail({ name: "Thread", params: { environmentId, threadId } })}
      >
        <Text className="text-base text-foreground" numberOfLines={1}>
          {watch.title}
        </Text>
        <Text className="text-sm text-primary-text" numberOfLines={1}>
          {threadTitle}
        </Text>
      </Pressable>
      <Button
        size="compact"
        tone="text"
        label={gt`Stop watching`}
        accessibilityLabel={gt`Stop watching ${{ name: watch.title }}`}
        disabled={pending || !canOperate || !online}
        onPress={() => void stop()}
      />
    </View>
  );
}
