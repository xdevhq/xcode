import type { ProjectWorkScope } from "@xcode/client-runtime/project-work";
import { PROJECT_TEAM_PRESETS, type ProjectWorkTaskId } from "@xcode/contracts";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { WorkMemberAvatar } from "./WorkMemberAvatar";
import { WorkStatus } from "./WorkStatus";
import { WorkMeta, WorkEmpty, WorkPaneHeading } from "./WorkLayout";
import { ActivityTaskTitle } from "./WorkOverviewSections";
import { WorkRecordsNotice, WorkNotice } from "./WorkNotice";
import { WorkTaskLink } from "./WorkTaskRefs";
import { useWorkTeamRoster } from "./useWorkTeamRoster";
import { recordedTeamConfiguration } from "@xcode/client-runtime/project-work-logic";
import { msg, T, useGT, useMessages } from "gt-react";
import { PencilIcon } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useWorkHarnessCatalog } from "./useWorkHarnessCatalog";
import { workRouteLabel } from "@xcode/client-runtime/project-work-logic";
import { workStateLabel } from "./workModel";

const MEMORY_LABELS = {
  none: msg("No memory"),
  project: msg("Project"),
  shared: msg("Shared"),
} as const;

export function WorkTeamMembers({
  scope,
  compact = false,
  onOpenTask,
  onEditMember,
}: {
  scope: ProjectWorkScope;
  compact?: boolean;
  onOpenTask: (id: ProjectWorkTaskId) => void;
  /** Absent while the team can't be changed here; each card then hides its edit button. */
  onEditMember?: (role: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { roster, members, roles, view, records } = useWorkTeamRoster(scope);
  const catalog = useWorkHarnessCatalog(scope.environmentId);
  /** Provider, model and effort, e.g. "Claude · Claude Opus 5.5 · High". */
  const routeLabel = (profile: NonNullable<(typeof roster)[number]["profile"]>) =>
    workRouteLabel(catalog, {
      // Roles from before members chose a provider ran on their model's team policy.
      harnessInstanceId:
        profile.harnessInstanceId ??
        records
          .flatMap((record) => (record.kind === "limits" && "model" in record ? [record] : []))
          .filter((record) => record.model === profile.model)
          // A disabled team keeps its policies disabled; the newest still names its provider.
          .sort((a, b) => b.generation - a.generation)[0]?.harnessInstanceId,
      model: profile.model,
      options: profile.options,
    });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <WorkRecordsNotice set={members} subject="team members" />
      <WorkRecordsNotice set={roles} subject="role profiles" />
      {roster.length === 0 && members.complete ? (
        <WorkEmpty
          title={gt("No team yet")}
          detail={gt("Set up a team to give each role a name and a model.")}
        />
      ) : null}
      {compact && roster.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-3">
          {roster.map((member) => {
            const taskId = member.taskId as ProjectWorkTaskId | undefined;
            const line = (
              <>
                <span className="font-medium text-foreground">{member.name}</span>
                {taskId ? (
                  <span className="text-muted-foreground">
                    {" "}
                    <ActivityTaskTitle scope={scope} taskId={taskId} />
                  </span>
                ) : null}
              </>
            );
            return (
              <li
                key={member.recordId}
                data-agent-card=""
                className="flex min-w-0 items-start gap-2.5"
              >
                <WorkMemberAvatar member={member} />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {taskId ? (
                    <button
                      type="button"
                      className="min-w-0 truncate rounded-sm text-left text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      onClick={() => onOpenTask(taskId)}
                    >
                      {line}
                    </button>
                  ) : (
                    <p className="truncate text-sm">{line}</p>
                  )}
                  <WorkMeta className="truncate">{m(workStateLabel(member.role))}</WorkMeta>
                </div>
                <WorkStatus
                  state={member.activity.state}
                  label={m(member.activity.label)}
                  tone={member.activity.tone}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
      {compact ? null : (
        <div className="grid min-w-0 gap-3 @xl/work:grid-cols-2 @4xl/work:grid-cols-3 @6xl/work:grid-cols-4">
          {roster.map((member) => {
            const profile = member.profile;
            const specialty =
              PROJECT_TEAM_PRESETS[member.role as keyof typeof PROJECT_TEAM_PRESETS]?.specialty;
            return (
              <article
                key={member.recordId}
                data-agent-card=""
                className="flex min-w-0 flex-col rounded-xl border border-border/70 bg-card shadow-xs"
              >
                <div className="flex min-w-0 items-start gap-3 p-4 pb-3">
                  <WorkMemberAvatar member={member} large play />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <h3 className="truncate text-sm font-semibold">{member.name}</h3>
                      {member.coordinator ? (
                        <Badge size="sm" variant="info">
                          <T>Leads</T>
                        </Badge>
                      ) : null}
                    </div>
                    <WorkMeta className="truncate">{m(workStateLabel(member.role))}</WorkMeta>
                  </div>
                  <span className="shrink-0 pt-0.5">
                    <WorkStatus
                      state={member.activity.state}
                      label={m(member.activity.label)}
                      tone={member.activity.tone}
                    />
                  </span>
                  {onEditMember ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            className="-me-1.5 -mt-0.5 shrink-0"
                            aria-label={gt("Edit {name}", { name: member.name })}
                            onClick={() => onEditMember(member.role)}
                          />
                        }
                      >
                        <PencilIcon />
                      </TooltipTrigger>
                      <TooltipPopup>{gt("Edit {name}", { name: member.name })}</TooltipPopup>
                    </Tooltip>
                  ) : null}
                </div>
                {specialty ? (
                  <p className="line-clamp-2 min-h-[2lh] px-4 text-xs leading-relaxed text-muted-foreground">
                    {specialty}
                  </p>
                ) : null}
                <dl className="mx-4 mt-3 mb-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-border/60 pt-3 text-xs">
                  <dt className="text-muted-foreground">
                    <T>Model</T>
                  </dt>
                  <dd className="m-0 truncate text-foreground/80">
                    {profile ? routeLabel(profile) : gt("Unavailable")}
                  </dd>
                  <dt className="text-muted-foreground">
                    <T>Memory</T>
                  </dt>
                  <dd className="m-0 truncate text-foreground/80">
                    {profile
                      ? m(
                          MEMORY_LABELS[profile.memoryAccess as keyof typeof MEMORY_LABELS] ??
                            workStateLabel(profile.memoryAccess),
                        )
                      : gt("Unknown")}
                  </dd>
                  {profile ? (
                    <>
                      <dt className="text-muted-foreground">
                        <T>Access</T>
                      </dt>
                      <dd className="m-0 truncate text-foreground/80">
                        {[
                          gt("{count, plural, one {{count} tool} other {{count} tools}}", {
                            count: profile.tools.length,
                          }),
                          gt("{count, plural, one {{count} skill} other {{count} skills}}", {
                            count: profile.skills.length,
                          }),
                          gt("depth {depth}", { depth: profile.delegationDepth }),
                        ].join(" · ")}
                      </dd>
                    </>
                  ) : null}
                </dl>
                {/* The footer is the member's task; their status sits in the header. */}
                <div className="mt-auto flex min-h-11 min-w-0 items-center border-t border-border/60 px-2 py-1.5">
                  {member.taskId ? (
                    <WorkTaskLink
                      scope={scope}
                      taskId={member.taskId as ProjectWorkTaskId}
                      onOpen={onOpenTask}
                    />
                  ) : (
                    <WorkMeta className="px-2">
                      <T>No task</T>
                    </WorkMeta>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
      {view.status !== "ready" ? <WorkNotice view={view} subject="worker activity" /> : null}
    </div>
  );
}

export function WorkTeamRail({
  scope,
  onManage,
  onOpenTask,
}: {
  scope: ProjectWorkScope;
  onManage: () => void;
  onOpenTask: (id: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const { records, limits, roles, members, roster } = useWorkTeamRoster(scope);
  const recorded = [limits, roles, members].every((set) => set.complete)
    ? recordedTeamConfiguration(records)
    : null;
  return (
    <section aria-label={gt("Your team")} className="flex min-w-0 flex-col gap-3">
      <WorkPaneHeading
        title={gt("Agents")}
        detail={
          recorded?.kind === "configured" && !recorded.values.enabled
            ? gt("team disabled")
            : roster.length > 0
              ? gt("{count} on this project", { count: roster.length })
              : undefined
        }
        actions={
          <Button size="xs" variant="ghost" onClick={onManage}>
            <T>Manage team</T>
          </Button>
        }
      />
      <WorkTeamMembers scope={scope} compact onOpenTask={onOpenTask} />
    </section>
  );
}
