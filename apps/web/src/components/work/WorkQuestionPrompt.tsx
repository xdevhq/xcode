import { asProjectTeamRecord, type ProjectWorkScope } from "@xcode/client-runtime/project-work";
import { recordsOfKind } from "@xcode/client-runtime/project-work-presentation";
import type { ProjectWorkTaskId } from "@xcode/contracts";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { WorkFormStatus, WorkMeta, WorkRow } from "./WorkLayout";
import { WorkNotice, WorkRecordsNotice } from "./WorkNotice";
import { WorkStatus } from "./WorkStatus";
import type { WorkRosterMember } from "./WorkTaskAssignee";
import { WorkTaskLink } from "./WorkTaskRefs";
import { QuestionRow } from "./WorkTaskTeam";
import { useWorkRecords } from "./useWorkRecords";
import { useWorkTaskSurface } from "./useWorkTaskSurface";
import type { WorkWriter } from "./useWorkWriter";

/**
 * A pending question from the supervision summary. The summary carries no
 * bodies, so the text comes from the task's questions; answering loads the
 * whole task so the answer binds to the revision on screen.
 */
export function WorkQuestionPrompt({
  scope,
  questionId,
  taskId,
  sender,
  writer,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly questionId: string;
  readonly taskId: ProjectWorkTaskId;
  readonly sender: WorkRosterMember | undefined;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const [answering, setAnswering] = useState(false);
  const questions = useWorkRecords(scope.environmentId, {
    projectId: scope.projectId,
    operation: "foundation-records",
    recordKind: "question",
    taskId,
  });
  const question = recordsOfKind(
    questions.records.flatMap((value) => {
      const record = asProjectTeamRecord(value);
      return record === null ? [] : [record];
    }),
    "question",
  ).find((entry) => entry.recordId === questionId);
  const name = sender?.name ?? gt("A team member");

  if (answering) {
    return (
      <div className="flex min-w-0 flex-col">
        <WorkQuestionAnswer
          scope={scope}
          questionId={questionId}
          taskId={taskId}
          sender={sender}
          writer={writer}
        />
        <div className="flex min-w-0 items-center gap-2 px-1 pb-2 sm:px-2">
          <div className="min-w-0 flex-1">
            <WorkTaskLink scope={scope} taskId={taskId} onOpen={onOpenTask} />
          </div>
          <Button size="xs" variant="ghost" onClick={() => setAnswering(false)}>
            <T>Close</T>
          </Button>
        </div>
      </div>
    );
  }
  return (
    <WorkRow className="gap-2 py-3.5">
      <div className="flex items-center gap-2">
        <WorkStatus state="waiting" label={gt("Answer needed")} tone="warning" />
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          <T>
            <Var>{name}</Var> asks
          </T>
        </span>
        <Button size="xs" variant="outline" onClick={() => setAnswering(true)}>
          <T>Answer</T>
        </Button>
      </div>
      {question ? (
        <p className="line-clamp-3 text-sm whitespace-pre-wrap break-words">{question.body}</p>
      ) : (
        <WorkMeta>
          <T>
            <Var>{name}</Var> is waiting for your answer.
          </T>
        </WorkMeta>
      )}
      {question && question.choices.length > 0 ? (
        <WorkMeta className="truncate">
          <T>
            Options: <Var>{question.choices.join(" · ")}</Var>
          </T>
        </WorkMeta>
      ) : null}
      <WorkTaskLink scope={scope} taskId={taskId} onOpen={onOpenTask} />
    </WorkRow>
  );
}

/** The question with its choices and an answer field. */
export function WorkQuestionAnswer({
  scope,
  questionId,
  taskId,
  sender,
  writer,
}: {
  readonly scope: ProjectWorkScope;
  readonly questionId: string;
  readonly taskId: ProjectWorkTaskId;
  readonly sender: WorkRosterMember | undefined;
  readonly writer: WorkWriter;
}) {
  const gt = useGT();
  const { contextView, records, surface } = useWorkTaskSurface(scope, taskId, writer);
  if (surface === null)
    return (
      <WorkRow>
        <WorkNotice view={contextView} subject="this task" />
        <WorkRecordsNotice set={records} subject="this task's questions" />
        {contextView.status === "ready" && records.complete ? (
          <WorkMeta>
            <T>This task isn't in this project, or it was removed.</T>
          </WorkMeta>
        ) : null}
      </WorkRow>
    );
  const question = recordsOfKind(surface.records, "question").find(
    (entry) => entry.recordId === questionId,
  );
  if (question === undefined || question.status !== "pending")
    return (
      <WorkRow>
        <WorkFormStatus
          tone="muted"
          message={
            question?.status === "answered"
              ? gt("Answered: {answer}", { answer: question.answer ?? "" })
              : gt("This question is no longer waiting for an answer.")
          }
        />
      </WorkRow>
    );
  return <QuestionRow surface={surface} question={question} sender={sender} />;
}
