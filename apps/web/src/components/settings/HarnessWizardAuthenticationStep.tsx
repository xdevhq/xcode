import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, HarnessInstanceId } from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_HARNESSES, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { WizardFooter, WizardPanel } from "../ui/wizard";
import { HarnessAuthenticationSection } from "./HarnessAuthenticationSection";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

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
  const harnesses =
    useAtomValue(serverEnvironment.harnessesValueAtom(environmentId)) ?? EMPTY_SERVER_HARNESSES;
  const harness = harnesses.find((candidate) => candidate.instanceId === instanceId);
  const query = useEnvironmentQuery(
    serverEnvironment.harnessAuthState({ environmentId, input: { instanceId } }),
    useMessages(),
  );
  const auth = query.data;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const signedIn =
    harness?.auth.status === "authenticated" ||
    (harness?.auth.status === "unknown" && auth?.phase === "succeeded");
  const isDiscovering = !signedIn && !query.error && auth?.methods === undefined;
  const canAuthenticate = (auth?.methods?.length ?? 0) > 0;

  return (
    <>
      <WizardPanel className="min-h-72">
        <SettingsGroup variant="plain">
          {harness && (canAuthenticate || signedIn) ? (
            <HarnessAuthenticationSection
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={instanceId}
              harness={{
                ...harness,
                setup: {
                  ...harness.setup,
                  canInstall: harness.setup?.canInstall ?? false,
                  canAuthenticate,
                },
              }}
              readOnly={false}
            />
          ) : (
            <SettingsRow
              title={gt("Account")}
              description={
                isDiscovering
                  ? gt("Discovering sign-in methods…")
                  : (query.error ??
                    auth?.message ??
                    gt("No in-app sign-in advertised. Follow the harness's docs to finish setup."))
              }
              control={
                isDiscovering ? (
                  <Button disabled size="sm" variant="outline">
                    <T>Sign in</T>
                  </Button>
                ) : harness?.setup?.documentationUrl ? (
                  <Button
                    size="sm"
                    variant="outline"
                    render={
                      <a href={harness.setup.documentationUrl} target="_blank" rel="noreferrer" />
                    }
                  >
                    <T>Open docs</T>
                  </Button>
                ) : undefined
              }
            />
          )}
        </SettingsGroup>
      </WizardPanel>
      <WizardFooter>
        <Button
          size="sm"
          variant={signedIn ? "default" : "outline"}
          disabled={active}
          onClick={onFinish}
        >
          {signedIn ? gt("Done") : gt("Skip for now")}
        </Button>
      </WizardFooter>
    </>
  );
}
