import type { EnvironmentId, ScopedThreadRef } from "@xcode/contracts";
import { useSyncExternalStore } from "react";

/** The project the Files page shows, so Go to file and project search open into it. */
export interface FilesPageTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly threadRef: ScopedThreadRef;
  readonly openFile: (path: string, line?: number) => void;
}

let current: FilesPageTarget | null = null;
const listeners = new Set<() => void>();

/** Registers the shown project until the returned cleanup runs. */
export function registerFilesPageTarget(target: FilesPageTarget): () => void {
  current = target;
  for (const listener of listeners) listener();
  return () => {
    if (current !== target) return;
    current = null;
    for (const listener of listeners) listener();
  };
}

export function useFilesPageTarget(): FilesPageTarget | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => null,
  );
}
