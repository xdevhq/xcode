import type { ProjectWorkTaskId } from "@xcode/contracts";

import { useWorkRead } from "./useWorkRead";
import { useWorkTeamRoster } from "./useWorkTeamRoster";
import { useWorkWriter } from "./useWorkWriter";
import type { ProjectRef } from "./workHomeShared";
import { WorkQuestionAnswer } from "./WorkQuestionPrompt";

/** The question this task's agent is waiting on, answered in place. */
export function WorkTaskQuestion({
  project,
  taskId,
}: {
  readonly project: ProjectRef;
  readonly taskId: ProjectWorkTaskId;
}) {
  const scope = { ...project, checkoutPath: "" };
  const writer = useWorkWriter(project.environmentId);
  const { roster } = useWorkTeamRoster(scope);
  const view = useWorkRead(project.environmentId, {
    projectId: project.projectId,
    operation: "supervision",
  });
  const summary = view.special?.operation === "supervision" ? view.special.value : null;
  const questions = summary?.availability === "available" ? summary.questions.items : [];
  const question = questions.flatMap((item) =>
    "taskId" in item && item.taskId === taskId ? [item] : [],
  )[0];
  if (question === undefined) return null;
  return (
    <div className="min-w-0 rounded-lg border border-warning/40 bg-warning-surface">
      <WorkQuestionAnswer
        scope={scope}
        questionId={question.recordId}
        taskId={taskId}
        sender={roster.find((member) => member.recordId === question.senderId)}
        writer={writer}
      />
    </div>
  );
}
