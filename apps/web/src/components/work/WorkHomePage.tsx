import { useNavigate, useSearch } from "@tanstack/react-router";

import { SidebarInset } from "../ui/sidebar";
import { WorkHomeOverview } from "./WorkHomeOverview";

/** What waits on you and what is moving across every connected project. */
export function WorkHomePage() {
  const navigate = useNavigate();
  const { view } = useSearch({ from: "/_chat/work/" });
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none isolate">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        <WorkHomeOverview
          view={view ?? "canvases"}
          onViewChange={(next) =>
            void navigate({
              to: "/work",
              search: next === "canvases" ? {} : { view: next },
              replace: true,
            })
          }
          onOpen={(target) =>
            void navigate({
              to: "/work/$environmentId/$projectId",
              params: { environmentId: target.environmentId, projectId: target.projectId },
              search:
                target.taskId === undefined
                  ? { section: target.section }
                  : { section: "tasks", taskId: target.taskId },
            })
          }
        />
      </div>
    </SidebarInset>
  );
}
