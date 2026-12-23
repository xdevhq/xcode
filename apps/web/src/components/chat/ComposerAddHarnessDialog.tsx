import type { EnvironmentId } from "@xcode/contracts";
import { useEnvironmentLabel } from "../../state/environments";
import { AddHarnessInstanceDialog } from "../settings/AddHarnessInstanceDialog";

/** The Add provider wizard opened from the model picker's rail, loaded only when opened. */
export function ComposerAddHarnessDialog(props: {
  environmentId: EnvironmentId;
  onClose: () => void;
}) {
  const environmentLabel = useEnvironmentLabel(props.environmentId) ?? "";
  return (
    <AddHarnessInstanceDialog
      open
      environmentId={props.environmentId}
      environmentLabel={environmentLabel}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    />
  );
}
