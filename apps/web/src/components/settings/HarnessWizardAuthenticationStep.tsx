import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, HarnessInstanceId } from "@xcode/contracts";
import { useGT, useMessages } from "gt-react";
import { useEnvironmentQuery } from "../../state/query";
import { harnessesIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { WizardFooter, WizardPanel } from "../ui/wizard";
import { HarnessAuthenticationSection, SignInStatus } from "./HarnessAuthenticationSection";
import { HarnessSetupSection } from "./HarnessSetupSection";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";
import {
  isHarnessSignedIn,
  isHarnessSignInActive,
  harnessNames,
} from "@xcode/client-runtime/harness-sign-in";
import {
  isHarnessCheckPending,
  isHarnessSnapshotHealthy,
} from "@xcode/client-runtime/state/harness-instance-display";

export function HarnessWizardAuthenticationStep({
  environmentId,
  environmentLabel,
  instanceId,
  onFinish,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: HarnessInstanceId;
  readonly onFinish: () => void;
}) {
  const gt = useGT();
  const harness = useAtomValue(harnessesIgnoringCheckedAtAtom(environmentId), (harnesses) =>
    harnesses.find((candidate) => candidate.instanceId === instanceId),
  );
  const query = useEnvironmentQuery(
    serverEnvironment.harnessAuthState({ environmentId, input: { instanceId } }),
    useMessages(),
  );
  const auth = query.data;
  const active = isHarnessSignInActive(auth);
  const signedIn = harness !== undefined && isHarnessSignedIn(harness, auth);
  const checking =
    harness === undefined ||
    isHarnessCheckPending(harness) ||
    (harness.installed && !signedIn && !query.error && auth?.methods === undefined);
  const canAuthenticate = (auth?.methods?.length ?? 0) > 0;
  const needsAccount =
    harness !== undefined &&
    !checking &&
    (canAuthenticate ||
      active ||
      signedIn ||
      harness.auth.status === "unauthenticated" ||
      !isHarnessSnapshotHealthy(harness));
  const done = signedIn || (!checking && !needsAccount);

  return (
    <>
      <WizardPanel className="min-h-72">
        <SettingsGroup variant="plain">
          {harness?.setup?.canInstall ? (
            // Installs the provider's CLI first when it is missing, then signs in.
            <HarnessSetupSection
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={instanceId}
              harness={harness}
              enabled={harness.enabled}
              readOnly={false}
              displayName={harness.displayName ?? harness.driver}
            />
          ) : harness && needsAccount ? (
            <HarnessAuthenticationSection
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={instanceId}
              harness={{
                ...harness,
                setup: {
                  ...harness.setup,
                  canInstall: harness.setup?.canInstall ?? false,
                  canAuthenticate:
                    canAuthenticate ||
                    (auth?.methods === undefined && harness.setup?.canAuthenticate === true),
                },
              }}
              readOnly={false}
            />
          ) : (
            <SettingsRow
              title={gt`Account`}
              description={
                checking ? (
                  <SignInStatus busy>{gt`Checking how to sign in…`}</SignInStatus>
                ) : (
                  gt`No sign-in needed. ${{ harness: harnessNames(harness!).name }} is ready.`
                )
              }
            />
          )}
        </SettingsGroup>
      </WizardPanel>
      <WizardFooter>
        <Button
          size="sm"
          variant={done ? "default" : "outline"}
          disabled={active}
          onClick={onFinish}
        >
          {done ? gt`Done` : gt`Skip for now`}
        </Button>
      </WizardFooter>
    </>
  );
}
