import { Spinner } from "~/components/ui/spinner";
import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import type { ServerHarness } from "@xcode/contracts";
import { CircleCheckIcon, DownloadIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState, type CSSProperties } from "react";

import {
  primaryServerHarnessesAtom,
  primaryServerHarnessesIgnoringCheckedAtAtom,
} from "../../state/server";
import {
  getHarnessUpdateSidebarPillView,
  type HarnessUpdateSidebarPillView,
} from "../HarnessUpdateLaunchNotification.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Matches the pill's `duration-180` class.
const HARNESS_UPDATE_PILL_EXIT_MS = 180;

const HARNESS_UPDATE_PILL_STYLES = {
  loading:
    "bg-sidebar-control-surface text-sidebar-foreground group-has-[button[data-harness-update-main]:hover]/harness-update:bg-sidebar-row-hover",
  success:
    "bg-sidebar-control-surface text-sidebar-foreground group-has-[button[data-harness-update-main]:hover]/harness-update:bg-sidebar-row-hover",
  warning:
    "bg-warning/12 text-warning group-has-[button[data-harness-update-main]:hover]/harness-update:bg-warning/18",
  error:
    "bg-destructive/12 text-destructive group-has-[button[data-harness-update-main]:hover]/harness-update:bg-destructive/18",
} as const;

const HARNESS_UPDATE_PILL_PROGRESS_STYLES = {
  success: "bg-foreground/8",
  warning: "bg-warning/14",
  error: "bg-destructive/14",
} as const;

function latestHarnessCheckedAt(
  harnesses: ReadonlyArray<Pick<ServerHarness, "checkedAt">>,
): string | undefined {
  return harnesses.reduce<string | undefined>(
    (latest, harness) =>
      latest === undefined || harness.checkedAt > latest ? harness.checkedAt : latest,
    undefined,
  );
}

