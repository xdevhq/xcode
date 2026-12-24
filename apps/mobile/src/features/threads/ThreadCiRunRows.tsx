import type { EnvironmentThreadShell } from "@xcode/client-runtime/state/shell";
import { errorDisplayMessage } from "@xcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ThreadCiRunWatch } from "@xcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/** The CI runs this thread waits for, each with a way to stop waiting. */
export function ThreadCiRunRows({ thread }: { readonly thread: EnvironmentThreadShell | null }) {
  const gt = useGT();
  const m = useMessages();
  const canOperate = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const unwatch = useAtomCommand(threadEnvironment.unwatchCiRun, { reportFailure: false });
  if (thread === null) return null;
  const stop = async (run: ThreadCiRunWatch) => {
    const result = await unwatch({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, watchId: run.id },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Unable to stop watching`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };
  return thread.ciRuns?.map((run) => {
    const name = run.name ?? run.workflow ?? run.repository;
    const status = run.runId === undefined ? gt`Waiting to start` : gt`Running`;
    const { url } = run;
    return (
      <View key={run.id} className="flex-row items-center gap-3 pl-4">
        <Pressable
          accessibilityRole={url === undefined ? undefined : "link"}
          accessibilityLabel={gt`CI run ${{ name }}, ${{ status }}`}
          disabled={url === undefined}
          onPress={() => url !== undefined && void tryOpenExternalUrl(url)}
          className="min-h-12 min-w-0 flex-1 flex-row items-center gap-3 py-2 active:opacity-70"
        >
          <SymbolView name="eye" size={18} tintColorClassName="accent-icon-muted" />
          <View className="min-w-0 flex-1">
            <Text className="text-base text-foreground" numberOfLines={1}>
              {name}
            </Text>
            <Text className="text-xs text-foreground-muted">{status}</Text>
          </View>
        </Pressable>
        {canOperate ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Stop watching ${{ name }}`}
            onPress={() => void stop(run)}
            className="min-h-12 justify-center px-4 active:opacity-70"
          >
            <Text className="text-sm text-foreground-muted">{gt`Stop watching`}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  });
}
