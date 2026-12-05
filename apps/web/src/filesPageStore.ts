import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@xcode/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

export interface FilesPageProjectRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface FilesPageTab {
  readonly path: string;
  readonly pinned: boolean;
}

export interface FilesPageProjectState {
  /** Kept tabs, pinned first. The preview tab is separate so a single click can replace it. */
  readonly tabs: ReadonlyArray<FilesPageTab>;
  readonly previewPath: string | null;
  readonly activePath: string | null;
}

const MAX_TABS = 30;
const MAX_REMEMBERED_PROJECTS = 20;
const EMPTY_PROJECT_STATE: FilesPageProjectState = {
  tabs: [],
  previewPath: null,
  activePath: null,
};

interface FilesPageStore {
  readonly selected: FilesPageProjectRef | null;
  readonly projects: Readonly<Record<string, FilesPageProjectState>>;
  readonly chatOpen: boolean;
  /** The thread chosen for the chat beside the files, per project. */
  readonly chatThreads: Readonly<Record<string, ScopedThreadRef>>;
  readonly selectProject: (project: FilesPageProjectRef) => void;
  readonly openFile: (
    project: FilesPageProjectRef,
    path: string,
    options?: { readonly preview?: boolean },
  ) => void;
  readonly keepTab: (project: FilesPageProjectRef, path: string) => void;
  readonly closeTab: (project: FilesPageProjectRef, path: string) => void;
  readonly closeOtherTabs: (project: FilesPageProjectRef, path: string) => void;
  readonly togglePinned: (project: FilesPageProjectRef, path: string) => void;
  readonly activate: (project: FilesPageProjectRef, path: string) => void;
  /** Follows a rename or move, including everything under a moved folder. */
  readonly renamePath: (project: FilesPageProjectRef, fromPath: string, toPath: string) => void;
  /** Drops tabs for a deleted entry and everything under it. */
  readonly removePath: (project: FilesPageProjectRef, path: string) => void;
  readonly setChatOpen: (open: boolean) => void;
  readonly setChatThread: (project: FilesPageProjectRef, thread: ScopedThreadRef) => void;
}

export const filesPageProjectKey = (project: FilesPageProjectRef) =>
  `${project.environmentId}\u0000${project.projectId}`;

const isAtOrUnder = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

const sortPinnedFirst = (tabs: ReadonlyArray<FilesPageTab>) => [
  ...tabs.filter((tab) => tab.pinned),
  ...tabs.filter((tab) => !tab.pinned),
];

function withProject(
  state: FilesPageStore,
  project: FilesPageProjectRef,
  update: (current: FilesPageProjectState) => FilesPageProjectState,
): Pick<FilesPageStore, "projects"> {
  const key = filesPageProjectKey(project);
  const next = update(state.projects[key] ?? EMPTY_PROJECT_STATE);
  const entries = Object.entries(state.projects).filter(([entryKey]) => entryKey !== key);
  // Most recent last, so the oldest project falls off first.
  return {
    projects: Object.fromEntries([...entries.slice(-(MAX_REMEMBERED_PROJECTS - 1)), [key, next]]),
  };
}

/** The tab that takes focus when `path` closes: its right neighbour, else its left one. */
function neighbourAfterClose(current: FilesPageProjectState, path: string): string | null {
  const order = [
    ...current.tabs.map((tab) => tab.path),
    ...(current.previewPath === null ? [] : [current.previewPath]),
  ];
  const index = order.indexOf(path);
  const remaining = order.filter((entry) => entry !== path);
  if (remaining.length === 0) return null;
  return remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
}

