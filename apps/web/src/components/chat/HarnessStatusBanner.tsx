import { isHarnessCheckPending } from "@xcode/client-runtime/state/harness-instance-display";
import {
  AuthHarnessesManageScope,
  type EnvironmentId,
  isManagedDriverAllowed,
  type HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import { memo, useRef, useState, useSyncExternalStore } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import type { MessageResolver } from "../../i18n/messages";
import { welcomeGuidesInstance } from "../../onboarding/welcomePage.logic";
import { formatHarnessDriverKindLabel } from "../../harnessModels";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function getIncompatibleVersion(status: ServerHarness) {
  const compatibility = status.compatibilityAdvisory;
  if (status.status === "error" && status.auth.status === "unauthenticated") return null;
  return compatibility?.status === "broken" ||
    (status.status === "ready" && compatibility?.status === "unsupported")
    ? compatibility
    : null;
}

export function getHarnessStatusBannerKey(status: ServerHarness | null): string | null {
  if (!status || status.status === "disabled") return null;
  const incompatible = getIncompatibleVersion(status);
  if (incompatible) {
    return [
      status.instanceId,
      incompatible.status,
      status.version ?? "",
      incompatible.message ?? "",
    ].join("\u0000");
  }
  if (status.status === "ready") return null;
  // Antigravity validates credentials at session start; unknown restart auth is not failure.
  if (
    status.driver === "antigravity" &&
    status.installed &&
    status.status === "warning" &&
    status.auth.status === "unknown"
  ) {
    return null;
  }
  return [status.instanceId, status.status, status.auth.status, status.message ?? ""].join(
    "\u0000",
  );
}

export function shouldShowHarnessStatusBanner(
  status: ServerHarness | null,
  isDismissed: boolean,
): boolean {
  return getHarnessStatusBannerKey(status) !== null && !isDismissed;
}

// Built-in instance ids such as `codex` repeat across environments.
export function getHarnessStatusDismissalKey(
  environmentId: string | undefined,
  status: ServerHarness | null,
): string | null {
  const bannerKey = getHarnessStatusBannerKey(status);
  return bannerKey === null ? null : `${environmentId ?? ""}\u0000${bannerKey}`;
}

// A dismissal lasts the session, not one view, so opening another thread cannot bring it back.
const sessionDismissedHarnessStatusBannerKeys = new Set<string>();
const dismissalListeners = new Set<() => void>();

export function dismissHarnessStatusBannerForSession(bannerKey: string | null): void {
  if (bannerKey === null || sessionDismissedHarnessStatusBannerKeys.has(bannerKey)) return;
  sessionDismissedHarnessStatusBannerKeys.add(bannerKey);
  for (const listener of dismissalListeners) listener();
}

export function isHarnessStatusBannerDismissedForSession(bannerKey: string | null): boolean {
  return bannerKey !== null && sessionDismissedHarnessStatusBannerKeys.has(bannerKey);
}

function subscribeToDismissals(listener: () => void) {
  dismissalListeners.add(listener);
  return () => dismissalListeners.delete(listener);
}

export function useHarnessStatusBannerDismissed(bannerKey: string | null): boolean {
  return useSyncExternalStore(subscribeToDismissals, () =>
    isHarnessStatusBannerDismissedForSession(bannerKey),
  );
}

export function hasHarnessSetup(status: ServerHarness): boolean {
  return (
    status.driver === "antigravity" ||
    status.setup?.canAuthenticate === true ||
    status.setup?.canInstall === true
  );
}

/**
 * What the Welcome page can do for a provider the server can set up: install a CLI that was never
 * installed, or sign in a signed-out one. Null for every other state, which keeps its usual banner.
 */
export function welcomeSetupFor(status: ServerHarness): "install" | "signIn" | null {
  if (isHarnessCheckPending(status)) return null;
  if (!status.installed) return status.setup?.canInstall === true ? "install" : null;
  return status.auth.status === "unauthenticated" && status.setup?.canAuthenticate === true
    ? "signIn"
    : null;
}

/** Components pass `useMessages()` so the message follows a language switch. */
export function getHarnessStatusMessage(
  status: ServerHarness,
  resolve: MessageResolver = mSource,
): string {
  if (
    status.auth.status !== "unauthenticated" &&
    status.compatibilityAdvisory?.status === "broken" &&
    status.compatibilityAdvisory.message
  ) {
    return status.compatibilityAdvisory.message;
  }
  if (status.message) return status.message;
  const harnessName = status.displayName?.trim() || formatHarnessDriverKindLabel(status.driver);
  if (!status.installed && hasHarnessSetup(status)) {
    return resolve(
      msg`Open harness setup to install ${{ provider: formatHarnessDriverKindLabel(status.driver) }} on this environment.`,
    );
  }
  if (status.auth.status === "unauthenticated") {
    if (hasHarnessSetup(status)) {
      return status.driver === "antigravity"
        ? resolve(msg("Open harness setup to sign in with Google."))
        : resolve(msg("Open harness setup to sign in."));
    }
    return resolve(msg("Sign in via the CLI to authenticate again."));
  }
  return status.status === "ready"
    ? resolve(msg("No models are available for this harness."))
    : status.status === "error"
      ? resolve(msg`${{ provider: harnessName }} provider is unavailable.`)
      : resolve(msg`${{ provider: harnessName }} provider has limited availability.`);
}

export const HarnessStatusBanner = memo(function HarnessStatusBanner({
  environmentId,
  onDismiss,
  onOpenHarnessSetup,
  status,
}: {
  environmentId: EnvironmentId;
  onDismiss: () => void;
  onOpenHarnessSetup?: (instanceId: HarnessInstanceId) => void;
  status: ServerHarness | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const canRefresh = useAtomValue(serverEnvironment.refreshHarnesses.permissionAtom(environmentId));
  // Welcome refuses Set up without this, so the banner offers it only with it.
  const canManageHarnesses = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const refreshHarnesses = useAtomCommand(serverEnvironment.refreshHarnesses, {
    label: "Refresh harness status",
  });
  const refreshingRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const refresh = async () => {
    if (!status || !canRefresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshing(true);
    await refreshHarnesses({
      environmentId,
      input: { instanceId: status.instanceId, refreshModels: true },
    });
    refreshingRef.current = false;
    setIsRefreshing(false);
  };

  if (!status || getHarnessStatusBannerKey(status) === null) {
    return null;
  }

  const harnessName = status.displayName?.trim() || formatHarnessDriverKindLabel(status.driver);
  const setup = canManageHarnesses ? welcomeSetupFor(status) : null;
  // Welcome sets up only its first-class rows; another instance opens its own provider settings.
  const openSetup = () => {
    const policy = appAtomRegistry.get(
      serverEnvironment.configValueAtom(environmentId),
    )?.managedPolicy;
    const allowed = (
      appAtomRegistry.get(serverEnvironment.harnessesValueAtom(environmentId)) ?? []
    ).filter((harness) => isManagedDriverAllowed(policy, harness.driver));
    const instanceId = status.instanceId;
    if (welcomeGuidesInstance(allowed, instanceId)) {
      void navigate({
        to: "/welcome",
        search: { setup: instanceId },
        hash: `agents:${environmentId}`,
      });
    } else {
      void navigate({ to: "/settings/harnesses", search: { environmentId, instanceId } });
    }
  };
  if (setup !== null) {
    const computer =
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      gt`this computer`;
    return (
      <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
        <Alert role="status" surface="glass" controlAlignment="first-line">
          <InfoIcon />
          <AlertTitle>
            {setup === "install"
              ? gt`${{ provider: harnessName }} is not set up on ${{ computer }}`
              : gt`${{ provider: harnessName }} is not signed in on ${{ computer }}`}
          </AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                {setup === "install"
                  ? gt`Install it and sign in. It takes about a minute.`
                  : gt`Sign in to use it here.`}
              </span>
              <Button size="xs" onClick={openSetup}>
                {gt`Set up ${{ provider: harnessName }}`}
              </Button>
            </div>
          </AlertDescription>
          <AlertAction>
            <Button
              aria-label={gt`Dismiss ${{ provider: harnessName }} setup`}
              onClick={onDismiss}
              size="icon-xs"
              variant="ghost-muted"
            >
              <XIcon />
            </Button>
          </AlertAction>
        </Alert>
      </div>
    );
  }
  const isUnauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  const incompatible = getIncompatibleVersion(status);
  const title = isUnauthenticated
    ? gt`${{ provider: harnessName }} is unauthenticated`
    : incompatible
      ? incompatible.status === "broken"
        ? gt`${{ provider: harnessName }} ${{ version: status.version ?? "" }} is known to be broken`
        : gt`${{ provider: harnessName }} ${{ version: status.version ?? "" }} is unsupported`
      : gt`${{ provider: harnessName }} harness status`;
  const message = incompatible?.message ?? getHarnessStatusMessage(status, messages);
  const isWarning =
    incompatible?.status !== "broken" && (status.status === "warning" || incompatible !== null);

  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <Alert
        variant={isWarning ? "warning" : "error"}
        role={incompatible && incompatible.status !== "broken" ? "status" : "alert"}
        surface="glass"
        controlAlignment="first-line"
      >
        <InfoIcon />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>
          <div className="flex flex-col gap-2">
            <SharedTooltipTrigger
              render={<div className="line-clamp-3" />}
              label={message}
              className="whitespace-pre-wrap"
            >
              {message}
            </SharedTooltipTrigger>
            <div className="flex flex-wrap items-center justify-end gap-3">
              {onOpenHarnessSetup && hasHarnessSetup(status) ? (
                <InlineButton onClick={() => onOpenHarnessSetup(status.instanceId)}>
                  <T>Open harness setup</T>
                </InlineButton>
              ) : null}
              <Button
                aria-label={gt`Refresh ${{ provider: harnessName }} harness status`}
                disabled={!canRefresh || isRefreshing}
                onClick={() => void refresh()}
                size="xs"
                variant="outline"
              >
                <RefreshIcon />
                {isRefreshing ? gt`Refreshing...` : gt`Refresh`}
              </Button>
            </div>
          </div>
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label={
              status.status === "error"
                ? gt`Dismiss ${{ provider: harnessName }} provider error`
                : status.status === "warning"
                  ? gt`Dismiss ${{ provider: harnessName }} provider warning`
                  : status.status === "ready"
                    ? gt`Dismiss ${{ provider: harnessName }} provider ready`
                    : gt`Dismiss ${{ provider: harnessName }} harness disabled`
            }
            onClick={onDismiss}
            size="icon-xs"
            variant="ghost-muted"
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
});
