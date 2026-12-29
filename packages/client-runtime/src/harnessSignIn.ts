import { type M, type Msg, mSource, msg } from "gt-i18n";
import type { HarnessAuthState, ServerHarness } from "@xcode/contracts";
import { getHarnessClient } from "./harnessClients.ts";
import { isHarnessCheckPending, isHarnessSnapshotHealthy } from "./state/harnessInstanceDisplay.ts";

export const isHarnessSignInActive = (
  auth: Pick<HarnessAuthState, "phase"> | null | undefined,
): boolean =>
  auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";

/** Some agents can't say whether they are signed in, so a sign-in that just worked counts too. */
export const isHarnessSignedIn = (
  harness: Pick<ServerHarness, "auth">,
  auth: Pick<HarnessAuthState, "phase"> | null | undefined,
): boolean =>
  harness.auth.status === "authenticated" ||
  (harness.auth.status === "unknown" && auth?.phase === "succeeded");

/** The name of the instance, and of the program it runs, which an ACP agent only has once. */
export function harnessNames(harness: Pick<ServerHarness, "driver" | "displayName">): {
  readonly name: string;
  readonly program: string;
} {
  const label = getHarnessClient(harness.driver)?.label ?? String(harness.driver);
  const name = harness.displayName ?? label;
  return { name, program: harness.driver === "acpRegistry" ? name : label };
}

/** An ACP agent lists its sign-in methods only once it was asked. */
export const isDiscoveringSignInMethods = (
  harness: Pick<ServerHarness, "driver" | "auth">,
  auth: Pick<HarnessAuthState, "phase" | "methods"> | null,
): boolean =>
  harness.driver === "acpRegistry" &&
  auth?.methods === undefined &&
  !isHarnessSignInActive(auth) &&
  !isHarnessSignedIn(harness, auth);

/** Whether X Code has no way to sign this harness in, so that takes the harness's own tools. */
export const signsInOutsideApp = (
  harness: Pick<ServerHarness, "driver" | "auth" | "setup">,
  auth: Pick<HarnessAuthState, "phase" | "methods"> | null,
): boolean =>
  !isHarnessSignInActive(auth) &&
  !isHarnessSignedIn(harness, auth) &&
  (harness.setup?.canAuthenticate === false ||
    (harness.driver === "acpRegistry" && auth?.methods?.length === 0));

/**
 * Whether a harness's page has anything to say or do about its account. Not for an agent that
 * works and that X Code can't sign in, such as a local one without accounts.
 */
export const harnessAccountHasContent = (
  harness: ServerHarness,
  auth: Pick<HarnessAuthState, "phase" | "methods"> | null,
): boolean =>
  (!signsInOutsideApp(harness, auth) && !isDiscoveringSignInMethods(harness, auth)) ||
  (harness.enabled &&
    (harness.auth.status === "unauthenticated" || !isHarnessSnapshotHealthy(harness)));

/** An Antigravity that runs on an API key or Agent Platform connects instead of signing in. */
export const harnessUsesCredentials = ({
  driver,
  auth,
}: Pick<ServerHarness, "driver" | "auth">): boolean =>
  driver === "antigravity" && (auth.type === "gemini-api-key" || auth.type === "agent-platform");

/** What an account row says while no sign-in runs. */
export function harnessAccountStatus(
  harness: ServerHarness,
  auth: Pick<HarnessAuthState, "phase" | "methods"> | null,
  {
    discovering,
    checking = false,
    environment = null,
  }: {
    /** `isDiscoveringSignInMethods`, unless asking for them failed. */
    readonly discovering: boolean;
    /** Something else is known to be under way, such as a check after an install. */
    readonly checking?: boolean;
    /** Names where the sign-in goes. Left out where the page can only mean one environment. */
    readonly environment?: string | null;
  },
  resolve: M = mSource,
): string {
  const { name, program } = harnessNames(harness);
  if (isHarnessSignedIn(harness, auth)) return resolve(msg("Signed in."));
  if (!harness.enabled) return resolve(msg`Turn on ${{ harness: name }} to sign in.`);
  if (checking || isHarnessCheckPending(harness)) {
    return resolve(msg`Checking ${{ harness: name }}…`);
  }
  if (discovering) return resolve(msg("Checking how to sign in…"));
  if (signsInOutsideApp(harness, auth)) {
    return resolve(
      harness.auth.status === "unauthenticated"
        ? msg`Sign in to ${{ harness: name }} outside X Code.`
        : msg`If ${{ harness: name }} needs an account, sign in outside X Code.`,
    );
  }
  if (!harness.installed) return resolve(msg`Install ${{ harness: program }} to sign in.`);
  if (harness.auth.status === "unknown") {
    return resolve(msg("X Code can't tell whether you're signed in."));
  }
  if (harnessUsesCredentials(harness)) return resolve(msg("Not connected."));
  return resolve(
    environment === null
      ? msg("Sign in to use it here.")
      : msg`Sign in to use it on ${{ environment }}.`,
  );
}

/** Asks before a harness keeps a login unencrypted, on a computer without a keychain. */
export const plaintextStorageQuestion = (harness: string, environment: string): Msg | string =>
  msg`${{ harness }} found no system keychain on ${{ environment }}. It can save your sign-in in a file there without encryption. Anyone who can read your files could use it.`;
