import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useGT, useMessages } from "gt-react";
import { scopeProjectRef } from "@xcode/client-runtime/environment";
import type { ProjectWorkScope } from "@xcode/client-runtime/project-work";
import type { EnvironmentId, ProjectId, ProjectWorkTaskId } from "@xcode/contracts";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { WORK_SECTION_LABELS, WORK_SECTIONS, type WorkRouteSearch } from "../../routes/-workSearch";
import { useAllEnvironmentProjectSnapshotsReady, useProject } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { WorkTeam } from "./WorkTeam";
import { Badge } from "../ui/badge";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { WorkEmpty } from "./WorkLayout";
import { WorkBoard } from "./WorkBoard";
import { WorkGraph } from "./WorkGraph";
import { WorkHealth } from "./WorkHealth";
import { WorkRoadmap } from "./WorkRoadmap";
import { WorkTrace } from "./WorkTrace";
import { WorkIntake } from "./WorkIntake";
import { WorkKnowledge } from "./WorkKnowledge";
import { WorkOverview } from "./WorkOverview";
import { WorkTasks } from "./WorkTasks";
import { useWorkWriter } from "./useWorkWriter";

/** Column views span the window; each column scrolls on its own, stacked ones scroll together. */
function FullBleed({ children }: { readonly children: ReactNode }) {
  return (
    <div className="@container/work flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      {children}
    </div>
  );
}

export function WorkPage({
  environmentId,
  projectId,
  search,
  onSearchChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly search: WorkRouteSearch;
  readonly onSearchChange: (search: WorkRouteSearch) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const projectsReady = useAllEnvironmentProjectSnapshotsReady();
  const environment = useEnvironment(environmentId);
  const writer = useWorkWriter(environmentId);
  const phase = environment?.connection.phase ?? "disconnected";

  const section = search.section;
  const header = (
    <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
      <WorkspaceBreadcrumb ariaLabel={gt("Work breadcrumb")} className="min-w-0 shrink">
        <WorkspaceBreadcrumbItem>
          <Link
            to="/work"
            className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {gt("Work")}
          </Link>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem current className="min-w-0">
          <span className="truncate">{project?.title ?? gt("Project")}</span>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {project ? (
        <nav
          aria-label={gt("Work sections")}
          className={cn(
            "flex h-full min-w-0 flex-1 items-stretch overflow-x-auto ps-3",
            isElectron && "[-webkit-app-region:no-drag]",
          )}
        >
          {WORK_SECTIONS.map((value) => (
            <button
              key={value}
              type="button"
              aria-current={value === section ? "page" : undefined}
              className={cn(
                "relative shrink-0 px-2.5 text-sm whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                value === section
                  ? "font-medium text-foreground after:absolute after:inset-x-2.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-primary"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => onSearchChange({ section: value })}
            >
              {messages(WORK_SECTION_LABELS[value])}
            </button>
          ))}
        </nav>
      ) : (
        <div className="flex-1" />
      )}
      {environment ? (
        <Badge variant={phase === "connected" ? "secondary" : "warning"} className="shrink-0">
          {phase === "connected"
            ? environment.label
            : gt("{environment} · offline", { environment: environment.label })}
        </Badge>
      ) : null}
    </WorkspacePageHeader>
  );

  if (project === null) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none isolate">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
          {header}
          <WorkspacePageContainer>
            <WorkEmpty
              title={projectsReady ? gt("Project not found") : gt("Loading project…")}
              {...(projectsReady
                ? {
                    detail: gt(
                      "This project isn't on the selected environment, or it was removed.",
                    ),
                  }
                : {})}
            />
          </WorkspacePageContainer>
        </div>
      </SidebarInset>
    );
  }

  // The checkout path keeps one environment's project apart from a same-named one elsewhere.
  const scope: ProjectWorkScope = { environmentId, projectId, checkoutPath: project.workspaceRoot };
  const openTask = (taskId: ProjectWorkTaskId | undefined) =>
    onSearchChange(taskId === undefined ? { section: "tasks" } : { section: "tasks", taskId });

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none isolate">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        {header}
        {section === "overview" ? (
          <FullBleed>
            <WorkOverview
              scope={scope}
              title={project.title}
              environmentLabel={environment?.label}
              writer={writer}
              onOpenTask={openTask}
              onOpenTeam={() => onSearchChange({ section: "team" })}
              onOpenRoadmap={() => onSearchChange({ section: "roadmap" })}
              onOpenHealth={() => onSearchChange({ section: "health" })}
              onOpenAudit={() => onSearchChange({ section: "trace" })}
            />
          </FullBleed>
        ) : section === "board" ? (
          <FullBleed>
            <WorkBoard scope={scope} writer={writer} onOpenTask={openTask} />
          </FullBleed>
        ) : section === "tasks" && search.taskId === undefined ? (
          <FullBleed>
            <WorkTasks scope={scope} writer={writer} taskId={undefined} onSelectTask={openTask} />
          </FullBleed>
        ) : section === "roadmap" ? (
          <FullBleed>
            <WorkRoadmap scope={scope} onOpenTasks={() => onSearchChange({ section: "tasks" })} />
          </FullBleed>
        ) : section === "graph" ? (
          <FullBleed>
            <WorkGraph
              scope={scope}
              onOpenTask={openTask}
              onOpenKnowledge={() => onSearchChange({ section: "knowledge" })}
              onOpenRoadmap={() => onSearchChange({ section: "roadmap" })}
            />
          </FullBleed>
        ) : section === "trace" ? (
          <FullBleed>
            <WorkTrace scope={scope} onOpenTask={openTask} />
          </FullBleed>
        ) : section === "health" ? (
          <FullBleed>
            <WorkHealth scope={scope} writer={writer} onOpenTask={openTask} />
          </FullBleed>
        ) : (
          <ScrollArea className="min-h-0 flex-1">
            <WorkspacePageContainer width="expanded" className="@container/work gap-6">
              {section === "tasks" ? (
                <WorkTasks
                  scope={scope}
                  writer={writer}
                  taskId={search.taskId}
                  onSelectTask={openTask}
                />
              ) : section === "team" ? (
                <WorkTeam scope={scope} writer={writer} onOpenTask={openTask} />
              ) : section === "knowledge" ? (
                <WorkKnowledge scope={scope} writer={writer} onOpenTask={openTask} />
              ) : (
                <WorkIntake scope={scope} writer={writer} />
              )}
            </WorkspacePageContainer>
          </ScrollArea>
        )}
      </div>
    </SidebarInset>
  );
}
