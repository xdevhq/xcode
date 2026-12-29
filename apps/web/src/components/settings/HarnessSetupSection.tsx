import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@xcode/client-runtime/state/runtime";
import type { EnvironmentId, HarnessInstanceId, ServerHarness } from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState, Fragment, type ReactNode } from "react";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import {
  HarnessAuthenticationSection,
  type SignInKeyChoice,
  SignInStatus,
} from "./HarnessAuthenticationSection";
import { textDirection } from "~/textDirection";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import {
  harnessRuntimeState,
  vendorInstallerNote,
  isHarnessInstallActive,
} from "@xcode/client-runtime/harness-install";
import { isHarnessSignInActive } from "@xcode/client-runtime/harness-sign-in";
import { isHarnessCheckPending } from "@xcode/client-runtime/state/harness-instance-display";
import { harnessVersionState } from "@xcode/client-runtime/harness-update";
import { useFinishedToast } from "../../hooks/useFinishedToast";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

interface HarnessSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: HarnessInstanceId;
  readonly harness: ServerHarness | undefined;
  readonly binaryPath?: string | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  // The name the user sees, such as "Antigravity" or "Claude Code".
  readonly displayName: string;
  // Antigravity can also download a runtime X Code manages, next to a CLI on PATH.
  readonly managedRuntime?: boolean;
}

/**
 * Install and sign-in for a harness that reports it can install itself, as Antigravity does. Rows
 * for a `SettingsSection`.
 */
export function HarnessSetupSection(
  props: HarnessSetupSectionProps & {
    readonly signInKey?: SignInKeyChoice | undefined;
    /** Shown in place of the account while a key is used instead. */
    readonly keyRow?: ReactNode;
  },
) {
  const gt = useGT();
  const name = props.displayName;
  const canSetUp = !props.readOnly && props.harness?.setup !== undefined;
  const installPhase = useEnvironmentQuery(
    canSetUp
      ? serverEnvironment.harnessInstallState({
          environmentId: props.environmentId,
          input: { instanceId: props.instanceId },
        })
      : null,
    useMessages(),
  ).data?.phase;
  if (props.readOnly) {
    return (
      <SettingsRow title={gt`Setup unavailable`} description={gt`Harness setup is read-only.`} />
    );
  }
  if (props.harness?.setup === undefined) {
    return (
      <SettingsRow
        title={gt`Update required`}
        description={gt`Update this environment to manage ${{ name }}.`}
      />
    );
  }
  return (
    <Fragment key={`${props.environmentId}:${props.instanceId}`}>
      <HarnessInstallationRow {...props} harness={props.harness} />
      {props.keyRow ?? (
        <HarnessAuthenticationSection
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          instanceId={props.instanceId}
          harness={props.harness}
          readOnly={false}
          justInstalled={installPhase === "succeeded"}
          signInKey={props.signInKey}
        />
      )}
    </Fragment>
  );
}

/** The program a harness runs, and what X Code can do about it. */
function useHarnessRuntime({
  environmentId,
  instanceId,
  harness,
  enabled,
  readOnly,
  binaryPath,
  displayName: name,
  managedRuntime = false,
}: Omit<HarnessSetupSectionProps, "environmentLabel">) {
  const m = useMessages();
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const target = { environmentId, input: { instanceId } };
  const canSetUp = !readOnly && harness?.setup !== undefined;
  const auth = useEnvironmentQuery(
    canSetUp ? serverEnvironment.harnessAuthState(target) : null,
    m,
  ).data;
  const query = useEnvironmentQuery(
    canSetUp ? serverEnvironment.harnessInstallState(target) : null,
    m,
  );
  if (!canSetUp) return null;
  const installation = query.data;
  const customBinary = Boolean(binaryPath?.trim());
  const runtime = harnessRuntimeState(
    harness,
    installation,
    { name, enabled, customBinary, managedRuntime },
    megabytes,
    m,
  );
  // A harness that is off isn't checked, so only what X Code downloaded itself is known. The
  // page's header offers version updates.
  const offer =
    runtime.install !== null &&
    installation !== null &&
    (enabled || runtime.installed) &&
    !(
      runtime.install.isUpdate &&
      harnessVersionState(harness, { enabled, dispatching: false }, m).run !== null
    )
      ? runtime.install
      : null;
  return {
    query,
    installation,
    customBinary,
    runtime,
    offer,
    /** Replacing a program that works is no next step, so it waits in the harness's menu. */
    offerIsOptional: offer !== null && runtime.installed && !offer.isUpdate && !runtime.failed,
    locked: query.error !== null || isHarnessSignInActive(auth),
  };
}

export interface HarnessMenuAction {
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled: boolean;
  readonly run: () => void;
}

