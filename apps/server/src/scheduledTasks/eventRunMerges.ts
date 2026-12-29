import type { OrchestrationV2TurnItem, ProjectId } from "@xcode/contracts";
import { isOrchestrationV2WorkActive } from "@xcode/contracts";
import { commandIndicatesFailure, compactDynamicToolOutput } from "@xcode/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import * as AgentPullRequestEnds from "../orchestration-v2/AgentPullRequestEnds.ts";
import { changeRequestsClosedBy } from "../sourceControl/sourceControlDefinitions.ts";
import {
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

export interface MergedPullRequest {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

type StoredItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "command_execution" | "dynamic_tool" }
> & { readonly startedAt: unknown; readonly completedAt: unknown };

interface MergeCall {
  readonly item: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly projectId: ProjectId;
  readonly links: string | null;
}

/** Auto-merge and merge queues land a pull request after the call that asked for it. */
const LOOKBACK = { days: 7 } as const;
/** Covers the host's whole-second merge times and small clock differences. */
const CLOCK_SKEW_MS = 5_000;

// Only GitHub lists merges for triggers.
const MERGE_COMMAND = /\bgh\s+(?:pr|stack)\s+merge\b/u;
const COMMAND_REPOSITORY =
  /([\w.-]+\/[\w.-]+)\/pull\/\d+|(?:\s-R\s*|\s--repo[=\s]\s*)["']?(?:https?:\/\/)?(?:[\w.-]+\/)?([\w.-]+\/[\w.-]+)/u;

/** The pull requests a call merges, and the repository it spells out, if it does. */
const mergeTarget = (item: StoredItem) => {
  if (item.type === "command_execution") {
    if (!MERGE_COMMAND.test(item.input)) return undefined;
    const [, fromUrl, fromFlag] = COMMAND_REPOSITORY.exec(item.input) ?? [];
    return { named: changeRequestsClosedBy(item.input), repository: fromUrl ?? fromFlag };
  }
  return AgentPullRequestEnds.mergeToolCall(item.toolName, item.input);
};

// Some providers report a call that failed as completed.
const failed = (item: StoredItem) =>
  item.status !== "completed" ||
  (item.type === "command_execution"
    ? commandIndicatesFailure(item)
    : compactDynamicToolOutput(item.output, item.toolName)?.isError === true);

const madeMerge = (
  call: MergeCall,
  merged: MergedPullRequest,
  projectIds: ReadonlyArray<ProjectId>,
  mergedAt: number,
) => {
  const item: StoredItem = JSON.parse(call.item);
  const target = mergeTarget(item);
  if (target === undefined || call.startedAt === null) return false;
  const { named, repository } = target;
  if (named !== "any" && !named.has(merged.number)) return false;
  if (repository !== undefined && repository.toLowerCase() !== merged.repository.toLowerCase()) {
    return false;
  }
  if (Date.parse(call.startedAt) > mergedAt + CLOCK_SKEW_MS) return false;
  const running =
    call.completedAt === null
      ? isOrchestrationV2WorkActive(item.status)
      : Date.parse(call.completedAt) >= mergedAt - CLOCK_SKEW_MS;
  // A command can merge and still fail, as `gh pr merge --delete-branch` does in a worktree. Past
  // its end, only a call that succeeded can have asked the host to merge later.
  if (!running && failed(item)) return false;
  const links = visibleThreadPullRequests(call.links === null ? [] : JSON.parse(call.links));
  if (links.some((link) => threadPullRequestKeysEqual(link, merged))) return true;
  if (named !== "any") return repository !== undefined || projectIds.includes(call.projectId);
  // Nothing says which pull request this was, so only its timing can.
  return running && links.length === 0 && projectIds.includes(call.projectId);
};

/**
 * Whether a run an event started merged this pull request, read from the run's own tool calls:
 * the host only knows the account, which the user's own merges share. Work X Code resumes after the
 * run, such as a wake when CI passes, counts as part of it until someone else sends a message.
 */
export const mergedByEventRun = Effect.fn("eventRunMerges.mergedByEventRun")(function* (
  sql: SqlClient.SqlClient,
  merged: MergedPullRequest,
  projectIds: ReadonlyArray<ProjectId>,
  mergedAt: number,
) {
  const at = DateTime.makeUnsafe(mergedAt);
  const calls = yield* sql<MergeCall>`
    WITH RECURSIVE event_runs(run_id, thread_id, ordinal) AS (
      SELECT run_id, thread_id, ordinal FROM orchestration_v2_projection_runs
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*'
        AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*:event:*'
        AND requested_at >= ${DateTime.formatIso(DateTime.subtract(at, LOOKBACK))}
      UNION
      SELECT run.run_id, run.thread_id, run.ordinal
      FROM event_runs AS origin
      JOIN orchestration_v2_projection_runs AS run ON run.thread_id = origin.thread_id
      LEFT JOIN orchestration_v2_projection_messages AS message
        ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
      WHERE origin.run_id IN (
        json_extract(run.payload_json, '$.restartContinuationOfRunId'),
        json_extract(run.payload_json, '$.usageLimitContinuationOfRunId'),
        json_extract(run.payload_json, '$.manualContinuationOfRunId')
      ) OR (
        run.ordinal = origin.ordinal + 1
        AND json_extract(message.payload_json, '$.createdBy') = 'agent'
        AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
      )
    )
    SELECT item.payload_json AS item,
      json_extract(item.payload_json, '$.startedAt') AS "startedAt",
      json_extract(item.payload_json, '$.completedAt') AS "completedAt",
      thread.project_id AS "projectId",
      json_extract(thread.payload_json, '$.pullRequests') AS links
    FROM event_runs
    JOIN orchestration_v2_projection_turn_items AS item ON item.run_id = event_runs.run_id
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = event_runs.thread_id
    WHERE (item.type = 'command_execution' AND json_extract(item.payload_json, '$.input') LIKE '%merge%')
      OR (item.type = 'dynamic_tool'
        AND json_extract(item.payload_json, '$.toolName') LIKE '%pull_request_merge%')
  `;
  return calls.some((call) => madeMerge(call, merged, projectIds, mergedAt));
});
