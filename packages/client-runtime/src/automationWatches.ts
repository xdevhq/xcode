import type { ScopedThreadRef, ThreadCiRunWatch, ThreadPullRequestKey } from "@xcode/contracts";
import type { EnvironmentThreadShell } from "./state/models.ts";

export type AutomationWatch = {
  readonly key: string;
  readonly thread: ScopedThreadRef;
  readonly threadTitle: string;
  readonly title: string;
} & (
  | { readonly type: "ci"; readonly watchId: ThreadCiRunWatch["id"] }
  | { readonly type: "pr"; readonly pullRequest: ThreadPullRequestKey }
);

export function activeAutomationWatches(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  include: (thread: EnvironmentThreadShell) => boolean,
): ReadonlyArray<AutomationWatch> {
  const watches: AutomationWatch[] = [];
  for (const shell of shells) {
    if (!(
      (shell.ciRuns?.length ?? 0) > 0 || shell.pullRequests.some((link) => link.watch !== undefined)
    ))
      continue;
    if (!include(shell)) continue;
    const thread = { environmentId: shell.environmentId, threadId: shell.id };
    const threadTitle = shell.title;
    const key = JSON.stringify([thread.environmentId, thread.threadId]);
    for (const run of shell.ciRuns ?? []) {
      watches.push({
        type: "ci",
        key: `${key}:ci:${run.id}`,
        thread,
        threadTitle,
        title: run.name ?? run.workflow ?? run.repository,
        watchId: run.id,
      });
    }
    for (const pullRequest of shell.pullRequests) {
      if (pullRequest.watch === undefined) continue;
      const { host, repository, number } = pullRequest;
      watches.push({
        type: "pr",
        key: `${key}:pr:${host}:${repository}:${number}`,
        thread,
        threadTitle,
        title: pullRequest.snapshot?.title ?? `${repository} #${number}`,
        pullRequest: { host, repository, number },
      });
    }
  }
  return watches;
}
