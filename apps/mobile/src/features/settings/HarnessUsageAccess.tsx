import { usageAccessReadsSentence } from "@xcode/client-runtime/state/usage-access";
import { type HarnessInstanceConfig, withHarnessUsageAccess } from "@xcode/contracts";
import { useGT, useMessages } from "gt-react-native";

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
        label={gt`Usage access`}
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
