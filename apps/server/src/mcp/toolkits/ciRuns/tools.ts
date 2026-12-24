import {
  IsoDateTime,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@xcode/contracts";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as CiRunWatchService from "../../../ciRuns/CiRunWatchService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Orchestrator.OrchestratorV2,
  ProjectService.ProjectService,
  CiRunWatchService.CiRunWatchService,
];

const ThreadTarget = {
  threadId: Schema.optional(
    ThreadId.annotate({ description: "Thread to wake. Default: this thread." }),
  ),
};

export class CiRunThreadRequiredError extends Schema.TaggedError<CiRunThreadRequiredError>()(
  "CiRunThreadRequiredError",
  {},
) {
  override get message(): string {
    return "Pass threadId: this MCP client is not running inside an X Code thread.";
  }
}

export const CiRunToolError = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  CiRunThreadRequiredError,
  CiRunWatchService.CiRunWatchTargetError,
  CiRunWatchService.CiRunWatchFailedError,
]);

export const WatchCiRunResult = Schema.Struct({
  status: Schema.Literals(["watching", "finished"]),
  watchId: Schema.optional(Schema.String),
  runId: Schema.NullOr(Schema.Int),
  name: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  conclusion: Schema.NullOr(Schema.String),
  next: Schema.String,
});

const WatchCiRunTool = Tool.make("watch_ci_run", {
  description:
    "Wait for one GitHub Actions run that no watched PR covers, such as a release, deploy or push to main. X Code wakes this thread once when it finishes. After this call, end your turn: no polling, sleep or gh run watch. A finished run returns its result at once. For a PR's checks use watch_pull_request. Not for X Code's own workflows.",
  parameters: Schema.Struct({
    ...ThreadTarget,
    url: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "The run's web URL. Preferred." }),
    ),
    runId: Schema.optional(PositiveInt),
    workflow: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "With commit, when you have no run ID yet, as after a push or gh workflow run: the GitHub workflow's name or file, such as release.yml.",
      }),
    ),
    commit: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Full SHA the run is for." }),
    ),
    since: Schema.optional(
      IsoDateTime.annotate({
        description:
          "Ignore runs created before this, so an older run of the same commit is not taken for yours. Default: 10 minutes ago.",
      }),
    ),
    repository: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "owner/repo. Default: this project's repository.",
      }),
    ),
  }),
  success: WatchCiRunResult,
  failure: CiRunToolError,
  dependencies,
})
  .annotate(Tool.Title, "Watch CI run")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const UnwatchCiRunTool = Tool.make("unwatch_ci_run", {
  description: "Stop waiting for a CI run. The run itself continues.",
  parameters: Schema.Struct({
    ...ThreadTarget,
    watchId: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "From watch_ci_run. Default: every CI run this thread watches.",
      }),
    ),
  }),
  success: Schema.Struct({ stopped: Schema.Array(Schema.String) }),
  failure: CiRunToolError,
  dependencies,
})
  .annotate(Tool.Title, "Stop watching CI run")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const CiRunsToolkit = Toolkit.make(WatchCiRunTool, UnwatchCiRunTool);