export const useFilesPageStore = create<FilesPageStore>()(
  persist(
    (set) => ({
      selected: null,
      projects: {},
      chatOpen: true,
      chatThreads: {},
      selectProject: (project) => set({ selected: project }),
      openFile: (project, path, options) =>
        set((state) =>
          withProject(state, project, (current) => {
            if (current.tabs.some((tab) => tab.path === path)) {
              return { ...current, activePath: path };
            }
            if (options?.preview) return { ...current, previewPath: path, activePath: path };
            const tabs = [...current.tabs, { path, pinned: false }];
            return {
              tabs: tabs.length > MAX_TABS ? dropOldestUnpinned(tabs) : tabs,
              previewPath: current.previewPath === path ? null : current.previewPath,
              activePath: path,
            };
          }),
        ),
      keepTab: (project, path) =>
        set((state) =>
          withProject(state, project, (current) => {
            if (current.previewPath !== path) return current;
            return {
              tabs: [...current.tabs, { path, pinned: false }],
              previewPath: null,
              activePath: current.activePath,
            };
          }),
        ),
      closeTab: (project, path) =>
        set((state) =>
          withProject(state, project, (current) => ({
            tabs: current.tabs.filter((tab) => tab.path !== path),
            previewPath: current.previewPath === path ? null : current.previewPath,
            activePath:
              current.activePath === path ? neighbourAfterClose(current, path) : current.activePath,
          })),
        ),
      closeOtherTabs: (project, path) =>
        set((state) =>
          withProject(state, project, (current) => ({
            tabs: current.tabs.filter((tab) => tab.pinned || tab.path === path),
            previewPath: current.previewPath === path ? path : null,
            activePath: path,
          })),
        ),
      togglePinned: (project, path) =>
        set((state) =>
          withProject(state, project, (current) => {
            const existing = current.tabs.find((tab) => tab.path === path);
            const tabs = existing
              ? current.tabs.map((tab) =>
                  tab.path === path ? { ...tab, pinned: !tab.pinned } : tab,
                )
              : [...current.tabs, { path, pinned: true }];
            return {
              tabs: sortPinnedFirst(tabs),
              previewPath: current.previewPath === path ? null : current.previewPath,
              activePath: current.activePath,
            };
          }),
        ),
      activate: (project, path) =>
        set((state) =>
          withProject(state, project, (current) => ({ ...current, activePath: path })),
        ),
      renamePath: (project, fromPath, toPath) =>
        set((state) =>
          withProject(state, project, (current) => {
            const move = (path: string) =>
              isAtOrUnder(path, fromPath) ? `${toPath}${path.slice(fromPath.length)}` : path;
            return {
              tabs: current.tabs.map((tab) => ({ ...tab, path: move(tab.path) })),
              previewPath: current.previewPath === null ? null : move(current.previewPath),
              activePath: current.activePath === null ? null : move(current.activePath),
            };
          }),
        ),
      removePath: (project, path) =>
        set((state) =>
          withProject(state, project, (current) => {
            const tabs = current.tabs.filter((tab) => !isAtOrUnder(tab.path, path));
            const previewPath =
              current.previewPath !== null && isAtOrUnder(current.previewPath, path)
                ? null
                : current.previewPath;
            const activeRemoved =
              current.activePath !== null && isAtOrUnder(current.activePath, path);
            return {
              tabs,
              previewPath,
              activePath: activeRemoved ? (tabs.at(-1)?.path ?? previewPath) : current.activePath,
            };
          }),
        ),
      setChatOpen: (chatOpen) => set({ chatOpen }),
      setChatThread: (project, thread) =>
        set((state) => ({
          chatThreads: { ...state.chatThreads, [filesPageProjectKey(project)]: thread },
        })),
    }),
    {
      name: "xcode:files-page:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);

function dropOldestUnpinned(tabs: ReadonlyArray<FilesPageTab>): ReadonlyArray<FilesPageTab> {
  const index = tabs.findIndex((tab) => !tab.pinned);
  return index === -1 ? tabs : tabs.filter((_, tabIndex) => tabIndex !== index);
}

export function useFilesPageProjectState(
  project: FilesPageProjectRef | null,
): FilesPageProjectState {
  return useFilesPageStore((state) =>
    project === null
      ? EMPTY_PROJECT_STATE
      : (state.projects[filesPageProjectKey(project)] ?? EMPTY_PROJECT_STATE),
  );
}
