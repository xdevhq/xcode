import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, HarnessDriverKind } from "@xcode/contracts";
import { T, Var } from "gt-react";
import { InfoIcon } from "lucide-react";

import { harnessesIgnoringCheckedAtAtom } from "../../state/server";
import { Alert, AlertDescription } from "../ui/alert";

const MULTIPLE_ACCOUNTS_FAQ_URL =
  "https://github.com/xdevhq/xcode/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-harness";

const HARNESS_NAMES = new Map<string, string>([
  ["codex", "Codex"],
  ["claudeAgent", "Claude"],
]);

/** Shown while adding a Claude or Codex account when the environment already has one signed in. */
export function MultipleAccountsNote({
  environmentId,
  driver,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: HarnessDriverKind;
}) {
  const providerName = HARNESS_NAMES.get(driver);
  const hasSignedInAccount = useAtomValue(
    harnessesIgnoringCheckedAtAtom(environmentId),
    (harnesses) =>
      providerName !== undefined &&
      harnesses.some(
        (harness) => harness.driver === driver && harness.auth.status === "authenticated",
      ),
  );
  if (!hasSignedInAccount) return null;
  return (
    <Alert variant="info" role="note">
      <InfoIcon aria-hidden />
      <AlertDescription>
        <p>
          <T>
            We do not recommend managing multiple <Var>{providerName}</Var> accounts in X Code.{" "}
            <a
              href={MULTIPLE_ACCOUNTS_FAQ_URL}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              More info
            </a>
          </T>
        </p>
      </AlertDescription>
    </Alert>
  );
}
