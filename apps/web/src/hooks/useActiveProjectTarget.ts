import { scopeThreadRef } from "@xcode/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@xcode/contracts";

import { useProjects } from "~/state/entities";

import { useFilesPageTarget } from "~/components/filesPage/filesPageTarget";

import { useHandleNewThread } from "./useHandleNewThread";

export interface ActiveProjectTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly threadRef: ScopedThreadRef;
  /** Set on the Files page, which opens files in its own tabs instead of a thread's panel. */
  readonly openFile?: (path: string, line?: number) => void;
}

export function useActiveProjectTarget(): ActiveProjectTarget | null {
  const filesPageTarget = useFilesPageTarget();
  const { activeDraftThread, activeThread } = useHandleNewThread();
  const projects = useProjects();
  const thread = activeThread ?? activeDraftThread;
  const threadId = activeThread?.id ?? activeDraftThread?.threadId;
  const project = thread
    ? projects.find(
        (candidate) =>
          candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
      )
    : null;
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;

  if (filesPageTarget !== null) return filesPageTarget;
  if (!thread || !threadId || !project || !cwd) return null;

  return {
    environmentId: project.environmentId,
    cwd,
    projectName: project.title,
    threadRef: scopeThreadRef(thread.environmentId, threadId),
  };
}
