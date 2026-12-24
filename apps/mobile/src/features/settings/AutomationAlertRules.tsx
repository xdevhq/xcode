import { useAtomValue } from "@effect/atom-react";
import {
  automationAlertRulePatch,
  automationAlertRules,
} from "@xcode/client-runtime/external-notification-presentation";
import { isAtomCommandInterrupted, runAtomCommand } from "@xcode/client-runtime/state/runtime";
import type { EnvironmentId } from "@xcode/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { appAtomRegistry } from "../../state/atom-registry";
import { externalNotificationsEnvironment } from "../../state/externalNotifications";
import { serverEnvironment } from "../../state/server";
import { createExclusiveOperation } from "./exclusiveOperation";

const updateSettings = externalNotificationsEnvironment.updateSettings;
const permissionInput = { patch: { externalNotifications: { destinations: [] } } };

export function AutomationAlertRules({
  environmentId,
  environmentLabel,
  online,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string;
  readonly online: boolean;
}) {
  const gt = useGT();
  const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
  const settings = useAtomValue(settingsAtom);
  const canSave = useAtomValue(updateSettings.permissionAtom(environmentId, permissionInput));
  const [pending, setPending] = useState<string | null>(null);
  const [operation] = useState(() => createExclusiveOperation(setPending));
  const [failed, setFailed] = useState(false);
  const rules = automationAlertRules(settings);
  const formats = {
    imessage: "iMessage",
    "home-assistant": "Home Assistant",
    "generic-webhook": gt`Webhook`,
  };

  async function toggle(rule: (typeof rules)[number], enabled: boolean) {
    if (!online || !canSave || operation.active() !== null) return;
    const current = appAtomRegistry.get(settingsAtom);
    const input = current === null ? null : automationAlertRulePatch(current, rule, enabled);
    if (input === null) return;
    setFailed(false);
    const result = await operation.run(rule.id, () =>
      runAtomCommand(
        appAtomRegistry,
        updateSettings,
        { environmentId, input },
        { reportFailure: false },
      ),
    );
    if (result.started)
      setFailed(result.value._tag !== "Success" && !isAtomCommandInterrupted(result.value));
  }

  return (
    <ListSection
      title={
        environmentLabel === undefined
          ? gt`Alert rules`
          : gt`Alert rules on ${{ environment: environmentLabel }}`
      }
      problem={failed ? gt`Could not update the alert rule. Try again.` : undefined}
    >
      {rules.length === 0 ? (
        <ListRowLayout
          label={settings === null ? gt`Alert rules are unavailable.` : gt`No alert rules yet.`}
        />
      ) : null}
      {rules.map((rule) => (
        <ListToggleRow
          key={`${rule.kind}:${rule.id}`}
          label={rule.label}
          description={formats[rule.kind]}
          value={rule.enabled}
          disabled={!online || !canSave || pending !== null}
          onValueChange={(checked) => void toggle(rule, checked)}
        />
      ))}
    </ListSection>
  );
}
