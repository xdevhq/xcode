import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  automationAlertRulePatch,
  automationAlertRules,
} from "@xcode/client-runtime/external-notification-presentation";
import { isAtomCommandInterrupted, runAtomCommand } from "@xcode/client-runtime/state/runtime";
import type { EnvironmentId } from "@xcode/contracts";
import { useGT } from "gt-react";
import { useContext, useRef, useState } from "react";
import { externalNotificationsEnvironment } from "../../state/externalNotifications";
import { serverEnvironment } from "../../state/server";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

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
  const registry = useContext(RegistryContext);
  const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
  const settings = useAtomValue(settingsAtom);
  const canSave = useAtomValue(updateSettings.permissionAtom(environmentId, permissionInput));
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const rules = automationAlertRules(settings);
  const formats = {
    imessage: "iMessage",
    "home-assistant": "Home Assistant",
    "generic-webhook": gt`Webhook`,
  };

  async function toggle(rule: (typeof rules)[number], enabled: boolean) {
    if (!online || !canSave || busy.current) return;
    const current = registry.get(settingsAtom);
    const input = current === null ? null : automationAlertRulePatch(current, rule, enabled);
    if (input === null) return;
    busy.current = true;
    setPending(true);
    setFailed(false);
    try {
      const result = await runAtomCommand(
        registry,
        updateSettings,
        { environmentId, input },
        { reportFailure: false },
      );
      setFailed(result._tag !== "Success" && !isAtomCommandInterrupted(result));
    } catch {
      setFailed(true);
    }
    busy.current = false;
    setPending(false);
  }

  return (
    <SettingsSection
      title={
        environmentLabel === undefined
          ? gt`Alert rules`
          : gt`Alert rules on ${{ environment: environmentLabel }}`
      }
    >
      {rules.map((rule) => (
        <SettingsRow
          key={`${rule.kind}:${rule.id}`}
          title={rule.label}
          description={formats[rule.kind]}
          control={
            <Switch
              aria-label={rule.label}
              checked={rule.enabled}
              disabled={!online || !canSave || pending}
              onCheckedChange={(checked) => void toggle(rule, checked)}
            />
          }
        />
      ))}
      {rules.length === 0 ? (
        <SettingsRow
          title={settings === null ? gt`Alert rules are unavailable.` : gt`No alert rules yet.`}
        />
      ) : null}
      {failed ? (
        <SettingsRow
          title={<span role="alert">{gt`Could not update the alert rule. Try again.`}</span>}
        />
      ) : null}
    </SettingsSection>
  );
}
