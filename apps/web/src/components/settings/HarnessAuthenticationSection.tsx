import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@xcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  HarnessAuthInteraction,
  HarnessAuthRespondInput,
  HarnessAuthResponse,
  HarnessInstanceId,
  ServerHarness,
  HarnessAuthMethod,
} from "@xcode/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import { CopyIcon, CheckIcon, ChevronDownIcon, ExternalLinkIcon } from "lucide-react";
import { isWebUrl } from "@xcode/shared/url";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readHarnessAuthCallbackMode } from "./harnessSignInRouting";
import {
  plaintextStorageQuestion,
  isDiscoveringSignInMethods,
  isHarnessSignedIn,
  isHarnessSignInActive,
  harnessAccountHasContent,
  harnessAccountStatus,
  harnessNames,
  harnessUsesCredentials,
  signsInOutsideApp,
} from "@xcode/client-runtime/harness-sign-in";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { textDirection } from "../../textDirection";
import { signInChoices } from "@xcode/client-runtime/chatgpt-accounts";
import { isHarnessSnapshotHealthy } from "@xcode/client-runtime/state/harness-instance-display";
import { useFinishedToast } from "../../hooks/useFinishedToast";
import { useEnvironments } from "../../state/environments";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const HarnessAuthTerminal = lazy(() => import("./HarnessAuthTerminal"));

type AccountAction = "start" | "open" | "respond" | "callback" | "cancel" | "signOut";

/** A key the harness can use in place of a sign-in. */
export interface SignInKeyChoice {
  /** Such as "Use API key". */
  readonly action: string;
  /** Such as "Sign in, or use an API key." */
  readonly choice: string;
  readonly onUse: () => void;
}

/** Named before a sign-in so it isn't done on the wrong environment. Null with only one. */
export function useSignInPlace(environmentId: EnvironmentId): string | null {
  const { environments } = useEnvironments();
  if (environments.length < 2) return null;
  return environments.find((entry) => entry.environmentId === environmentId)?.label ?? null;
}

