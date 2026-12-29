import { type usageLimitChoice, usageLimitChoicePatch } from "@xcode/client-runtime/usage-sources";
import type { EnvironmentId, HarnessInstanceId } from "@xcode/contracts";
import { T, useGT } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
import { useSaveEnvironmentSettings } from "./SettingsItemRow";
import { SettingsRow } from "./settingsLayout";

/** Picks whose plan limits show for a harness that runs on another harness's login. */
export function UsageLimitChoiceRow({
  environmentId,
  instanceId,
  choice: { value, options },
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: HarnessInstanceId;
  readonly choice: NonNullable<ReturnType<typeof usageLimitChoice>>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const saveSettings = useSaveEnvironmentSettings(environmentId);
  const { status, track } = useSaveFeedback();
  return (
    <SettingsRow
      managedPaths={[`usageLimitMappings.${instanceId}`]}
      title={
        <>
          <T>Usage limits</T>
          <SaveMark status={status} />
        </>
      }
      description={gt`Whose plan limits this harness shows in thread details.`}
      control={
        <Select
          value={value}
          disabled={readOnly}
          onValueChange={(next) => {
            if (typeof next !== "string" || next === value) return;
            track(saveSettings(usageLimitChoicePatch(instanceId, next)));
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Usage limits`}>
            <SelectValue>
              {(selected: string) =>
                options.find((option) => option.value === selected)?.label ?? selected
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
