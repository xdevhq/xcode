import type { CodexSwitchOffer } from "@xcode/client-runtime/codex-cli-switch";
import type { HarnessInstanceConfig } from "@xcode/contracts";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

/** Moves Codex between its ChatGPT connection and the CLI's own sign-in. */
export function CodexCliSwitchRow({
  offer: { title, description, action },
  readOnly,
  onUpdate,
}: {
  readonly offer: CodexSwitchOffer;
  readonly readOnly: boolean;
  readonly onUpdate: (next: HarnessInstanceConfig) => Promise<boolean>;
}) {
  const [saving, setSaving] = useState(false);
  const switchTo = async ({ question, consequence, next }: NonNullable<typeof action>) => {
    if (!(await ensureLocalApi().dialogs.confirm(`${question}\n\n${consequence}`))) return;
    setSaving(true);
    await onUpdate(next);
    setSaving(false);
  };
  return (
    <SettingsRow
      title={title}
      description={description}
      control={
        action === null ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={readOnly || saving}
            onClick={() => void switchTo(action)}
          >
            {action.label}
          </Button>
        )
      }
    />
  );
}
