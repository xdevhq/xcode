import {
  asProjectTeamRecord,
  type ProjectWorkScope,
  type ProjectWorkSelection,
} from "@xcode/client-runtime/project-work";
import { msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";
import type { ProjectTeamRecordRead, ProjectWorkTaskId } from "@xcode/contracts";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  WorkFormStatus,
  WorkMeta,
  WorkPaneHeading,
  WorkRow,
  WorkSection,
  WorkTime,
} from "./WorkLayout";
import { WorkNotice, WorkPager } from "./WorkNotice";
import { workWriteBlockedReason } from "./useWorkRead";
import { useWorkPage } from "./useWorkRecords";
import type { WorkWriter } from "./useWorkWriter";
import {
  makeMessageAttentionIntent,
  messageActions,
  openMessages,
  type WorkMessageAction,
  type WorkMessageRecord,
} from "@xcode/client-runtime/project-work-presentation";
import { WorkQuestionPrompt } from "./WorkQuestionPrompt";
import { WorkTaskLink } from "./WorkTaskRefs";
import { WorkStatus } from "./WorkStatus";
import { WorkMemberAvatar } from "./WorkMemberAvatar";
import { useWorkTeamRoster } from "./useWorkTeamRoster";
import { newCommandId } from "./workTaskSurface";