/** What can be done to a program that already works, for the harness's own menu. */
export function useHarnessProgramActions(
  props: HarnessSetupSectionProps,
): ReadonlyArray<HarnessMenuAction> {
  const m = useMessages();
  const gt = useGT();
  const { environmentId, environmentLabel, instanceId, displayName: name } = props;
  const target = { environmentId, input: { instanceId } };
  const options = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startHarnessInstall, options);
  const removeInstall = useAtomCommand(serverEnvironment.removeHarnessInstallation, options);
  const [pending, setPending] = useState(false);
  const program = useHarnessRuntime(props);
  if (program === null) return [];

  async function run<A, E>(request: () => Promise<AtomCommandResult<A, E>>, failed: string) {
    setPending(true);
    const settled = await settlePromise(request);
    setPending(false);
    if (settled._tag === "Success" && settled.value._tag === "Success") return true;
    if (settled._tag === "Success" && isAtomCommandInterrupted(settled.value)) return false;
    const failure =
      settled._tag === "Success" && settled.value._tag === "Failure"
        ? squashAtomCommandFailure(settled.value)
        : undefined;
    toastManager.add({
      type: "error",
      title: failed,
      description: thrownErrorMessage(failure, m) ?? gt`Harness setup failed. Try again.`,
    });
    return false;
  }

  const disabled = pending || program.locked;
  return [
    ...(program.offer !== null && program.offerIsOptional
      ? [
          {
            label: program.offer.label,
            disabled,
            // The page shows the install once it runs.
            run: () => void run(() => startInstall(target), gt`Could not install ${{ name }}`),
          },
        ]
      : []),
    ...(program.runtime.canRemove
      ? [
          {
            label: gt`Remove downloaded runtime`,
            destructive: true,
            disabled,
            run: () =>
              void (async () => {
                const confirmed = await ensureLocalApi().dialogs.confirm(
                  gt`Remove the downloaded Antigravity runtime from ${{ environment: environmentLabel }}? Google sign-in and thread history are kept.`,
                  { variant: "destructive" },
                );
                if (
                  confirmed &&
                  (await run(
                    () => removeInstall(target),
                    gt`Could not remove the downloaded runtime`,
                  ))
                ) {
                  toastManager.add({
                    type: "success",
                    title: gt`Removed the downloaded runtime`,
                  });
                }
              })(),
          },
        ]
      : []),
  ];
}

type InstallAction = "install" | "cancel";

/** The harness's program, only while it is missing, on its way, outdated or broken. */
function HarnessInstallationRow(
  props: HarnessSetupSectionProps & { readonly harness: ServerHarness },
) {
  const { environmentId, instanceId, harness, enabled, displayName: name } = props;
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startHarnessInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelHarnessInstall, commandOptions);
  const [pending, setPending] = useState<InstallAction | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const program = useHarnessRuntime(props);
  const installation = program?.installation;
  useFinishedToast(
    {
      running: isHarnessInstallActive(installation),
      succeeded: installation?.phase === "succeeded",
    },
    gt`Installed ${{ name }}`,
  );
  if (program === null) return null;
  const { query: installQuery, runtime } = program;
  const offer = program.offerIsOptional ? null : program.offer;
  const failure = runtime.failed ? runtime.message : null;
  const problem = error ?? installQuery.error ?? failure;
  if (
    // The account row says when a check is still running.
    (runtime.installed || !enabled || isHarnessCheckPending(harness)) &&
    runtime.running === null &&
    offer === null &&
    problem === null
  ) {
    return null;
  }

  const installerNote = offer === null ? null : vendorInstallerNote(harness, program.installation);
  const note =
    runtime.running !== null || !enabled || runtime.installed
      ? null
      : program.customBinary
        ? gt`Check the command below.`
        : harness.setup?.canInstall !== true
          ? gt`X Code can't install it here. Install it yourself or set its command below.`
          : installerNote === null
            ? null
            : m(installerNote);
  const message =
    failure === null && runtime.message !== runtime.status && runtime.message !== note
      ? runtime.message
      : null;
  const hasControl =
    installQuery.error !== null || Boolean(runtime.running?.operationId) || offer !== null;
  const disabled = pending !== null || program.locked;

  async function runCommand<A, E>(
    action: InstallAction,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPending(null);
    if (settled._tag === "Failure") {
      setError(gt`Harness setup failed. Try again.`);
      return false;
    }
    const result = settled.value;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Harness setup failed.`,
        );
      }
      return false;
    }
    return true;
  }

  const install = () => void runCommand("install", () => startInstall(target));

  return (
    <SettingsRow
      title={gt`Installation`}
      description={
        <SignInStatus busy={runtime.running !== null}>
          <span className="tabular-nums">{runtime.status}</span>
        </SignInStatus>
      }
      status={
        runtime.running?.percent != null || note || message || problem ? (
          <div className="space-y-1">
            {runtime.running?.percent != null ? (
              <DownloadProgress
                label={gt`${{ name }} download`}
                percent={runtime.running.percent}
              />
            ) : null}
            {note ? <p dir={textDirection(note)}>{note}</p> : null}
            {message ? <p className="[overflow-wrap:anywhere]">{message}</p> : null}
            {problem ? (
              <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
                {problem}
              </p>
            ) : null}
          </div>
        ) : undefined
      }
      control={
        hasControl ? (
          <>
            {installQuery.error ? (
              <Button
                size="sm"
                variant="outline"
                disabled={installQuery.isPending}
                onClick={installQuery.refresh}
              >
                {installQuery.isPending ? <Spinner aria-hidden /> : null}
                <T>Retry</T>
              </Button>
            ) : runtime.running?.operationId ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={gt`Cancel installation`}
                disabled={pending !== null}
                onClick={() => {
                  const operationId = runtime.running?.operationId;
                  if (!operationId) return;
                  void runCommand("cancel", () =>
                    cancelInstall({ environmentId, input: { instanceId, operationId } }),
                  );
                }}
              >
                {pending === "cancel" ? <Spinner aria-hidden /> : null}
                <T>Cancel</T>
              </Button>
            ) : offer ? (
              <Button
                size="sm"
                variant={runtime.installed ? "outline" : "default"}
                disabled={disabled}
                onClick={install}
              >
                {pending === "install" ? <Spinner aria-hidden /> : null}
                {offer.label}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    />
  );
}

export function DownloadProgress({
  label,
  percent,
}: {
  readonly label: string;
  readonly percent: number;
}) {
  return (
    <progress
      aria-label={label}
      // Forced-colors mode repaints the track and fill as Canvas, and
      // appearance:auto cannot bring the native widget back: the
      // preflight border reset marks every <progress> as author-styled,
      // so Chromium keeps its fallback paint. Use system colors instead.
      className="block h-1 w-full max-w-80 appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
      value={percent}
      max={100}
    />
  );
}
