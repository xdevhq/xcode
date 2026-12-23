import { CloudOffIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { WorkReadView } from "./useWorkRead";
import type { WorkPageView, WorkRecordsView } from "./useWorkRecords";
import { WorkMeta, WorkRow } from "./WorkLayout";

/** What a notice can be about. A closed list, so every subject has a translation. */
const SUBJECTS = {
  activity: msg("activity"),
  attention: msg("attention"),
  decisions: msg("decisions"),
  "delivery history": msg("delivery history"),
  issues: msg("issues"),
  knowledge: msg("knowledge"),
  "knowledge history": msg("knowledge history"),
  memory: msg("memory"),
  "memory sources": msg("memory sources"),
  messages: msg("messages"),
  missions: msg("missions"),
  "project health": msg("project health"),
  "remembered facts": msg("remembered facts"),
  "reviewed inputs": msg("reviewed inputs"),
  "role profiles": msg("role profiles"),
  "shared memory": msg("shared memory"),
  tasks: msg("tasks"),
  "team activity": msg("team activity"),
  "team limits": msg("team limits"),
  "team members": msg("team members"),
  "the audit log": msg("the audit log"),
  "the board": msg("the board"),
  "the brief": msg("the brief"),
  "the check": msg("the check"),
  "the graph": msg("the graph"),
  "the roadmap": msg("the roadmap"),
  "the task": msg("the task"),
  "the trace": msg("the trace"),
  "this task": msg("this task"),
  "this task's questions": msg("this task's questions"),
  "this task's reviewed result": msg("this task's reviewed result"),
  "this task's team records": msg("this task's team records"),
  "worker activity": msg("worker activity"),
} as const;
export type WorkSubject = keyof typeof SUBJECTS;

const PAGER_NOUNS = {
  Activity: msg("Activity"),
  Decisions: msg("Decisions"),
  Entries: msg("Entries"),
  Events: msg("Events"),
  Issues: msg("Issues"),
  Messages: msg("Messages"),
  Missions: msg("Missions"),
  Tasks: msg("Tasks"),
} as const;

function RetryAction({ onRetry }: { onRetry: () => void }) {
  return (
    <AlertAction>
      <Button size="xs" variant="outline" onClick={onRetry}>
        <T>Retry</T>
      </Button>
    </AlertAction>
  );
}

/** Truthful read state for one Work view: loading, error, disconnected or stale. */
export function WorkNotice({ view, subject: about }: { view: WorkReadView; subject: WorkSubject }) {
  const gt = useGT();
  const m = useMessages();
  const subject = m(SUBJECTS[about]);
  const hasValue = view.value !== null;
  if (view.status === "loading" && !hasValue)
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-3.5" />
        {gt("Loading {subject}…", { subject })}
      </p>
    );
  if (view.status === "disconnected")
    return (
      <Alert variant="warning" role="status">
        <CloudOffIcon />
        <AlertTitle>
          <T>Disconnected</T>
        </AlertTitle>
        <AlertDescription>
          {hasValue
            ? gt(
                "Showing the last loaded {subject}. Changes are off until this environment reconnects.",
                { subject },
              )
            : gt("Reconnect this environment to load {subject}.", { subject })}
        </AlertDescription>
      </Alert>
    );
  if (view.error !== null && !hasValue)
    return (
      <Alert variant="error">
        <TriangleAlertIcon />
        <AlertTitle>{gt("Couldn't load {subject}", { subject })}</AlertTitle>
        <AlertDescription>{view.error}</AlertDescription>
        <RetryAction onRetry={view.retry} />
      </Alert>
    );
  if (view.status === "stale")
    return (
      <Alert variant="info" role="status">
        <InfoIcon />
        <AlertDescription>
          {view.error ??
            gt("{status}. Showing the last loaded {subject}.", {
              status: m(view.label ?? msg("Work may be stale")),
              subject,
            })}
        </AlertDescription>
        {view.error !== null ? <RetryAction onRetry={view.retry} /> : null}
      </Alert>
    );
  return null;
}

/** State of a complete record set: loading, failed, truncated, disconnected or catching up. */
export function WorkRecordsNotice({
  set,
  subject: about,
}: {
  set: WorkRecordsView;
  subject: WorkSubject;
}) {
  const gt = useGT();
  const m = useMessages();
  const subject = m(SUBJECTS[about]);
  if (set.status === "disconnected")
    return (
      <Alert variant="warning" role="status">
        <CloudOffIcon />
        <AlertDescription>
          {set.complete
            ? gt(
                "Showing the last loaded {subject}. Changes are off until this environment reconnects.",
                { subject },
              )
            : gt("Reconnect this environment to load {subject}.", { subject })}
        </AlertDescription>
      </Alert>
    );
  if (set.truncated)
    return (
      <Alert variant="warning" role="status">
        <TriangleAlertIcon />
        <AlertDescription>
          {gt(
            "There are more {subject} than Work can check at once. Nothing is inferred from a partial list, so changes that depend on them stay off.",
            { subject },
          )}
        </AlertDescription>
      </Alert>
    );
  if (set.failed)
    return (
      <Alert variant="error">
        <TriangleAlertIcon />
        <AlertDescription>
          {set.complete
            ? gt("Couldn't load all {subject}. Showing the last complete set.", { subject })
            : gt("Couldn't load all {subject}. Changes that depend on them are off.", { subject })}
        </AlertDescription>
        <RetryAction onRetry={set.retry} />
      </Alert>
    );
  if (!set.complete)
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-3.5" />
        {gt("Loading {subject}…", { subject })}
      </p>
    );
  if (set.status !== "ready")
    return (
      <Alert variant="info" role="status">
        <InfoIcon />
        <AlertDescription>{gt("Checking for newer {subject}.", { subject })}</AlertDescription>
      </Alert>
    );
  return null;
}

/** Position and Next/Previous for one bounded window of a collection. */
export function WorkPager({
  pager,
  noun,
}: {
  pager: Pick<WorkPageView, "window" | "next" | "previous">;
  noun: keyof typeof PAGER_NOUNS;
}) {
  const gt = useGT();
  const m = useMessages();
  const { window } = pager;
  if (window.previousOffset === null && window.nextOffset === null) return null;
  return (
    <WorkRow className="flex-row items-center justify-between gap-2 py-2">
      <WorkMeta className="tabular-nums">
        {window.to < window.from
          ? gt("No more {noun}", { noun: m(PAGER_NOUNS[noun]) })
          : `${m(PAGER_NOUNS[noun])} ${window.from}–${window.to}`}
      </WorkMeta>
      <div className="flex gap-1.5">
        <Button
          size="xs"
          variant="ghost"
          disabled={window.previousOffset === null}
          onClick={pager.previous}
        >
          <T>Previous</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={window.nextOffset === null}
          onClick={pager.next}
        >
          <T>Next</T>
        </Button>
      </div>
    </WorkRow>
  );
}

/** A form opened against an older revision keeps its text until the user reviews again. */
export function WorkReviewChanged({ onReview }: { onReview: () => void }) {
  return (
    <Alert variant="warning" role="status">
      <InfoIcon />
      <AlertDescription>
        <T>
          This changed while you were reviewing it. Your input is kept; check the current revision
          before sending.
        </T>
      </AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={onReview}>
          <T>Review current revision</T>
        </Button>
      </AlertAction>
    </Alert>
  );
}
