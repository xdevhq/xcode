import {
  getHarnessUpdateRunToastView,
  harnessUpdateFooter,
  harnessUpdateMachines,
  harnessUpdateSummary,
  updateHarnessesOn,
} from "@xcode/client-runtime/harness-update-all";
import type { HarnessesEnvironment } from "@xcode/client-runtime/harnesses-matrix";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";

/** Updates every harness that is behind on the environments the page covers, as web's button does. */
export function UpdateAllHarnesses({
  environments,
}: {
  readonly environments: ReadonlyArray<HarnessesEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateHarness = useAtomCommand(serverEnvironment.updateHarness, {
    reportFailure: false,
  });
  const showReason = useReasonAlert();
  const machines = harnessUpdateMachines(environments);
  // What it set out to update, since a harness leaves the list once its update starts.
  const [updating, setUpdating] = useState<string | null>(null);
  const running = useRef(false);
  const [failure, setFailure] = useState<{ title: string; reason: string } | null>(null);
  const updateAll = async () => {
    if (running.current) return;
    running.current = true;
    setUpdating(harnessUpdateSummary(machines, m));
    setFailure(null);
    const view = getHarnessUpdateRunToastView(await updateHarnessesOn(machines, updateHarness), m);
    running.current = false;
    setUpdating(null);
    if (view?.type === "error") setFailure({ title: view.title, reason: view.description });
  };
  const canUpdate = machines.length > 0;
  const summary = updating ?? (canUpdate ? harnessUpdateSummary(machines, m) : null);
  const footer = harnessUpdateFooter(summary, environments, m);
  if (summary === null && failure === null) {
    return footer === null ? null : (
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {footer}
      </Text>
    );
  }
  const press = () => {
    if (failure === null) void updateAll();
    else showReason(failure.title, failure.reason, canUpdate ? () => void updateAll() : undefined);
  };
  return (
    <SettingsSection footer={footer ?? undefined}>
      <ListActionRow
        icon="arrow.up.circle"
        label={updating === null ? gt`Update all` : gt`Updating…`}
        problem={failure?.title}
        loading={updating !== null}
        onPress={press}
      />
    </SettingsSection>
  );
}
