import type { OrchestrationV2Notification, ThreadCiRunWatch } from "@xcode/contracts";
import type { ProviderCiRun } from "@xcode/source-control-core/server/PullRequestProvider";

/** Matches `xcode_workflow_v2_projection_threads_ci_runs_idx`; readers must spell it the same. */
export const CI_RUN_WATCH_CONDITION = `deleted_at IS NULL AND archived_at IS NULL
  AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.ciRuns[0]') END) IS NOT NULL`;

export interface CiRunWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

export type CiRunWatchEnd = "expired" | "unreadable" | "not-found";

const wake = (
  text: string,
  outcome: OrchestrationV2Notification["outcome"],
  summary: string,
): CiRunWatchWake => ({
  text,
  notification: { source: { kind: "monitor" }, outcome, summary },
});

const labelOf = (watch: ThreadCiRunWatch) =>
  watch.name ?? (watch.runId === undefined ? (watch.workflow ?? "the run") : `run ${watch.runId}`);

export function ciRunFinishedWake(run: ProviderCiRun): CiRunWatchWake {
  const conclusion = run.conclusion?.replaceAll("_", " ") ?? "no conclusion";
  const passed = run.conclusion === "success";
  return wake(
    `CI run "${run.name}" finished: ${conclusion} (${run.url}). X Code stopped watching it.`,
    passed
      ? "completed"
      : run.conclusion === "skipped" || run.conclusion === "neutral"
        ? "updated"
        : "failed",
    `${run.name}: ${conclusion}`,
  );
}

export function ciRunEndedWake(watch: ThreadCiRunWatch, reason: CiRunWatchEnd): CiRunWatchWake {
  const label = labelOf(watch);
  const link = watch.url === undefined ? watch.repository : watch.url;
  switch (reason) {
    case "expired":
      return wake(
        `X Code stopped watching CI run "${label}" (${link}) because it had not finished after 24 hours. Check it yourself, and call watch_ci_run again only if it is still worth waiting for.`,
        "failed",
        `${label}: stopped watching after 24 hours`,
      );
    case "unreadable":
      return wake(
        `X Code stopped watching CI run "${label}" (${link}) because it failed to read it from the host several times in a row. Check it yourself, and call watch_ci_run again only if it is still running.`,
        "failed",
        `${label}: stopped watching, could not read it`,
      );
    case "not-found":
      return wake(
        `X Code stopped waiting for a "${label}" run in ${watch.repository} because none appeared for commit ${watch.headSha?.slice(0, 7) ?? "that commit"} within 10 minutes. Check that the workflow exists and runs for that commit.`,
        "failed",
        `${label}: no run appeared`,
      );
  }
}
