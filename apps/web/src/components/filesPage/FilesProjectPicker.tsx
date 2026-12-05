import { scopeThreadRef } from "@xcode/client-runtime/environment";
import type { EnvironmentProject } from "@xcode/client-runtime/state/models";
import { AuthFilesystemWriteScope, type ScopedThreadRef } from "@xcode/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, FilePlusIcon, FolderPlusIcon } from "lucide-react";
import { useState } from "react";

import { type FilesPageProjectRef, filesPageProjectKey, useFilesPageStore } from "~/filesPageStore";
import { useProjects, useThreadShells } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";

import { ProjectFavicon } from "../ProjectFavicon";
import { getLastServerThreadRef } from "../sidebar/mainAppLocation";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { filesTreeHandle } from "./filesSidebarSlot";

/** The remembered project, else the last thread's project, else the first one listed. */
function resolveProject(
  projects: ReadonlyArray<EnvironmentProject>,
  selected: FilesPageProjectRef | null,
  fallback: FilesPageProjectRef | null,
): EnvironmentProject | null {
  const find = (ref: FilesPageProjectRef | null) =>
    ref === null
      ? undefined
      : projects.find(
          (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
        );
  return find(selected) ?? find(fallback) ?? projects[0] ?? null;
}

type ThreadShell = ReturnType<typeof useThreadShells>[number];

const sameThread = (shell: ThreadShell, ref: ScopedThreadRef | null | undefined) =>
  ref != null && shell.environmentId === ref.environmentId && shell.id === ref.threadId;

/**
 * The project the Files page shows and the chat beside it: the thread picked for this project,
 * else the thread open before Files, else the project's latest thread.
 */
export function useFilesPageProject() {
  const projects = useProjects().filter((project) => !project.archivedAt);
  const shells = useThreadShells();
  // The thread shown before Files opened, read once since Files itself is not a thread page.
  const [lastThreadRef] = useState(() => getLastServerThreadRef());
  const lastShell = shells.find((shell) => sameThread(shell, lastThreadRef)) ?? null;
  const selected = useFilesPageStore((state) => state.selected);
  const project = resolveProject(
    projects,
    selected,
    lastShell === null
      ? null
      : { environmentId: lastShell.environmentId, projectId: lastShell.projectId },
  );
  const chosen = useFilesPageStore((state) =>
    project === null ? undefined : state.chatThreads[projectKey(project)],
  );
  const projectThreads =
    project === null
      ? []
      : shells
          .filter(
            (shell) =>
              shell.environmentId === project.environmentId &&
              shell.projectId === project.id &&
              shell.archivedAt === null,
          )
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const chatShell =
    projectThreads.find((shell) => sameThread(shell, chosen)) ??
    projectThreads.find((shell) => sameThread(shell, lastThreadRef)) ??
    projectThreads[0] ??
    null;
  const chatThreadRef =
    chatShell === null ? null : scopeThreadRef(chatShell.environmentId, chatShell.id);
  return { project, projects, projectThreads, chatShell, chatThreadRef };
}

const projectKey = (project: EnvironmentProject) =>
  filesPageProjectKey({ environmentId: project.environmentId, projectId: project.id });

/** Sits where the sidebar's view menu is while Files is open. */
export function FilesProjectPicker() {
  const gt = useGT();
  const { project, projects } = useFilesPageProject();
  const selectProject = useFilesPageStore((state) => state.selectProject);
  if (project === null) return null;
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            className="flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs font-semibold text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/70 data-popup-open:bg-sidebar-row-hover"
            aria-label={gt("Files project: {project}", { project: project.title })}
          />
        }
      >
        <ProjectFavicon project={project} className="size-3.5 shrink-0" />
        <span className="truncate">{project.title}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
      </MenuTrigger>
      <MenuPopup align="start" className="min-w-48">
        <MenuRadioGroup
          value={projectKey(project)}
          onValueChange={(value) => {
            const next = projects.find((candidate) => projectKey(candidate) === value);
            if (next) selectProject({ environmentId: next.environmentId, projectId: next.id });
          }}
        >
          {projects.map((candidate) => (
            <MenuRadioItem key={projectKey(candidate)} value={projectKey(candidate)} closeOnClick>
              <span className="flex min-w-0 items-center gap-1.5">
                <ProjectFavicon project={candidate} className="size-3.5 shrink-0" />
                <span className="truncate">{candidate.title}</span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

/** New file and New folder for the Files tree, beside the sidebar's Search. */
export function FilesCreateButtons() {
  const gt = useGT();
  const { project } = useFilesPageProject();
  const canWrite = useEnvironmentScope(project?.environmentId ?? null, AuthFilesystemWriteScope);
  if (project === null || !canWrite) return null;
  return (
    <>
      <SidebarHeaderIconButton
        label={gt("New file")}
        onClick={() => filesTreeHandle.current?.create("file")}
      >
        <FilePlusIcon />
      </SidebarHeaderIconButton>
      <SidebarHeaderIconButton
        label={gt("New folder")}
        onClick={() => filesTreeHandle.current?.create("directory")}
      >
        <FolderPlusIcon />
      </SidebarHeaderIconButton>
    </>
  );
}

/** Picks which of the project's threads the chat beside the files shows. */
export function FilesChatThreadPicker(props: {
  readonly project: EnvironmentProject;
  readonly threads: ReadonlyArray<ThreadShell>;
  readonly current: ThreadShell;
}) {
  const gt = useGT();
  const setChatThread = useFilesPageStore((state) => state.setChatThread);
  const threadKey = (shell: ThreadShell) => `${shell.environmentId}\u0000${shell.id}`;
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm">
      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
        <ProjectFavicon project={props.project} className="size-3.5 shrink-0" />
        <span className="max-w-32 truncate">{props.project.title}</span>
      </span>
      <span aria-hidden className="text-muted-foreground/60">
        /
      </span>
      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              className="flex h-7 min-w-0 items-center gap-1 rounded-md px-1.5 font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/70 data-popup-open:bg-accent"
              aria-label={gt("Chat thread: {thread}", { thread: props.current.title })}
            />
          }
        >
          <span className="truncate">{props.current.title}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </MenuTrigger>
        <MenuPopup align="start" className="max-h-96 min-w-56">
          <MenuRadioGroup
            value={threadKey(props.current)}
            onValueChange={(value) => {
              const next = props.threads.find((shell) => threadKey(shell) === value);
              if (next)
                setChatThread(
                  { environmentId: props.project.environmentId, projectId: props.project.id },
                  scopeThreadRef(next.environmentId, next.id),
                );
            }}
          >
            {props.threads.map((shell) => (
              <MenuRadioItem key={threadKey(shell)} value={threadKey(shell)} closeOnClick>
                <span className="truncate">{shell.title}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}
