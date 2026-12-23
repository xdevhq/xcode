import { scopeProjectRef } from "@xcode/client-runtime/environment";
import type { ProjectWorkScope } from "@xcode/client-runtime/project-work";
import {
  type EnvironmentId,
  type ProjectId,
  ProjectWorkTaskId,
  type ScopedThreadRef,
} from "@xcode/contracts";
import { useGT } from "gt-react";
import { type RightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import type { WorkSection } from "../../routes/-workSearch";
import { useProject } from "../../state/entities";
import { cn } from "../../lib/utils";
import { ScrollArea } from "../ui/scroll-area";
import { useWorkWriter } from "./useWorkWriter";
import { WorkEmpty } from "./WorkLayout";
import { WorkBoard } from "./WorkBoard";
import { WorkGraph } from "./WorkGraph";
import { WorkHealth } from "./WorkHealth";
import { WorkRoadmap } from "./WorkRoadmap";
import { WorkTrace } from "./WorkTrace";
import { WorkIntake } from "./WorkIntake";
import { WorkKnowledge } from "./WorkKnowledge";
import { WorkOverview } from "./WorkOverview";
import { WorkTaskDetail } from "./WorkTaskDetail";
import { WorkTasks } from "./WorkTasks";
import { WorkTeam } from "./WorkTeam";

const PADDED_VIEWS: ReadonlySet<WorkSection> = new Set([
  "overview",
  "board",
  "roadmap",
  "graph",
  "trace",
  "health",
]);

/** The thread's project Work in the right panel; tasks open as tabs of their own. */
export function WorkPanel({
  threadRef,
  environmentId,
  projectId,
  surface,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly surface: Extract<RightPanelSurface, { kind: "work" | "work-task" }>;
}) {
  const gt = useGT();
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const writer = useWorkWriter(environmentId);
  if (project === null) return <WorkEmpty title={gt("Project not found")} />;

  // The project's own checkout, not the thread's worktree, identifies its Work.
  const scope: ProjectWorkScope = { environmentId, projectId, checkoutPath: project.workspaceRoot };
  const openView = (view: WorkSection) => useRightPanelStore.getState().openWork(threadRef, view);
  const openTask = (taskId: ProjectWorkTaskId | undefined, title?: string) => {
    if (taskId !== undefined) useRightPanelStore.getState().openWorkTask(threadRef, taskId, title);
  };
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div
        className={cn(
          "@container/work flex min-w-0 flex-col gap-4",
          // Column views pad their own columns.
          surface.kind === "work" && PADDED_VIEWS.has(surface.view) ? "" : "p-4",
        )}
      >
        {surface.kind === "work-task" ? (
          <WorkTaskDetail
            key={surface.taskId}
            scope={scope}
            taskId={ProjectWorkTaskId.make(surface.taskId)}
            writer={writer}
            onOpenTask={openTask}
            onBack={() => openView("tasks")}
          />
        ) : surface.view === "overview" ? (
          <WorkOverview
            scope={scope}
            title={project.title}
            environmentLabel={undefined}
            writer={writer}
            onOpenTask={openTask}
            onOpenTeam={() => openView("team")}
            onOpenRoadmap={() => openView("roadmap")}
            onOpenHealth={() => openView("health")}
            onOpenAudit={() => openView("trace")}
          />
        ) : surface.view === "board" ? (
          <WorkBoard scope={scope} writer={writer} onOpenTask={openTask} />
        ) : surface.view === "tasks" ? (
          <WorkTasks scope={scope} writer={writer} taskId={undefined} onSelectTask={openTask} />
        ) : surface.view === "roadmap" ? (
          <WorkRoadmap scope={scope} onOpenTasks={() => openView("tasks")} />
        ) : surface.view === "graph" ? (
          <WorkGraph
            scope={scope}
            onOpenTask={openTask}
            onOpenKnowledge={() => openView("knowledge")}
            onOpenRoadmap={() => openView("roadmap")}
          />
        ) : surface.view === "trace" ? (
          <WorkTrace scope={scope} onOpenTask={openTask} />
        ) : surface.view === "health" ? (
          <WorkHealth scope={scope} writer={writer} onOpenTask={openTask} />
        ) : surface.view === "team" ? (
          <WorkTeam scope={scope} writer={writer} onOpenTask={openTask} />
        ) : surface.view === "knowledge" ? (
          <WorkKnowledge scope={scope} writer={writer} onOpenTask={openTask} />
        ) : (
          <WorkIntake scope={scope} writer={writer} />
        )}
      </div>
    </ScrollArea>
  );
}