export function SidebarHarnessUpdatePill() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [renderedView, setRenderedView] = useState<HarnessUpdateSidebarPillView | null>(null);
  const [pendingView, setPendingView] = useState<HarnessUpdateSidebarPillView | null>(null);
  const [exitingKey, setExitingKey] = useState<string | null>(null);
  const [dismissAfterExitKeys, setDismissAfterExitKeys] = useState<ReadonlyArray<string>>([]);
  const [visibleAfterIso, setVisibleAfterIso] = useState<string | undefined>();
  // Read live check times once to seed the visibility cutoff, then ignore check-time-only pushes.
  const harnesses = useAtomValue(
    visibleAfterIso === undefined
      ? primaryServerHarnessesAtom
      : primaryServerHarnessesIgnoringCheckedAtAtom,
  );
  const effectiveVisibleAfterIso = visibleAfterIso ?? latestHarnessCheckedAt(harnesses);
  const view = getHarnessUpdateSidebarPillView(
    harnesses,
    {
      ...(effectiveVisibleAfterIso !== undefined
        ? { visibleAfterIso: effectiveVisibleAfterIso }
        : {}),
      dismissedKeys,
    },
    messages,
  );

  if (visibleAfterIso === undefined && effectiveVisibleAfterIso !== undefined) {
    setVisibleAfterIso(effectiveVisibleAfterIso);
  }

  const openHarnessSettings = () => {
    void navigate({ to: "/settings/harnesses" });
  };
  const displayedView = renderedView?.key === view?.key ? view : (renderedView ?? view);
  const dismissAfterVisibleMs = displayedView?.dismissAfterVisibleMs;
  const viewKey = displayedView?.key ?? null;
  const showDismissProgress =
    dismissAfterVisibleMs !== undefined &&
    displayedView?.tone !== "loading" &&
    exitingKey !== viewKey;

  const startExit = (
    key: string,
    nextView: HarnessUpdateSidebarPillView | null,
    dismissKeys: ReadonlyArray<string> = [],
  ) => {
    if (exitingKey === key) {
      return;
    }
    setPendingView(nextView);
    setExitingKey(key);
    setDismissAfterExitKeys(dismissKeys);
  };

  if (exitingKey === null) {
    if (!renderedView) {
      if (view) {
        setRenderedView(view);
      }
    } else if (!view) {
      startExit(renderedView.key, null);
    } else if (view.key !== renderedView.key) {
      startExit(renderedView.key, view);
    }
  }

  const exitAfterVisible = useEffectEvent((key: string) =>
    startExit(key, null, displayedView?.dismissKeys),
  );

  const finishExit = useEffectEvent(() => {
    if (dismissAfterExitKeys.length > 0) {
      setDismissedKeys((previous) => new Set([...previous, ...dismissAfterExitKeys]));
    }
    setRenderedView(pendingView);
    setPendingView(null);
    setExitingKey(null);
    setDismissAfterExitKeys([]);
  });

  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- fallback timer that finishes the exit if the CSS transition never ends
  useEffect(() => {
    if (exitingKey === null) return;
    // A cancelled or skipped CSS transition must not keep a hidden spinner mounted.
    const timeoutId = window.setTimeout(finishExit, HARNESS_UPDATE_PILL_EXIT_MS);
    return () => window.clearTimeout(timeoutId);
  }, [exitingKey]);

  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- timer that dismisses the pill after it has been visible for dismissAfterVisibleMs
  useEffect(() => {
    if (!dismissAfterVisibleMs || !viewKey) {
      return;
    }
    if (exitingKey === viewKey) {
      return;
    }
    const timeoutId = window.setTimeout(() => {
      exitAfterVisible(viewKey);
    }, dismissAfterVisibleMs);

    return () => window.clearTimeout(timeoutId);
  }, [dismissAfterVisibleMs, exitingKey, viewKey]);

  if (!displayedView) {
    return null;
  }

  return (
    <div
      className={`group/harness-update relative mx-(--sidebar-row-content-inset) flex min-h-7 shrink-0 items-center overflow-hidden rounded-lg text-2xs leading-4 font-medium transform-gpu transition-all duration-180 ease-drawer will-change-transform ${
        HARNESS_UPDATE_PILL_STYLES[displayedView.tone]
      } ${
        exitingKey === displayedView.key
          ? "pointer-events-none translate-y-1.5 opacity-0"
          : "translate-y-0 opacity-100"
      }`}
    >
      {showDismissProgress ? (
        <div
          key={displayedView.key}
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 left-0 w-full origin-left scale-x-0 transition-transform duration-(--harness-update-pill-dismiss-ms) ease-linear starting:scale-x-100 border-r border-current/15 inset-shadow-2xs inset-shadow-white/8 ${
            HARNESS_UPDATE_PILL_PROGRESS_STYLES[displayedView.tone]
          }`}
          style={
            {
              "--harness-update-pill-dismiss-ms": `${dismissAfterVisibleMs}ms`,
            } as CSSProperties
          }
        />
      ) : null}
      <div className="pointer-events-none absolute inset-0 rounded-lg transition-colors" />
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={displayedView.description}
            data-harness-update-main
            className="relative z-[1] flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
            onClick={openHarnessSettings}
          >
            {displayedView.tone === "loading" ? (
              <Spinner size="sm" className="shrink-0" />
            ) : displayedView.tone === "success" ? (
              <CircleCheckIcon className="size-3.5 shrink-0" />
            ) : displayedView.tone === "error" ? (
              <TriangleAlertIcon className="size-3.5 shrink-0" />
            ) : (
              <DownloadIcon className="size-3.5 shrink-0" />
            )}
            <span className="min-w-0 wrap-break-word">{displayedView.title}</span>
          </button>
        }
        label={displayedView.description}
      />
      {displayedView.dismissible && (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt`Dismiss harness update notice`}
              className="relative z-[1] mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-70 outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => startExit(displayedView.key, null, displayedView.dismissKeys)}
            >
              <XIcon className="size-3.5 shrink-0" />
            </button>
          }
          label={
            <>
              <T>Dismiss until harness status changes</T>
            </>
          }
        />
      )}
    </div>
  );
}
