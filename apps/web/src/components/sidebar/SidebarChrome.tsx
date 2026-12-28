import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChartNoAxesColumnIcon,
  ListTodoIcon,
  PuzzleIcon,
  SettingsIcon,
  FolderOpenIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { memo } from "react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { listPluginPanelTargets } from "@xcode/client-runtime/plugins/commands";

import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { isHomeDraftOpen } from "../../homeDraft";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { APP_BASE_NAME, APP_STAGE_LABEL } from "../../branding";
import { XCodeMark } from "../XCodeMark";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { openPluginPanel } from "../../plugins/openPluginPanel";
import { useEnabledPluginInstalls } from "../../plugins/pluginInstalls";
import type { SidebarView } from "./SidebarThreadHeader";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarHarnessUpdatePill } from "./SidebarHarnessUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { AttentionDot } from "~/components/ui/attention-dot";
import { AttentionBell } from "~/components/AttentionBell";
import { useAttentionArrivals, useAttentionPulseContinuous } from "~/hooks/useAttentionArrivals";
import { useAllWorkAttentionKeys } from "~/state/attention";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    APP_STAGE_LABEL,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(APP_STAGE_LABEL)
      : null;

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex shrink-0 items-center gap-1">
          <SidebarBrand onBackdrop={backdropVariant !== null} />
          {isElectron ? (
            <div className="hidden items-center md:flex">
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </div>
          ) : null}
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
      <div className="relative z-10 flex shrink-0 items-center">
        <AttentionBell />
      </div>
    </div>
  );
});

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <SidebarBrandMark onBackdrop={false} />
        {isElectron ? <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" /> : null}
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarBrand({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const router = useRouter();
  return (
    <Link
      aria-label={gt`X Code home`}
      className={cn(
        "relative z-10 ml-[var(--workspace-titlebar-content-left)] hidden h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex",
        onBackdrop ? "text-white" : "text-foreground",
      )}
      onClick={(event) => {
        // Modified clicks open another tab or window.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // Home would replace itself with this same draft, leaving a duplicate Back stop.
        if (isHomeDraftOpen(router)) event.preventDefault();
      }}
      to="/"
    >
      <SidebarBrandMark onBackdrop={onBackdrop} />
    </Link>
  );
}

function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    <span
      className="inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight"
      role="img"
      aria-label={APP_BASE_NAME}
    >
      <XCodeMark className="h-[1cap] w-auto shrink-0" />
      <span
        className={cn(
          "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line xcode/no-untranslated-copy -- product wordmark */}
        {"Code"}
      </span>
    </span>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  indicator,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  /** Sits over the button's corner; the button styles only direct-child icons. */
  indicator?: ReactNode;
  onClick: () => void;
}) {
  return (
    // Shrinks only when the footer row runs out of room.
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={label} onClick={onClick} size="icon">
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
      {indicator}
    </SidebarMenuItem>
  );
}

/** The Work entry, with a red dot while any project's Work waits on the user. */
function SidebarWorkItem(props: { readonly onClick: () => void }) {
  const gt = useGT();
  const keys = useAllWorkAttentionKeys();
  const pulse = useAttentionArrivals(keys);
  const continuous = useAttentionPulseContinuous();
  return (
    <SidebarUtilityItem
      icon={<ListTodoIcon />}
      label={
        keys.length > 0
          ? gt`Work, ${{ count: keys.length }} waiting on you`
          : gt({ context: "sidebar entry for project Work" })`Work`
      }
      {...(keys.length > 0
        ? {
            indicator: (
              <AttentionDot pulse={pulse} continuous={continuous} size="sm" placement="inset" />
            ),
          }
        : {})}
      onClick={props.onClick}
    />
  );
}

/** Every panel this device and each connected environment offers, grouped by where it runs. */
function SidebarPluginsItem(props: { readonly onNavigate: () => void }) {
  const gt = useGT();
  const router = useRouter();
  const panels = listPluginPanelTargets(useEnabledPluginInstalls()).filter(
    (target) => target.kind === "panel",
  );
  const scopes = [...new Set(panels.map((target) => target.scope))];
  return (
    <SidebarMenuItem className="shrink-0">
      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger render={<SidebarMenuButton aria-label={gt`Plugins`} size="icon" />} />
          }
          label={gt`Plugins`}
        >
          <PuzzleIcon />
        </SharedTooltipTrigger>
        <MenuPopup side="top" align="start">
          {scopes.map((scope) => {
            const inScope = panels.filter((target) => target.scope === scope);
            return (
              <MenuGroup key={scope}>
                <MenuGroupLabel>{inScope[0]?.scopeLabel}</MenuGroupLabel>
                {inScope.map((target) => (
                  <MenuItem
                    key={target.key}
                    onClick={() => {
                      props.onNavigate();
                      openPluginPanel(router, target.key);
                    }}
                  >
                    <MenuItemLabel>{target.title}</MenuItemLabel>
                  </MenuItem>
                ))}
              </MenuGroup>
            );
          })}
          {scopes.length > 0 ? <MenuSeparator /> : null}
          <MenuItem
            onClick={() => {
              props.onNavigate();
              void router.navigate({ to: "/settings/plugins" });
            }}
          >
            <MenuItemLabel>
              {scopes.length > 0 ? gt`Manage plugins` : gt`Install a plugin`}
            </MenuItemLabel>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu(props: {
  readonly view: SidebarView | undefined;
}) {
  const showProjectTools = props.view !== "agents";
  const showUsage = props.view !== "projects";
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  // Files keeps the full sidebar, so its footer stays the usual buttons rather than Back.
  const isOnUtilityPage = useLocation({
    select: (location) => location.pathname !== "/files" && isSidebarUtilityPage(location.pathname),
  });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleWorkClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/work" });
  };
  const handleFilesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/files" });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };
  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    // Keep room for undo and updates at the minimum sidebar width.
    <SidebarMenu className="flex-row items-center @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <>
          <SidebarUtilityItem
            icon={
              <>
                <SettingsIcon />
                {hasMcpFailures ? (
                  <span
                    aria-hidden
                    className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                  />
                ) : null}
              </>
            }
            label={gt`Settings`}
            onClick={handleSettingsClick}
          />
          {showProjectTools && pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
            <SidebarUtilityItem
              icon={<PullRequestGlyph.pullRequest />}
              label={gt`Pull requests`}
              onClick={handlePullRequestsClick}
            />
          ) : null}
          {issuesSupported && !hiddenEntries.includes("issues") ? (
            <SidebarUtilityItem
              icon={<IssueGlyph.issue />}
              label={gt({ context: "sidebar link to the list of issues" })`Issues`}
              onClick={handleIssuesClick}
            />
          ) : null}
          {showProjectTools ? <SidebarWorkItem onClick={handleWorkClick} /> : null}
          {showProjectTools ? (
            <SidebarUtilityItem
              icon={<FolderOpenIcon />}
              label={gt({ context: "sidebar entry for the Files page" })`Files`}
              onClick={handleFilesClick}
            />
          ) : null}
          {showUsage && !hiddenEntries.includes("usage") ? (
            <SidebarUtilityItem
              icon={<ChartNoAxesColumnIcon />}
              label={gt`Usage`}
              onClick={handleUsageClick}
            />
          ) : null}
          <SidebarPluginsItem onNavigate={closeMobileSidebar} />
        </>
      )}
      <SidebarThreadUndoNotice />
      <SidebarHostPressureWarning />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  isElectron,
  view,
}: {
  isElectron: boolean;
  /** Projects keeps pull requests and work; agents keeps usage. Absent shows everything. */
  view?: SidebarView;
}) {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarHarnessUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu view={view} />
      </div>
    </SidebarFooter>
  );
});
