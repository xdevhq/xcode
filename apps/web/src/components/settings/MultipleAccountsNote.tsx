import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, HarnessDriverKind } from "@xcode/contracts";
import { T, Var } from "gt-react";
import { InfoIcon, ExternalLinkIcon } from "lucide-react";
import { harnessesIgnoringCheckedAtAtom } from "../../state/server";
import { Alert, AlertDescription } from "../ui/alert";
import { MULTIPLE_ACCOUNTS_FAQ_URL, hasSignedInAccount } from "@xcode/client-runtime/new-harness";
import { InlineButton } from "../ui/button";
import { harnessClients } from "./harnessDriverMeta";

/** Shown while adding a Claude or Codex account when the environment already has one signed in. */
export function MultipleAccountsNote({
  environmentId,
  driver,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: HarnessDriverKind;
}) {
  const show = useAtomValue(harnessesIgnoringCheckedAtAtom(environmentId), (harnesses) =>
    hasSignedInAccount([{ harnesses }], driver),
  );
  if (!show) return null;
  return (
    <Alert variant="info" role="note">
      <InfoIcon aria-hidden />
      <AlertDescription>
        <p>
          <T>
            We do not recommend managing multiple{" "}
            <Var>{harnessClients.get(driver)?.label ?? driver}</Var> accounts in X Code.{" "}
            <InlineButton
              render={<a href={MULTIPLE_ACCOUNTS_FAQ_URL} target="_blank" rel="noreferrer" />}
            >
              More info
              <ExternalLinkIcon aria-hidden className="size-3" />
            </InlineButton>
          </T>
        </p>
      </AlertDescription>
    </Alert>
  );
}
