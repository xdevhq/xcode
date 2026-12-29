import { usageAccessReadsSentence } from "@xcode/client-runtime/state/usage-access";
import { usageLimitChoice, usageLimitChoicePatch } from "@xcode/client-runtime/usage-sources";
import { harnessInstanceFailureText } from "@xcode/client-runtime/harness-instance-settings";
import {
  AuthSettingsWriteScope,
  type HarnessInstanceConfig,
  isManagedSettingPath,
  type ServerHarness,
  withHarnessUsageAccess,
} from "@xcode/contracts";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import type { SettingsTarget } from "./settings-environment-filter";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** Whether X Code may read an agent's usage, and what it reads. */
export function HarnessUsageAccess(props: {
  readonly instance: HarnessInstanceConfig;
  readonly disabled: boolean;
  readonly onApply: (next: HarnessInstanceConfig) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { instance } = props;
  const reads = usageAccessReadsSentence(instance.driver, m);
  if (reads === null) return null;
  return (
    <SettingsSection footer={reads}>
      <SettingsSwitchRow
        label={gt`Show in Usage`}
        value={instance.usageAccess === "allowed"}
        disabled={props.disabled}
        onValueChange={(allowed) =>
          props.onApply(
            withHarnessUsageAccess(instance, instance.driver, allowed ? "allowed" : "denied"),
          )
        }
      />
    </SettingsSection>
  );
}

/** Whose plan limits show for a harness that runs on another harness's login. */
export function HarnessUsageLimits(props: {
  readonly environment: SettingsTarget;
  readonly harness: ServerHarness | undefined;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, harness, harnesses } = props;
  const { environmentId, serverConfig } = environment;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const choice = usageLimitChoice(
    {
      harness,
      harnesses,
      mappings:
        serverConfig.environment.capabilities.usageLimitMappings === true
          ? serverConfig.settings.usageLimitMappings
          : null,
    },
    m,
  );
  if (choice === null || harness === undefined) return null;
  const { instanceId } = harness;
  const policy = serverConfig.managedPolicy;
  const locked =
    props.disabled ||
    !canWriteSettings ||
    (policy !== undefined && isManagedSettingPath(policy, `usageLimitMappings.${instanceId}`));
  const pick = async (value: string) => {
    if (value === choice.value) return;
    const result = await updateSettings({
      environmentId,
      input: { patch: usageLimitChoicePatch(instanceId, value) },
    });
    const failure = result._tag === "Success" ? null : harnessInstanceFailureText(result, m);
    if (failure !== null) Dialog.alert(gt`Could not save harness settings`, failure);
  };
  return (
    <SettingsSection footer={gt`Whose plan limits this harness shows in thread details.`}>
      <SettingsSelectRow
        label={gt`Usage limits`}
        value={choice.options.find(({ value }) => value === choice.value)?.label ?? choice.value}
        actions={
          locked
            ? []
            : choice.options.map(({ value, label }) => ({
                id: value,
                title: label,
                state: value === choice.value ? ("on" as const) : ("off" as const),
              }))
        }
        onSelect={(value) => void pick(value)}
      />
    </SettingsSection>
  );
}
