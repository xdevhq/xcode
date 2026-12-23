// While the sidebar is hidden the bell, a quarter rem wider than the toggle, rides beside it. It
// mounts only when a drag commits, so a drag that closes the sidebar leaves room for the toggle.
// A macOS thread pop-out has no sidebar, so its title bar starts after the native window buttons.
export const COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS =
  "[[data-popout-window-buttons]_&]:pl-[var(--desktop-window-controls-inset,90px)] [[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:pl-[calc(var(--workspace-titlebar-content-left)+var(--workspace-titlebar-control-size)+0.25rem)] [[data-sidebar-state=expanded][data-sidebar-drag-state=collapsed]_&]:pl-[var(--workspace-titlebar-content-left)] max-md:[[data-sidebar-state=expanded]_&]:pl-[calc(var(--workspace-titlebar-content-left)+var(--workspace-titlebar-control-size)+0.25rem)] [[data-sidebar-drag-state]_&]:transition-none!";