/** Questions, blockers and decisions waiting on the user, one card each. */
export function WorkSupervision({
  scope,
  writer,
  count,
  onOpenTask,
  children,
}: {
  readonly scope: ProjectWorkScope;
  readonly writer: WorkWriter;
  readonly count: number;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { summary, view, roster } = useWorkTeamRoster(scope);
  const questions = summary?.questions.items ?? [];
  const blockers = summary?.blockers.items ?? [];
  const recovery = (summary?.bindings.items ?? []).filter((b) => b.status === "quarantined");
  return (
    <section aria-label={gt("Needs you")} className="flex min-w-0 flex-col gap-2">
      <WorkPaneHeading
        title={gt("Needs you")}
        detail={count > 0 ? String(count) : undefined}
        actions={
          <WorkMeta>
            <T>Answer here, or open the task.</T>
          </WorkMeta>
        }
      />
      {count === 0 && summary !== null ? (
        <WorkMeta>
          <T>Nothing needs you right now.</T>
        </WorkMeta>
      ) : null}
      <div className="flex min-w-0 flex-col gap-2 *:rounded-lg *:border *:border-border/60 *:bg-card/40">
        {view.status !== "ready" ? (
          <WorkRow>
            <WorkNotice view={view} subject="team activity" />
          </WorkRow>
        ) : null}
        {summary === null && view.status === "ready" ? (
          <WorkRow>
            <WorkMeta>
              <T>Team activity isn't available on this environment.</T>
            </WorkMeta>
          </WorkRow>
        ) : null}
        {questions.map((question) =>
          "taskId" in question ? (
            <WorkQuestionPrompt
              key={question.recordId}
              scope={scope}
              questionId={question.recordId}
              taskId={question.taskId as ProjectWorkTaskId}
              sender={roster.find((m) => m.recordId === question.senderId)}
              writer={writer}
              onOpenTask={onOpenTask}
            />
          ) : null,
        )}
        {blockers.map((blocker) => (
          <WorkRow key={blocker.recordId} className="gap-2 py-3.5">
            <WorkStatus
              state="blocked"
              label={gt("Waiting on {resolver}", { resolver: m(blocker.resolver) })}
            />
            <WorkTaskLink
              scope={scope}
              taskId={blocker.taskId as ProjectWorkTaskId}
              onOpen={onOpenTask}
            />
            <WorkMeta>{blocker.reason}</WorkMeta>
          </WorkRow>
        ))}
        {recovery.map((binding) =>
          "taskId" in binding ? (
            <WorkRow key={binding.recordId}>
              <WorkStatus state="quarantined" label={gt("Worker needs recovery")} />
              <WorkTaskLink
                scope={scope}
                taskId={binding.taskId as ProjectWorkTaskId}
                onOpen={onOpenTask}
              />
            </WorkRow>
          ) : null,
        )}
        {summary &&
        (summary.questions.hasMore || summary.blockers.hasMore || summary.bindings.hasMore) ? (
          <WorkRow>
            <WorkMeta>
              <T>This summary is bounded. Open a task to see its full activity.</T>
            </WorkMeta>
          </WorkRow>
        ) : null}
        {children}
      </div>
    </section>
  );
}

const ACTION_LABEL: Record<WorkMessageAction, string> = {
  acknowledge: msg("Mark seen"),
  resolve: msg("Resolve"),
};

/** Messages from workers that still need a human, one page at a time. */
export function WorkInbox({
  scope,
  writer,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const { roster } = useWorkTeamRoster(scope);
  const pager = useWorkPage(
    scope.environmentId,
    { projectId: scope.projectId, operation: "foundation-records", recordKind: "message" },
    16,
  );
  const page = pager.view.page;
  const records = (page?.items ?? []).flatMap((item): ProjectTeamRecordRead[] => {
    const record = asProjectTeamRecord(item.value);
    return record === null ? [] : [record];
  });
  const messages = openMessages(records);
  const blocked = workWriteBlockedReason(pager.view, writer.canWrite);
  const current: ProjectWorkSelection | null =
    page === null ? null : { ...scope, revision: page.revision, taskRevision: 0 };

  if (pager.view.status === "ready" && messages.length === 0 && pager.offset === 0) return null;
  return (
    <WorkSection
      title={gt("Inbox")}
      description={gt("Messages from workers. Resolving one closes it.")}
    >
      {pager.view.status !== "ready" ? (
        <WorkRow>
          <WorkNotice view={pager.view} subject="messages" />
        </WorkRow>
      ) : null}
      {messages.length === 0 && page !== null ? (
        <WorkRow>
          <WorkMeta>
            {pager.offset === 0 ? gt("No open messages.") : gt("No open messages on this page.")}
          </WorkMeta>
        </WorkRow>
      ) : null}
      {messages.map((message) => (
        <InboxRow
          key={message.recordId}
          message={message}
          sender={roster.find((member) => member.recordId === message.senderId)}
          current={current}
          blocked={blocked}
          writer={writer}
          onOpenTask={onOpenTask}
        />
      ))}
      <WorkPager pager={pager} noun="Messages" />
    </WorkSection>
  );
}

function InboxRow({
  message,
  sender,
  current,
  blocked,
  writer,
  onOpenTask,
}: {
  readonly message: WorkMessageRecord;
  readonly sender: ReturnType<typeof useWorkTeamRoster>["roster"][number] | undefined;
  readonly current: ProjectWorkSelection | null;
  readonly blocked: string | null;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const key = `message:${message.recordId}`;
  const act = (action: WorkMessageAction) => {
    if (current === null) return;
    void writer.submit(
      key,
      current,
      current,
      makeMessageAttentionIntent(
        {
          commandId: newCommandId(),
          projectId: current.projectId,
          expectedRevision: current.revision,
        },
        message,
        action,
      ),
    );
  };
  const actions = messageActions(message);
  return (
    <WorkRow>
      <div className="flex flex-wrap items-center gap-2">
        {sender ? <WorkMemberAvatar member={sender} /> : null}
        <span className="min-w-0 truncate text-sm font-medium">
          {sender?.name ?? gt("A team member")}
        </span>
        <Badge variant={message.status === "uncertain" ? "error" : "info"}>
          {message.status === "uncertain"
            ? gt("Delivery unknown")
            : message.status === "acknowledged"
              ? gt("Seen")
              : gt("New")}
        </Badge>
        <WorkMeta>
          <WorkTime value={message.updatedAt} />
        </WorkMeta>
      </div>
      <p className="text-sm whitespace-pre-wrap break-words">{message.body}</p>
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <span className="min-w-0 flex-1" />
        {message.taskId ? (
          <Button size="xs" variant="ghost" onClick={() => onOpenTask(message.taskId!)}>
            <T>Open task</T>
          </Button>
        ) : null}
        {actions.map((action) => (
          <Button
            key={action}
            size="xs"
            variant={action === "resolve" ? "default" : "outline"}
            disabled={blocked !== null || writer.pendingKey !== null || current === null}
            title={m(blocked) ?? undefined}
            onClick={() => act(action)}
          >
            {writer.pendingKey === key ? gt("Saving…") : m(ACTION_LABEL[action])}
          </Button>
        ))}
      </div>
      {message.status === "uncertain" ? (
        <WorkMeta>
          <T>Work can't confirm this reached its recipient, so it stays open.</T>
        </WorkMeta>
      ) : null}
      <WorkFormStatus message={writer.failureFor(key)} />
    </WorkRow>
  );
}
