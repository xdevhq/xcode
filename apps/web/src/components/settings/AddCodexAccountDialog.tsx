import { AuthHarnessesManageScope } from "@xcode/contracts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomValue } from "@effect/atom-react";
import type { HarnessInstanceId, EnvironmentId, ServerHarness } from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode, useRef } from "react";
import { usesChatGptSharing } from "@xcode/shared/usageLimits";
import { randomUUID } from "../../lib/utils";
import { harnessesIgnoringCheckedAtAtom } from "../../state/server";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { SettingsRow } from "./settingsLayout";
import { newChatGptAccount, newChatGptAccountId } from "@xcode/client-runtime/new-harness";
import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@xcode/client-runtime/state/runtime";
import { usePersistEnvironmentHarnessInstanceMutation } from "../../hooks/useSettings";
import { Alert, AlertDescription } from "../ui/alert";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export function AddCodexAccountDialog({
  environmentId,
  onClose,
  renderSetup,
  onAccountCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  // Told when the account is created; the dialog then runs its own sign-in.
  readonly onAccountCreated?:
    | ((instanceId: HarnessInstanceId, displayName: string) => void)
    | undefined;
  readonly renderSetup: (instanceId: HarnessInstanceId, harness: ServerHarness) => ReactNode;
}) {
  const gt = useGT();
  const canManageHarnesses = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const m = useMessages();
  const persistHarnessInstance = usePersistEnvironmentHarnessInstanceMutation(environmentId);
  const [name, setName] = useState(
    () => gt({ context: "default name for a ChatGPT account" })`Personal`,
  );
  const account = newChatGptAccount(name);
  const displayName = account.displayName!;
  const [instanceId, setInstanceId] = useState<HarnessInstanceId | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Closing doesn't stop a save on its way, so its failure then goes to a toast.
  const closed = useRef(false);
  const close = () => {
    closed.current = true;
    onClose();
  };
  const harness = useAtomValue(harnessesIgnoringCheckedAtAtom(environmentId), (harnesses) =>
    harnesses.find((candidate) => candidate.instanceId === instanceId),
  );
  // Closes itself once the new account connects; the owner unmounts it after
  // the close animation.
  const connected = usesChatGptSharing(harness);

  const createAccount = async () => {
    if (pending || !name.trim() || !readEnvironmentScope(environmentId, AuthHarnessesManageScope))
      return;
    setPending(true);
    setError(null);
    const id = newChatGptAccountId(randomUUID());
    const result = await persistHarnessInstance({
      operation: "create",
      instanceId: id,
      instance: account,
    });
    if (result._tag === "Success") {
      onAccountCreated?.(id, displayName);
      setInstanceId(id);
    } else {
      const failure = squashAtomCommandFailure(result);
      const message =
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`The settings update failed.`;
      if (closed.current) {
        toastManager.add({
          type: "error",
          title: gt`Could not add ${{ harness: displayName }}`,
          description: message,
        });
      } else {
        setError(message);
      }
    }
    setPending(false);
  };

  return (
    <Dialog
      open={!connected}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onOpenChangeComplete={(open) => {
        if (!open && connected) onClose();
      }}
    >
      <WizardPopup size="wide">
        <WizardHeader
          title={instanceId ? displayName : gt`Add ChatGPT account`}
          description={gt`X Code installs its own copy of Codex, then signs in with your browser.`}
        />
        <WizardPanel>
          {instanceId ? (
            harness?.setup ? (
              renderSetup(instanceId, harness)
            ) : (
              <SettingsRow title={gt`ChatGPT account`} description={gt`Preparing sign-in.`} />
            )
          ) : (
            <form
              id="add-codex-account"
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void createAccount();
              }}
            >
              <SettingsRow
                title={gt`Account name`}
                description={gt`Shown in the harness list and model picker.`}
                control={
                  <Input
                    aria-label={gt`Account name`}
                    size="sm"
                    autoFocus
                    value={name}
                    disabled={pending}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={gt`e.g. Personal or Work`}
                  />
                }
              />
              {canManageHarnesses ? null : (
                <Alert variant="info" role="note">
                  <AlertDescription>
                    {gt`This session can view harnesses but can't change their settings.`}
                  </AlertDescription>
                </Alert>
              )}
              {error ? (
                <Alert variant="error">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
            </form>
          )}
        </WizardPanel>
        <WizardFooter>
          {instanceId ? (
            <Button size="sm" variant="ghost" onClick={close}>
              <T>Finish later</T>
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                type="submit"
                form="add-codex-account"
                disabled={pending || !name.trim() || !canManageHarnesses}
              >
                {pending ? (
                  <>
                    <Spinner aria-hidden />
                    <T>Adding…</T>
                  </>
                ) : (
                  <T>Add harness</T>
                )}
              </Button>
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
