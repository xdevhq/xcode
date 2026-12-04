import { type EnvironmentId, type HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { memo, useRef, useState, useSyncExternalStore } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { m, type MessageResolver } from "../../i18n/messages";
import { formatHarnessDriverKindLabel } from "../../harnessModels";
import { serverEnvironment } from "../../state/server";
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

/** Components pass `useMessages()` so the message follows a language switch. */
export function getHarnessStatusMessage(
  status: ServerHarness,
  resolve: MessageResolver = m,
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
      msg("Open harness setup to install {provider} on this environment.", {
        provider: formatHarnessDriverKindLabel(status.driver),
      }),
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
      ? resolve(msg("{provider} harness is unavailable.", { provider: harnessName }))
      : resolve(msg("{provider} harness has limited availability.", { provider: harnessName }));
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
  const canRefresh = useAtomValue(serverEnvironment.refreshHarnesses.permissionAtom(environmentId));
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
  const isUnauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  const incompatible = getIncompatibleVersion(status);
  const title = isUnauthenticated
    ? gt("{provider} is unauthenticated", { provider: harnessName })
    : incompatible
      ? incompatible.status === "broken"
        ? gt("{provider} {version} is known to be broken", {
            provider: harnessName,
            version: status.version ?? "",
          })
        : gt("{provider} {version} is unsupported", {
            provider: harnessName,
            version: status.version ?? "",
          })
      : gt("{provider} harness status", { provider: harnessName });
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
                aria-label={gt("Refresh {provider} harness status", { provider: harnessName })}
                disabled={!canRefresh || isRefreshing}
                onClick={() => void refresh()}
                size="xs"
                variant="outline"
              >
                <RefreshIcon />
                {isRefreshing ? gt("Refreshing...") : gt("Refresh")}
              </Button>
            </div>
          </div>
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label={
              status.status === "error"
                ? gt("Dismiss {provider} harness error", { provider: harnessName })
                : status.status === "warning"
                  ? gt("Dismiss {provider} harness warning", { provider: harnessName })
                  : status.status === "ready"
                    ? gt("Dismiss {provider} harness ready", { provider: harnessName })
                    : gt("Dismiss {provider} harness disabled", { provider: harnessName })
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
