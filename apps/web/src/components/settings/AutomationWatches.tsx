import {
  activeAutomationWatches,
  type AutomationWatch,
} from "@xcode/client-runtime/automation-watches";
import { AuthOrchestrationOperateScope } from "@xcode/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function AutomationWatches() {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const watches = activeAutomationWatches(useQuietThreadShells(), (thread) =>
    matchesScheduledTaskScope(scope, thread.environmentId, thread.projectId),
  );
  return (
    <SettingsSection id="active-watches" title={gt`Active watches`}>
      {watches.length === 0 ? (
        <SettingsRow title={gt`No active watches.`} />
      ) : (
        watches.map((watch) => <WatchRow key={watch.key} watch={watch} />)
      )}
    </SettingsSection>
  );
}

function WatchRow({ watch }: { readonly watch: AutomationWatch }) {
  const gt = useGT();
  const { environmentId, threadId } = watch.thread;
  const environment = useEnvironment(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const unwatchCi = useAtomCommand(threadEnvironment.unwatchCiRun);
  const unwatchPr = useAtomCommand(threadEnvironment.watchPullRequest);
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
    <SettingsRow
      title={<span dir="auto">{watch.title}</span>}
      description={
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(watch.thread)}
          className="underline underline-offset-2 hover:text-foreground"
          dir="auto"
        >
          {threadTitle}
        </Link>
      }
      control={
        <Button
          size="sm"
          variant="outline"
          aria-label={gt`Stop watching ${{ name: watch.title }}`}
          disabled={pending || !canOperate || environment?.connection.phase !== "connected"}
          onClick={() => void stop()}
        >
          {gt`Stop watching`}
        </Button>
      }
    />
  );
}
