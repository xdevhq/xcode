import { flushSync } from "react-dom";

import type { ScopedThreadRef } from "@xcode/contracts";
import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { useThreadPreviewState } from "../../previewStateStore";
import { RightPanelSheet } from "../RightPanelSheet";
import {
  RAIL_FIRST_ACTION_SELECTOR,
  RightPanelTabs,
  type RightPanelTabsProps,
} from "../RightPanelTabs";

type ChatRightPanelProps = Omit<
  RightPanelTabsProps,
  | "mode"
  | "inlineSize"
  | "maximized"
  | "previewSessions"
  | "desktopByTabId"
  | "previewRuntimeTabId"
  | "widthStorageKey"
> & {
  readonly threadRef: ScopedThreadRef;
  readonly compact: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string | undefined;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
};

// Focuses right away: workspace focus recovery would otherwise land on the moved toggle's copy
// in the overlay header a frame before Base UI's deferred initial focus runs.
const focusFirstLauncherAction = () => {
  const action = document.querySelector<HTMLElement>(RAIL_FIRST_ACTION_SELECTOR);
  action?.focus({ preventScroll: true });
  return action;
};
const rightPanelToggle = () =>
  document.querySelector<HTMLElement>("[data-chat-header] [data-right-panel-toggle]");

/**
 * The right panel, inline beside the chat column, or on compact layouts an
 * overlay: the labeled surface list until a surface opens, then that surface
 * in a wider sheet. Resize drag width and browser preview session state live
 * here rather than in ChatView so frequent updates stay localized to the panel.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    compact,
    threadRef,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
  });
  const previewState = useThreadPreviewState(threadRef);
  const resolvePreviewRuntimeTabId = (tabId: string) =>
    previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  if (!compact) {
    return (
      <RightPanelTabs
        {...tabs}
        mode="inline"
        maximized={maximized}
        inlineSize={inlineSize}
        previewSessions={previewState.sessions}
        desktopByTabId={previewState.desktopByTabId}
        previewRuntimeTabId={resolvePreviewRuntimeTabId}
      />
    );
  }
  const open = tabs.open === true;
  const launcher = tabs.activeSurfaceId === null;
  const sheetTabs = (
    <RightPanelTabs
      {...tabs}
      mode="sheet"
      inlineSize={inlineSize}
      layoutControls={layoutControls}
      previewSessions={previewState.sessions}
      desktopByTabId={previewState.desktopByTabId}
      previewRuntimeTabId={resolvePreviewRuntimeTabId}
    />
  );
  return (
    <>
      <RightPanelSheet
        launcher
        animationDurationMs={sheetAnimationDurationMs}
        open={open && launcher}
        onClose={() => {
          // Base UI resolves return focus before the panel controls move back to the header,
          // so Escape and backdrop closes hand focus to the header toggle here.
          flushSync(onCloseSheet);
          rightPanelToggle()?.focus({ preventScroll: true });
        }}
        initialFocus={focusFirstLauncherAction}
      >
        {launcher ? sheetTabs : null}
      </RightPanelSheet>
      <RightPanelSheet
        animationDurationMs={sheetAnimationDurationMs}
        open={open && !launcher}
        onClose={onCloseSheet}
      >
        {launcher ? null : sheetTabs}
      </RightPanelSheet>
    </>
  );
}