/** The account row of a harness's page. Null where `harnessAccountHasContent` says so. */
export function HarnessAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  harness,
  readOnly,
  justInstalled = false,
  signInKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: HarnessInstanceId;
  readonly harness: ServerHarness;
  readonly readOnly: boolean;
  /** The program was installed, which the harness's own next check has yet to report. */
  readonly justInstalled?: boolean;
  readonly signInKey?: SignInKeyChoice | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.harnessAuthState(target), useMessages());
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startHarnessAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondHarnessAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeHarnessAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelHarnessAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutHarnessAuth, commands);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<AccountAction | null>(null);
  const pendingRef = useRef(false);
  const terminalQueue = useRef<HarnessAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const auth = query.data;
  const interaction = auth?.interaction;
  const active = isHarnessSignInActive(auth);
  const signedIn = isHarnessSignedIn(harness, auth);
  const isDiscovering = !query.error && isDiscoveringSignInMethods(harness, auth);
  const needsExternalSetup = signsInOutsideApp(harness, auth);
  const usesCredentials = harnessUsesCredentials(harness);
  const { name } = harnessNames(harness);
  const signInPlace = useSignInPlace(environmentId);
  useFinishedToast(
    { running: active, succeeded: auth?.phase === "succeeded" },
    gt`Signed in to ${{ harness: name }}`,
  );
  const canStart = harness.enabled && harness.installed;
  const methods = signInChoices(auth?.methods ?? []);
  const keyMethod = methods.length === 2 ? methods.find(({ id }) => id === "apiKey") : undefined;
  const keyText =
    keyMethod === undefined
      ? signInKey
      : { action: gt`Use API key`, choice: gt`Sign in, or use an API key.` };
  const signInMethods = methods.filter((method) => method !== keyMethod);
  const waitsForBrowser =
    active &&
    auth?.phase === "waiting" &&
    (auth.authorizationUrl !== null ||
      interaction?.type === "browser" ||
      interaction?.type === "deviceCode");
  // The environment works or the browser does; other steps wait for the user, right below.
  const showsProgress = active && (auth?.phase !== "waiting" || waitsForBrowser);
  const accountDescription = active
    ? auth?.phase === "starting"
      ? (auth.message ?? (usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`))
      : waitsForBrowser
        ? gt`Waiting for you to finish in your browser…`
        : ((interaction ? null : auth?.message) ??
          (auth?.phase === "verifying"
            ? usesCredentials
              ? gt`Checking credentials and loading models…`
              : gt`Checking your account…`
            : interaction?.type === "terminal"
              ? gt`Complete sign-in in the terminal below.`
              : interaction?.type === "credentials"
                ? gt`Enter your credentials below.`
                : gt`Choose how to save your sign-in below.`))
    : canStart &&
        keyText &&
        harness.auth.status === "unauthenticated" &&
        (signInPlace === null || needsExternalSetup)
      ? keyText.choice
      : harnessAccountStatus(
          harness,
          auth,
          {
            discovering: isDiscovering,
            checking: justInstalled && !harness.installed,
            environment: signInPlace,
          },
          m,
        );
  const problem = error ?? query.error ?? (auth?.phase === "failed" ? auth.message : null);
  const disabled = readOnly || pending !== null || query.error !== null || isDiscovering;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;

  async function run(
    action: AccountAction,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    let succeeded = false;
    try {
      const result = await command();
      if (result._tag === "Success") succeeded = true;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Harness sign-in failed. Try again.`,
        );
      }
    } catch {
      setError(gt`Harness sign-in failed. Try again.`);
    }
    pendingRef.current = false;
    setPending(null);
    return succeeded;
  }

  const storageQuestion = m(plaintextStorageQuestion(name, environmentLabel));

  async function send(response: HarnessAuthResponse, action: AccountAction = "respond") {
    if (!auth?.flowId || !interaction) return false;
    return run(action, () =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  async function openBrowser() {
    if (!url || readOnly) return;
    if (!isWebUrl(url)) {
      setError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Reserve tabs before awaiting consent; browsers block later opens.
    const pending = requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pending) pending.opener = null;
    try {
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }, "open"))) {
        pending?.close();
        return;
      }
      if (pending) pending.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
      setError(null);
    } catch {
      pending?.close();
      setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`);
    }
  }

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  function startSignIn(methodId?: string) {
    void run("start", () =>
      start({
        environmentId,
        input: {
          instanceId,
          callbackMode: readHarnessAuthCallbackMode(environmentId),
          ...(methodId === undefined ? {} : { methodId }),
        },
      }),
    );
  }

  async function signOut() {
    const question = gt`Sign out of ${{ harness: name }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`;
    const confirmed = await ensureLocalApi().dialogs.confirm(question);
    if (confirmed && (await run("signOut", () => logout(target)))) {
      toastManager.add({ type: "success", title: gt`Signed out of ${{ harness: name }}` });
    }
  }

  // What went wrong with an action taken here stays, even once the row has nothing else to say.
  if (!harnessAccountHasContent(harness, auth) && error === null && !query.error) return null;

  const documentationUrl = needsExternalSetup ? harness.setup?.documentationUrl : undefined;
  const email = signedIn && !active ? harness.auth.email?.trim() : undefined;

  return (
    <SettingsRow
      title={gt`Account`}
      description={
        email ? (
          <span className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
            <T>
              Signed in as <AccountEmail email={email} />
            </T>
          </span>
        ) : (
          <SignInStatus busy={showsProgress}>{accountDescription}</SignInStatus>
        )
      }
      status={
        problem ? (
          <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
            {problem}
          </p>
        ) : undefined
      }
      control={
        query.error ? (
          <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
            {query.isPending ? <Spinner aria-hidden /> : null}
            <T>Retry</T>
          </Button>
        ) : active ? (
          !url && !auth?.flowId ? undefined : (
            <>
              {url ? (
                <>
                  <Button size="sm" disabled={disabled} onClick={() => void openBrowser()}>
                    <T>Open sign-in page</T>
                    {pending === "open" ? <Spinner aria-hidden /> : <ExternalLinkIcon />}
                  </Button>
                  <CopySignInLinkButton
                    url={url}
                    disabled={disabled}
                    onCopy={() => {
                      if (interaction?.type === "browser" && interaction.requiresConsent)
                        void send({ type: "browser", action: "accept" });
                    }}
                    onError={() => setError(gt`Could not copy the sign-in link.`)}
                  />
                </>
              ) : null}
              {auth?.flowId ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={gt`Cancel sign-in`}
                  disabled={disabled}
                  onClick={() =>
                    void run("cancel", () =>
                      cancel({ environmentId, input: { instanceId, flowId: auth.flowId! } }),
                    )
                  }
                >
                  {pending === "cancel" ? <Spinner aria-hidden /> : null}
                  <T>Cancel</T>
                </Button>
              ) : null}
            </>
          )
        ) : needsExternalSetup ? (
          documentationUrl ? (
            <Button
              size="sm"
              variant="outline"
              render={<a href={documentationUrl} target="_blank" rel="noreferrer" />}
            >
              <T>Open docs</T>
              <ExternalLinkIcon />
            </Button>
          ) : undefined
        ) : (
          <>
            {signedIn ? (
              <HarnessAccountMenu
                switchLabel={
                  harness.setup?.canAuthenticate !== false && canStart
                    ? usesCredentials
                      ? gt`Reconnect`
                      : gt`Switch account`
                    : null
                }
                methods={methods}
                signInKey={signInKey}
                pending={pending === "start" || pending === "signOut"}
                disabled={disabled || !auth}
                onSwitch={startSignIn}
                onSignOut={
                  (harness.auth.canLogout ?? harness.setup?.canAuthenticate)
                    ? () => void signOut()
                    : null
                }
              />
            ) : harness.setup?.canAuthenticate !== false ? (
              <>
                {keyText ? (
                  <Button
                    size="sm"
                    variant="outline"
                    // Signing in with a key needs the program, while saving one for it doesn't.
                    disabled={readOnly || (keyMethod !== undefined && (disabled || !canStart))}
                    onClick={() => (keyMethod ? startSignIn(keyMethod.id) : signInKey?.onUse())}
                  >
                    {keyText.action}
                  </Button>
                ) : null}
                <StartSignInButton
                  label={
                    auth?.phase === "failed"
                      ? usesCredentials
                        ? gt`Retry connection`
                        : gt`Retry sign-in`
                      : usesCredentials
                        ? gt`Connect`
                        : gt`Sign in`
                  }
                  methods={signInMethods}
                  // Only the next step stands out: not one that waits for another row, or may be done.
                  primary={
                    canStart &&
                    (harness.auth.status === "unauthenticated" ||
                      !isHarnessSnapshotHealthy(harness))
                  }
                  pending={pending === "start"}
                  disabled={disabled || !canStart || !auth}
                  onStart={startSignIn}
                />
              </>
            ) : null}
          </>
        )
      }
    >
      {interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      interaction?.type === "plaintextStorage" ||
      interaction?.type === "deviceCode" ||
      (url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction)) ? (
        <>
          {interaction?.type === "deviceCode" ? (
            <p className="py-2 text-sm text-muted-foreground">
              <T>
                Enter code{" "}
                <code className="select-all font-mono text-foreground">
                  <Var>{interaction.userCode}</Var>
                </code>{" "}
                in your browser.
              </T>
            </p>
          ) : null}
          {interaction?.type === "terminal" ? (
            <div className="py-2">
              <Suspense
                fallback={
                  <p className="text-xs text-muted-foreground">
                    <T>Loading sign-in terminal…</T>
                  </p>
                }
              >
                <HarnessAuthTerminal
                  key={`${auth?.flowId}:${interaction.id}`}
                  output={interaction.output}
                  outputOffset={interaction.outputOffset}
                  onResponse={(response) => {
                    if (readOnly || !auth?.flowId) return;
                    for (
                      let offset = 0;
                      offset < Math.max(1, response.data.length);
                      offset += 4_096
                    ) {
                      terminalQueue.current.push({
                        instanceId,
                        flowId: auth.flowId,
                        interactionId: interaction.id,
                        response: {
                          ...response,
                          data: response.data.slice(offset, offset + 4_096),
                        },
                      });
                    }
                    if (terminalSending.current) return;
                    terminalSending.current = true;
                    void (async () => {
                      while (terminalQueue.current.length > 0) {
                        const input = terminalQueue.current.shift()!;
                        const result = await respond({ environmentId, input });
                        if (result._tag !== "Success") {
                          terminalQueue.current = [];
                          if (!isAtomCommandInterrupted(result))
                            setError(gt`The harness sign-in terminal is no longer available.`);
                          break;
                        }
                      }
                    })()
                      .catch(() => {
                        terminalQueue.current = [];
                        setError(gt`Could not send input to the harness sign-in terminal.`);
                      })
                      .finally(() => {
                        terminalSending.current = false;
                      });
                  }}
                />
              </Suspense>
            </div>
          ) : null}
          {interaction?.type === "credentials" ? (
            <HarnessAuthCredentialsForm
              key={draftId}
              fields={interaction.fields}
              disabled={disabled}
              onSubmit={(credentials) => send({ type: "credentials", values: credentials })}
            />
          ) : null}
          {interaction?.type === "plaintextStorage" ? (
            <div className="grid gap-2 py-2 text-sm text-muted-foreground">
              <p dir={textDirection(storageQuestion)}>{storageQuestion}</p>
              <HarnessAuthPlaintextChoice
                size="sm"
                disabled={disabled}
                onChoose={(allow) => send({ type: "plaintextStorage", allow })}
              />
            </div>
          ) : null}
          {url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction) ? (
            <form
              className="grid gap-2 py-2 text-sm leading-normal"
              onSubmit={(event) => {
                event.preventDefault();
                if (!auth?.flowId || !values.callback?.trim()) return;
                void run("callback", () =>
                  complete({
                    environmentId,
                    input: { instanceId, flowId: auth.flowId!, callbackUrl: values.callback! },
                  }),
                ).then((sent) => {
                  if (sent) setDraft({ id: "", values: {} });
                });
              }}
            >
              <label className="grid gap-1">
                {/* Claude Code's remote sign-in ends on claude.ai's code page, not a localhost URL. */}
                {harness.driver === "claudeAgent" ? (
                  gt`Paste the code`
                ) : (
                  <T>If the final localhost page does not load, paste its full URL here.</T>
                )}
                <Input
                  size="sm"
                  id={`harness-callback-${instanceId}`}
                  type={harness.driver === "claudeAgent" ? "password" : "url"}
                  autoComplete="off"
                  value={values.callback ?? ""}
                  disabled={disabled}
                  maxLength={16_384}
                  onChange={(event) => updateDraft("callback", event.target.value)}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                className="w-fit"
                disabled={disabled || !values.callback?.trim()}
              >
                {pending === "callback" ? <Spinner aria-hidden /> : null}
                <T>Continue</T>
              </Button>
            </form>
          ) : null}
        </>
      ) : null}
    </SettingsRow>
  );
}

/** An account's address, blurred until it is clicked. */
export function AccountEmail({ email }: { readonly email: string }) {
  const gt = useGT();
  return (
    <RedactedSensitiveText
      key={email}
      value={email}
      ariaLabel={gt`Toggle account email visibility`}
      revealTooltip={gt`Click to reveal email`}
      hideTooltip={gt`Click to hide email`}
      className="max-w-full truncate"
    />
  );
}

/** What a sign-in is doing, with a spinner while it waits on the environment or the browser. */
export function SignInStatus({
  busy,
  children,
}: {
  readonly busy: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span role="status" className="flex items-start gap-1.5">
      {busy ? <Spinner size="xs" aria-hidden className="mt-0.75 shrink-0" /> : null}
      <span className="min-w-0">{children}</span>
    </span>
  );
}

/** For a browser other than the one "Open sign-in page" would use. */
export function CopySignInLinkButton({
  url,
  disabled = false,
  onCopy,
  onError,
}: {
  readonly url: string;
  readonly disabled?: boolean;
  readonly onCopy?: () => void;
  readonly onError: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "Harness sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying Harness sign-in link."),
      failureMessage: msg("Failed to copy Harness sign-in link to the clipboard."),
    },
    onCopy: () => onCopy?.(),
    onError,
  });
  const label = isCopied ? gt`Copied` : gt`Copy sign-in link`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          size="icon-sm"
          variant="ghost-muted"
          disabled={disabled}
          // Copy during the click to retain clipboard activation; consent must still be
          // recorded before use.
          onClick={() => copyToClipboard(url, undefined)}
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      }
      label={label}
    />
  );
}

/** Starts a sign-in, asking how first when the harness offers several ways. */
function StartSignInButton({
  label,
  methods,
  primary,
  pending,
  disabled,
  onStart,
}: {
  readonly label: string;
  readonly methods: ReadonlyArray<HarnessAuthMethod>;
  readonly primary: boolean;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onStart: (methodId?: string) => void;
}) {
  const gt = useGT();
  const variant = primary ? "default" : "outline";
  if (methods.length <= 1) {
    return (
      <Button size="sm" variant={variant} disabled={disabled} onClick={() => onStart()}>
        {pending ? <Spinner aria-hidden /> : null}
        {label}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger disabled={disabled} render={<Button size="sm" variant={variant} />}>
        {label}
        {pending ? <Spinner aria-hidden /> : <ChevronDownIcon />}
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-72">
        <SignInMethodItems label={gt`Sign in with`} methods={methods} onStart={onStart} />
      </MenuPopup>
    </Menu>
  );
}

function SignInMethodItems({
  label,
  methods,
  onStart,
}: {
  readonly label: string;
  readonly methods: ReadonlyArray<HarnessAuthMethod>;
  readonly onStart: (methodId: string) => void;
}) {
  return (
    <MenuGroup>
      <MenuGroupLabel>{label}</MenuGroupLabel>
      {methods.map((method) => (
        <MenuItem key={method.id} onClick={() => onStart(method.id)}>
          <span className="min-w-0">
            {method.name}
            {method.description ? (
              <span className="block text-xs text-pretty text-muted-foreground">
                {method.description}
              </span>
            ) : null}
          </span>
        </MenuItem>
      ))}
    </MenuGroup>
  );
}

/** Switches or signs out of the account that is signed in. */
export function HarnessAccountMenu({
  switchLabel,
  methods = [],
  signInKey,
  pending,
  disabled,
  signOutDisabled = disabled,
  onSwitch,
  onSignOut,
}: {
  /** Null where another account can't be chosen. */
  readonly switchLabel: string | null;
  readonly methods?: ReadonlyArray<HarnessAuthMethod>;
  readonly signInKey?: SignInKeyChoice | undefined;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly signOutDisabled?: boolean;
  readonly onSwitch: (methodId?: string) => void;
  readonly onSignOut: (() => void) | null;
}) {
  const gt = useGT();
  if (switchLabel === null && onSignOut === null) return null;
  if (switchLabel === null || (onSignOut === null && methods.length <= 1 && !signInKey)) {
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={switchLabel === null ? signOutDisabled : disabled}
        onClick={() => (switchLabel === null ? onSignOut?.() : onSwitch())}
      >
        {pending ? <Spinner aria-hidden /> : null}
        {switchLabel ?? gt`Sign out`}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        disabled={disabled && signOutDisabled}
        render={<Button size="sm" variant="outline" aria-label={gt`Manage account`} />}
      >
        {gt({ context: "button, opens a menu for the signed-in account" })`Manage`}
        {pending ? <Spinner aria-hidden /> : <ChevronDownIcon />}
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-72">
        {methods.length > 1 ? (
          <SignInMethodItems label={switchLabel} methods={methods} onStart={onSwitch} />
        ) : (
          <MenuItem disabled={disabled} onClick={() => onSwitch()}>
            {switchLabel}
          </MenuItem>
        )}
        {signInKey ? <MenuItem onClick={signInKey.onUse}>{signInKey.action}</MenuItem> : null}
        {onSignOut ? (
          <>
            <MenuSeparator />
            <MenuItem variant="destructive" disabled={signOutDisabled} onClick={onSignOut}>
              {gt`Sign out`}
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/** Whether the harness may save the sign-in in a file without encryption. */
export function HarnessAuthPlaintextChoice({
  size,
  disabled,
  onChoose,
}: {
  readonly size: "xs" | "sm";
  readonly disabled: boolean;
  // The clicked button shows progress until the promise it returns settles.
  readonly onChoose: (allow: boolean) => unknown;
}) {
  const [choosing, setChoosing] = useState<boolean | null>(null);
  const choose = async (allow: boolean) => {
    setChoosing(allow);
    await onChoose(allow);
    setChoosing(null);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size={size} variant="outline" disabled={disabled} onClick={() => void choose(true)}>
        {choosing === true ? <Spinner aria-hidden /> : null}
        <T>Save without encryption</T>
      </Button>
      <Button size={size} variant="ghost" disabled={disabled} onClick={() => void choose(false)}>
        {choosing === false ? <Spinner aria-hidden /> : null}
        <T>Don't save</T>
      </Button>
    </div>
  );
}

type CredentialsInteraction = Extract<HarnessAuthInteraction, { type: "credentials" }>;

/**
 * The fields a provider asks for to sign in, such as an API key. Mount it with a key per
 * interaction so a new request starts empty. `onSubmit` resolves true once the harness took
 * the values, which clears the form.
 */
export function HarnessAuthCredentialsForm({
  fields,
  disabled,
  submitLabel,
  onSubmit,
}: {
  readonly fields: CredentialsInteraction["fields"];
  readonly disabled: boolean;
  // Defaults to Connect.
  readonly submitLabel?: string;
  readonly onSubmit: (values: Record<string, string>) => Promise<boolean>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  return (
    <form
      className="grid gap-2 py-2 text-sm leading-normal"
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitting(true);
        void onSubmit(values).then((sent) => {
          setSubmitting(false);
          if (sent) setValues({});
        });
      }}
    >
      {fields.map((field) => (
        <label key={field.name} className="grid gap-1">
          {field.label}
          <Input
            size="sm"
            type={field.secret ? "password" : "text"}
            autoComplete="off"
            value={values[field.name] ?? ""}
            disabled={disabled}
            maxLength={16_384}
            onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
          />
        </label>
      ))}
      <Button type="submit" size="sm" className="w-fit" disabled={disabled}>
        {submitting ? <Spinner aria-hidden /> : null}
        {submitLabel ?? <T>Connect</T>}
      </Button>
    </form>
  );
}
