import { useSyncExternalStore } from "react";

import type { FileBrowserPanelHandle } from "../files/FileBrowserPanel";

// On /files the app sidebar shows the Files page's tree, rendered there through a portal.
let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

export function setFilesSidebarSlot(element: HTMLElement | null) {
  if (slot === element) return;
  slot = element;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFilesSidebarSlot() {
  return useSyncExternalStore(
    subscribe,
    () => slot,
    () => null,
  );
}

/** The Files page tree, for the sidebar header's New file and New folder buttons. */
export const filesTreeHandle: { current: FileBrowserPanelHandle | null } = { current: null };
