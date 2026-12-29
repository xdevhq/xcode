import * as Channels from "../channels/ChannelService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AssistantEventBus } from "../assistants/AssistantEventBus.ts";
import { AssistantRoutineAuthorization } from "../assistants/AssistantRoutineAuthorization.ts";
import { AssistantError, AssistantRepository } from "../assistants/AssistantRepository.ts";
import { AssistantRoutineRepository } from "../assistants/AssistantRoutineRepository.ts";
import { AssistantRoutineMutation } from "../assistants/AssistantRoutineMutation.ts";
import { assertOrdinaryAssistantDestination } from "../assistants/AssistantGuards.ts";
import { assistantThreadIsCurrent } from "../assistants/AssistantThreadAuthority.ts";
import {
  canonicalProjectWorkPayload,
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  HARNESS_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  type RunId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskDeliveryTarget,
  TurnItemId,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  OrchestrationV2ThreadReference,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  managedRuntimeModeDenial,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
} from "@xcode/contracts";
import { SelfHostedRelayHookTarget } from "@xcode/contracts/selfHostedRelayHooks";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isSlashCommand } from "@xcode/shared/composerTrigger";
import { splitsSurrogatePair } from "@xcode/shared/assistantCitations";
import * as NodeSqliteClient from "@xcode/shared/nodeSqliteClient";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorV2,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Milestones from "../milestones/MilestoneHub.ts";
import { forkParked } from "../serverActivation.ts";
import type { RepoMergeEvent } from "../repoEvents/RepoMergePoller.ts";
import * as EventTriggers from "./ScheduledEventTriggers.ts";
import { backgroundWorkHoldsCompletion } from "@xcode/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootHarnessFailure,
  usageLimitContinuationChain,
  usageLimitRecoveryResetAt,
} from "@xcode/shared/orchestrationV2ThreadError";
import { MAX_OVERDUE_ARM_MS } from "../orchestration-v2/usageLimitRecovery.ts";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
} from "../scheduling/Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "../webhooks/webhookVerification.ts";
import { withLocalTracing } from "@xcode/shared/relayTracing";
import { routineSpan } from "@xcode/shared/observability";
import { makeSlotCorrections, rezonedFixedTimeSlot } from "../scheduling/Schedule.ts";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;
const directRunCommandIds = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime) =>
  ["scheduled", "manual"].map(
    (trigger) => `scheduled-task:${directRunFireKey(taskId, startedAt, trigger)}`,
  );
const taskResultReplyReference = (threadId: ThreadId) =>
  JSON.stringify({ kind: "thread", threadId });
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const GATE_TIMEOUT = "60 seconds";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const RELAY_DELIVERY_MAX_AGE = Duration.toMillis(Duration.hours(24));
const RELAY_RECEIPT_TTL = Duration.toMillis(Duration.days(7));
const RELAY_RECEIPT_PRUNE_BATCH = 100;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
  readonly selfHostedRelayHookBaseUrl?: string | null;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "xcode/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly relayIssuer?: string;
  readonly relaySource?: "self-hosted";
  readonly relayAdmissionCheck?: Effect.Effect<boolean>;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const RelayReceipt = Schema.fromJsonString(
  Schema.Union([
    Schema.TaggedStruct("accepted", {
      deliveryId: ScheduledTaskWebhookDeliveryId,
      outcome: Schema.Literals([
        "accepted",
        "duplicate",
        "coalesced",
        "prompt_too_long",
        "filtered",
      ]),
    }),
    ...(
      ["not_found", "rejected_signature", "disabled", "blocked_by_policy", "expired"] as const
    ).map((tag) => Schema.TaggedStruct(tag, {})),
  ]),
);
const decodeRelayReceipt = Schema.decodeUnknownEffect(RelayReceipt);
const encodeRelayReceipt = Schema.encodeEffect(RelayReceipt);

const isAssistantError = Schema.is(AssistantError);

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeCreatedFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ThreadReference),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly send_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_from_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly deliver_to_json: string | null;
  readonly last_delivery_status: string | null;
  readonly last_delivery_error: string | null;
  readonly last_run_queued: number;
  readonly pending_outcome_message_id: MessageId | null;
  readonly run_count: number;
  readonly gate_script: string | null;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
}

interface PendingTaskResult {
  readonly message_id: MessageId;
  readonly task_id: ScheduledTaskId;
  readonly task_created_at: string;
  readonly started_at: string;
  readonly command_id: CommandId;
  readonly thread_id: ThreadId | null;
  readonly chat_id: string;
  readonly title: string;
  readonly result_text: string | null;
}

interface WebhookDeliverySummaryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly headers_json: string;
  readonly body_bytes: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly pending_window: number;
  readonly error: string | null;
}

interface WebhookDeliveryRow extends WebhookDeliverySummaryRow {
  readonly query: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly rendered_prompt: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly get: (input: {
      readonly id: ScheduledTaskId;
    }) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly recordRepoMerge: (event: RepoMergeEvent) => Effect.Effect<void, ScheduledTaskError>;
    readonly listRepoMergeProjectIds: () => Effect.Effect<readonly ProjectId[], ScheduledTaskError>;
    readonly find: (id: ScheduledTaskId) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /**
     * Deletes only tasks that still target this thread, including their webhook deliveries, and
     * ends the unfinished run of a task that opened it.
     */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("xcode/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const PREPARATION_RETRY_MIN_MS = 60 * 1_000;
const PREPARATION_RETRY_MAX_MS = 60 * 60 * 1_000;
const PREPARATION_RETRY_WINDOW_MS = RUN_OUTCOME_WAIT_MS;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    // An interval keeps the cadence of the slot that was due.
    const dueAt =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, dueAt);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now, intervalDueAt);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
    intervalDueAt,
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

const isRelayHookId = Schema.is(SelfHostedRelayHookTarget.fields.hookId);

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
  relayEnabled: boolean,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  const selfHostedBase = relayEnabled ? origin?.selfHostedRelayHookBaseUrl : null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    ...(selfHostedBase
      ? {
          relayUrl: `${selfHostedBase}/${encodeURIComponent(row.task_id)}/${encodeURIComponent(row.webhook_token)}`,
        }
      : {}),
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeDeliveryTarget = Schema.decodeEffect(
  Schema.fromJsonString(ScheduledTaskDeliveryTarget),
);

const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook =
      schedule.type === "webhook"
        ? webhookEndpoint(row, origin, schedule.relayEnabled === true)
        : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      sendMode: row.send_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      ...(row.created_from_json === null
        ? {}
        : { createdFrom: yield* decodeCreatedFromJson(row.created_from_json) }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      ...(row.deliver_to_json == null
        ? {}
        : { deliverTo: yield* decodeDeliveryTarget(row.deliver_to_json) }),
      ...(row.last_delivery_status == null ? {} : { lastDeliveryStatus: row.last_delivery_status }),
      ...(row.last_delivery_error == null ? {} : { lastDeliveryError: row.last_delivery_error }),
      ...(row.last_run_queued === 1 ? { lastRunQueued: true } : {}),
      ...(row.pending_outcome_message_id === null || row.last_run_status !== "succeeded"
        ? {}
        : { lastRunInProgress: true }),
      runCount: row.run_count,
      ...(row.gate_script === null ? {} : { gateScript: row.gate_script }),
      ...(webhook === undefined ? {} : { webhook }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      if (task.nextRunAt === null) continue;
      const dueAt = DateTime.make(task.nextRunAt);
      if (Option.isNone(dueAt)) {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      } else if (DateTime.isLessThanOrEqualTo(dueAt.value, now)) {
        // Expanded years such as +010000 sort before ordinary ISO dates in SQLite.
        tasks.push(task);
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const relayWriterReady = yield* Ref.make(false);
    const relayWriterEnablePermit = yield* Semaphore.make(1);
    // PRAGMAs are connection-local and must change outside a transaction. Keep FULL after
    // activation so workflow commits and pending-row cleanup use the same durability.
    const enableRelayWriter = Effect.fn("ScheduledTaskService.enableRelayWriter")(function* () {
      if (yield* Ref.get(relayWriterReady)) return;
      yield* relayWriterEnablePermit
        .withPermits(1)(
          Effect.gen(function* () {
            if (yield* Ref.get(relayWriterReady)) return;
            yield* sql`PRAGMA fullfsync = ON`;
            yield* sql`PRAGMA synchronous = FULL`;
            yield* Ref.set(relayWriterReady, true);
          }),
        )
        .pipe(Effect.mapError(dedupeError));
    });
    const hookTables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('scheduled_task_webhook_pending', 'scheduled_task_webhook_relay_receipts')`.pipe(
      NodeSqliteClient.readOnly,
      Effect.orDie,
    );
    const receiptOwners = hookTables.some(
      (table) => table.name === "scheduled_task_webhook_relay_receipts",
    )
      ? sql`OR (pending.task_id, pending.delivery_id) IN (
          SELECT hook_id, work_delivery_id FROM scheduled_task_webhook_relay_receipts
          WHERE work_delivery_id IS NOT NULL
        )`
      : sql``;
    const recoveringRelayWork = hookTables.some(
      (table) => table.name === "scheduled_task_webhook_pending",
    )
      ? yield* sql`
          SELECT 1 FROM scheduled_task_webhook_pending AS pending
          WHERE pending.delivery_id LIKE 'delivery:relay:%' OR EXISTS (
            SELECT 1 FROM json_each(CASE WHEN json_valid(pending.delivery_ids_json) THEN pending.delivery_ids_json ELSE '[]' END)
            WHERE value LIKE 'delivery:relay:%'
          ) ${receiptOwners}
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly, Effect.orDie)
      : [];
    if (recoveringRelayWork.length > 0) yield* enableRelayWriter().pipe(Effect.orDie);
    const assistantBus = yield* Effect.serviceOption(AssistantEventBus);
    const assertOrdinary = (input: Parameters<typeof assertOrdinaryAssistantDestination>[0]) =>
      assertOrdinaryAssistantDestination(input).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    const assistantRepository = yield* Effect.serviceOption(AssistantRepository);
    const routineRepository = yield* Effect.serviceOption(AssistantRoutineRepository);
    const assertMutation = Effect.fn("ScheduledTaskService.assertMutation")(function* (
      taskId: ScheduledTaskId,
      target: {
        readonly projectId: ScheduledTask["projectId"];
        readonly threadId?: string | null | undefined;
      },
    ) {
      yield* yield* AssistantRoutineAuthorization;
      const capability = yield* Effect.serviceOption(AssistantRoutineMutation);
      const retained = Option.isSome(routineRepository)
        ? yield* routineRepository.value
            .find(taskId)
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not check routine ownership.", { taskId, cause }),
              ),
            )
        : null;
      if (Option.isSome(capability)) {
        if (capability.value.taskId !== taskId || Option.isNone(assistantRepository))
          return yield* taskError("Routine mutation target is not authorized.", { taskId });
        const owner = yield* assistantRepository.value
          .get(capability.value.scope)
          .pipe(
            Effect.mapError((cause) => taskError("Assistant is unavailable.", { taskId, cause })),
          );
        const binding = owner.detail.summary.binding;
        const threadId = target.threadId == null ? null : ThreadId.make(target.threadId);
        if (
          target.projectId !== binding.backingProjectId ||
          threadId === null ||
          (retained === null
            ? !(yield* assistantThreadIsCurrent({ threadId, ...binding }).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.mapError((cause) =>
                  taskError("Could not check the routine thread.", { taskId, cause }),
                ),
              ))
            : threadId !== retained.threadId ||
              retained.environmentId !== capability.value.scope.environmentId ||
              retained.assistantId !== capability.value.scope.assistantId)
        )
          return yield* taskError("Routine must remain bound to its assistant thread.", {
            taskId,
          });
        return;
      }
      if (retained !== null)
        return yield* taskError("Use the assistant routine controls.", { taskId });
      yield* assertOrdinary({
        projectId: target.projectId,
        ...(target.threadId == null ? {} : { threadId: ThreadId.make(target.threadId) }),
      }).pipe(Effect.mapError((cause) => taskError(cause.message, { taskId, cause })));
    });
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const sha256Hex = (text: string) =>
      digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    // Every outcome write names its own run, so a newer run's watch replaces the task's last one.
    // A steering task would otherwise leave one watch per occurrence on a turn that never ends.
    const outcomeWatches = yield* FiberMap.make<ScheduledTaskId | MessageId>();
    const eventDispatches = yield* FiberMap.make<ScheduledTaskId>();
    const channels = yield* Effect.serviceOption(Channels.ChannelService);
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const orchestrator = yield* Effect.serviceOption(OrchestratorV2);
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const eventTriggers = yield* EventTriggers.make;
    const milestones = yield* Effect.serviceOption(Milestones.MilestoneHub);
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    // Scratch, and a plain folder holding no repository, cannot hold a worktree; a plain
    // folder that holds repositories gets a task folder, as a hand-started thread does.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since changed, still carry a worktree strategy.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        if (strategy.type !== "worktree") return strategy;
        if (yield* managedFolders.isScratchProject(projectId)) return { type: "root" } as const;
        if ((strategy.repositories ?? []).length > 0) return strategy;
        if (!(yield* threadLaunch.isNonGitProject(projectId))) return strategy;
        const resolved = yield* threadLaunch
          .resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: strategy })
          .pipe(Effect.orElseSucceed(() => strategy));
        return resolved.type === "root" ? resolved : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        deliver_to_json,
        last_delivery_status,
        last_delivery_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        deliver_to_json,
        last_delivery_status,
        last_delivery_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTaskWithOutcome = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
      origin?: WebhookOrigin | null,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        task: withPolicy(
          yield* decodeRow(row, origin === undefined ? yield* readWebhookOrigin : origin),
        ),
        pendingMessageId: row.pending_outcome_message_id,
      };
    });

    const findTask = (id: ScheduledTaskId, origin?: WebhookOrigin | null) =>
      findTaskWithOutcome(id, origin).pipe(Effect.map((found) => found?.task ?? null));

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      sendMode: ScheduledTaskUpsertInput["sendMode"],
      deliverTo: ScheduledTaskUpsertInput["deliverTo"],
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
    ) =>
      sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          send_mode,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_from_json,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          gate_script,
          deliver_to_json,
          webhook_token,
          webhook_secret
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${task.sendMode},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdFrom === undefined ? null : JSON.stringify(task.createdFrom)},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${task.gateScript ?? null},
          ${task.deliverTo === undefined ? null : JSON.stringify(task.deliverTo)},
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = CASE
            WHEN ${task.schedule.type === "webhook" && task.schedule.relayEnabled === undefined ? 1 : 0}
              AND json_type(scheduled_tasks.schedule_json, '$.relayEnabled') IN ('true', 'false')
            THEN json_set(excluded.schedule_json, '$.relayEnabled', scheduled_tasks.schedule_json -> '$.relayEnabled')
            ELSE excluded.schedule_json
          END,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          send_mode = COALESCE(${sendMode ?? null}, scheduled_tasks.send_mode),
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          gate_script = excluded.gate_script,
          deliver_to_json = CASE WHEN ${deliverTo === undefined ? 0 : 1} = 1
            THEN excluded.deliver_to_json ELSE scheduled_tasks.deliver_to_json END,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            -- A waiting preparation retry would run the prompt as it was sent before this save.
            THEN CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE scheduled_tasks.next_run_at END
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (id: ScheduledTaskId, startedAtIso: string, webhookDeliveryId?: string) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL,
            last_run_queued = 0,
            pending_outcome_thread_id = NULL,
            pending_outcome_message_id = NULL
        WHERE task_id = ${id}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0 ? Effect.void : taskError("Schedule task not found.", { taskId: id }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      /** The thread accepted the message but its turn has not taken it yet. */
      readonly queued: boolean;
      readonly startedAtIso: string;
      readonly disable: boolean;
      readonly pendingOutcome: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
      } | null;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            ${input.disable ? sql`enabled = 0,` : sql``}
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            last_run_queued = ${input.queued ? 1 : 0},
            pending_outcome_thread_id = ${input.pendingOutcome?.threadId ?? null},
            pending_outcome_message_id = ${input.pendingOutcome?.messageId ?? null},
            run_count = run_count + 1
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    const usedOnce = sql`json_extract(schedule_json, '$.type') = 'once'
      AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))`;
    // A used one-time task has a next run only while the run that holds its prompt waits to
    // prepare its workspace again. Whatever ends that wait must clear the slot with it:
    // left behind, it would send the prompt a second time as an ordinary launch.
    const awaitsPreparationRetry = sql`(next_run_at IS NOT NULL
      AND pending_outcome_message_id IS NOT NULL AND last_run_status = 'failed' AND ${usedOnce})`;

    // Recover a first binding before releasing an unedited launch. The queued snapshot
    // predates the mode chosen at dispatch, and a later edit may have unbound the thread.
    // A timed run or Run now keys its launch by its start instead of a delivery.
    const recoveredThread = (directRunIds: ReadonlyArray<string>) => sql`
      CASE WHEN last_run_status = 'running' AND thread_id IS NULL AND thread_mode != 'new_thread'
        AND enabled = 1 AND updated_at = last_run_at
      THEN (
        SELECT t.thread_id FROM orchestration_command_receipts r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.aggregate_id
        WHERE (r.command_id = 'scheduled-task:' || scheduled_tasks.task_id
            || ':webhook:' || scheduled_tasks.last_run_webhook_delivery_id
          OR (scheduled_tasks.last_run_webhook_delivery_id IS NULL
            AND r.command_id IN ${sql.in(directRunIds)}))
          AND r.status = 'accepted' AND r.command_type = 'thread.create'
          AND t.project_id = scheduled_tasks.project_id AND t.deleted_at IS NULL
      ) ELSE thread_id END
    `;
    const recoveredWebhookThread = recoveredThread([]);

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        keepCadence: boolean,
        pendingDeliveryId?: string,
      ) {
        const now = yield* localNow;
        const runCommandIds = directRunCommandIds(task.id, DateTime.makeUnsafe(startedAtIso));
        // As when a run completes: read the origin first, then read and write the task in
        // one transaction, so a pause, resume or edit cannot land in between.
        const origin = yield* readWebhookOrigin;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const reread = yield* Effect.result(findTask(task.id, origin));
            if (Result.isSuccess(reread) && reread.success === null) return;
            const source =
              Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = ${message},
                  thread_id = ${recoveredThread(runCommandIds)},
                  next_run_at = ${nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now, keepCadence ? source.nextRunAt : null)},
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE delivery_id = ${pendingDeliveryId ?? null} AND state = 'running'
                  ) THEN 0 ELSE 1 END
              WHERE task_id = ${task.id} AND last_run_status = 'running'
            `;
          }),
        );
        yield* notifyChanged;
      },
      (effect, task, _startedAtIso, _message, _keepCadence, _pendingDeliveryId) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads only queued runs (and, for fresh-session tasks, any runs awaiting background work)
    // plus their messages, so the cost per due interval stays bounded regardless of run history.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs: queuedRuns, harnessThreads } = freshSession
        ? yield* threadManagement.getThreadRecords(threadId, ["runs", "harnessThreads"], {
            runStatuses: ["queued"],
            harnessThreadsWithPendingBackgroundTasksOnly: true,
          })
        : {
            ...(yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            })),
            harnessThreads: [],
          };
      const queued = queuedRuns.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? harnessThreads.flatMap((harnessThread) =>
              (harnessThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting =
        awaitingRunIds.size === 0
          ? []
          : (yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runIds: [...awaitingRunIds],
            })).runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const candidateMessageIds = new Set([...queued, ...awaiting].map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...candidateMessageIds],
      });
      const taskMessages = new Map(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => [message.id, message] as const),
      );
      const occurrences = queued
        .filter((run) => taskMessages.has(run.userMessageId))
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const [firstQueued] = occurrences;
      const message = firstQueued && taskMessages.get(firstQueued.userMessageId);
      return occurrences.some((run) => run.queueHeld === true)
        ? { state: "held" as const }
        : firstQueued !== undefined && message !== undefined
          ? { state: "queued" as const, runId: firstQueued.id, message }
          : awaiting.some((run) => taskMessages.has(run.userMessageId))
            ? { state: "awaiting" as const }
            : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    const removePendingResult = (messageId: MessageId) =>
      sql`DELETE FROM scheduled_task_pending_results WHERE message_id = ${messageId}`.pipe(
        Effect.asVoid,
      );

    const recordResultText = (messageId: MessageId, text: string) =>
      sql`UPDATE scheduled_task_pending_results SET result_text = ${text}
        WHERE message_id = ${messageId} AND result_text IS NULL`.pipe(Effect.asVoid);

    const deliverResult = Effect.fn("ScheduledTaskService.deliverResult")(function* (
      row: PendingTaskResult,
      now: number,
    ) {
      if (row.result_text === null || Option.isNone(channels)) return;
      const result = yield* Effect.result(
        channels.value.sendToSavedRecipient({
          chatId: row.chat_id,
          text: row.result_text,
          dedupeKey: `scheduled-task-result:${row.message_id}`,
          ...(row.thread_id === null
            ? {}
            : { replyReference: taskResultReplyReference(row.thread_id) }),
        }),
      );
      const status = Result.isFailure(result) ? "failed" : result.success.status;
      if (status !== "sent" && status !== "failed" && status !== "unknown") {
        yield* sql`UPDATE scheduled_task_pending_results SET retry_after = ${now + 60_000}
          WHERE message_id = ${row.message_id}`;
        return;
      }
      const message =
        status === "sent"
          ? null
          : status === "unknown"
            ? "iMessage delivery could not be confirmed."
            : "Could not send the task result by iMessage.";
      const needsNotice = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE scheduled_tasks SET last_delivery_status = ${status},
            last_delivery_error = ${message}, last_delivery_run_at = ${row.started_at}
          WHERE task_id = ${row.task_id} AND created_at = ${row.task_created_at}
            AND (last_delivery_run_at IS NULL OR last_delivery_run_at <= ${row.started_at})`;
          const task = yield* sql`SELECT 1 FROM scheduled_tasks
            WHERE task_id = ${row.task_id} AND created_at = ${row.task_created_at}`;
          if (task.length === 0 && message !== null && row.thread_id !== null) return true;
          yield* removePendingResult(row.message_id);
          return false;
        }),
      );
      if (!needsNotice) return yield* notifyChanged;
      if (message !== null && row.thread_id !== null && Option.isSome(orchestrator)) {
        const shell = yield* threadManagement.getThreadShell(row.thread_id);
        if (shell !== null && shell.deletedAt === null) {
          const noticeId = `scheduled-task-result:${row.message_id}`;
          yield* orchestrator.value.dispatch({
            type: "thread.notice.append",
            commandId: CommandId.make(noticeId),
            projectId: shell.projectId,
            threadId: row.thread_id,
            turnItemId: TurnItemId.make(noticeId),
            notification: {
              source: { kind: "background_task" },
              outcome: "failed",
              summary: message,
            },
          });
        }
      }
      yield* removePendingResult(row.message_id);
    });

    const deliverResults = Effect.fn("ScheduledTaskService.deliverResults")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* sql<PendingTaskResult>`SELECT * FROM scheduled_task_pending_results
        WHERE result_text IS NOT NULL AND retry_after <= ${now} ORDER BY retry_after LIMIT 20`.pipe(
        NodeSqliteClient.readOnly,
      );
      yield* Effect.forEach(rows, (row) => deliverResult(row, now), {
        discard: true,
        concurrency: 4,
      });
    });

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from the
    // pending_outcome columns again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
      deliveryTitle?: string,
    ) {
      const terminalFailure =
        deliveryTitle === undefined
          ? Effect.void
          : recordResultText(messageId, `${deliveryTitle}: the scheduled run failed.`);
      const finished = sql`
        UPDATE scheduled_tasks
        SET next_run_at = CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE next_run_at END,
            pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
        WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
        RETURNING task_id
      `.pipe(Effect.flatMap((rows) => (rows.length > 0 ? notifyChanged : Effect.void)));
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null || shell.deletedAt !== null)
        return yield* terminalFailure.pipe(Effect.andThen(finished));
      const thread = { projectId: shell.projectId, threadId };
      const readMessageRunId = threadManagement
        .getProjectThreadRecords(thread, ["messages"], { messageIds: [messageId] })
        .pipe(
          Effect.map(({ messages }) => messages.find((message) => message.id === messageId)?.runId),
        );
      const clearHeldWarning = (fromContinuation = false) =>
        sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_status = 'failed'
            ${fromContinuation ? sql`` : sql`AND last_run_error = ${HELD_OCCURRENCE_ERROR}`}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      const readRunsFrom = (startRunId: RunId) =>
        threadManagement
          .getProjectThreadRecords(thread, ["runs"], { latestRunLimit: 25 })
          .pipe(
            Effect.flatMap(({ runs: recent }) =>
              recent.some((candidate) => candidate.id === startRunId)
                ? Effect.succeed(recent)
                : threadManagement
                    .getProjectThreadRecords(thread, ["runs"])
                    .pipe(Effect.map(({ runs }) => runs)),
            ),
          );
      const isUnsentCancelledRetry = (candidate: OrchestrationV2Run) =>
        candidate.status === "cancelled" &&
        candidate.startedAt === null &&
        (candidate.usageLimitContinuationOfRunId !== undefined ||
          candidate.manualContinuationOfRunId !== undefined);
      const followContinuation = (
        start: OrchestrationV2Run,
        runs: ReadonlyArray<OrchestrationV2Run>,
      ) => {
        const ordered = runs.toSorted((left, right) => left.ordinal - right.ordinal);
        let active = start;
        for (const seen = new Set<RunId>([start.id]); ;) {
          const next = ordered.find(
            (candidate) =>
              !seen.has(candidate.id) &&
              !isUnsentCancelledRetry(candidate) &&
              (candidate.restartContinuationOfRunId === active.id ||
                candidate.usageLimitContinuationOfRunId === active.id ||
                (active.status === "failed" && candidate.manualContinuationOfRunId === active.id)),
          );
          if (next === undefined) return active;
          seen.add(next.id);
          active = next;
        }
      };
      // The task reads as queued while its message waits in a queued run, whichever run that is.
      const markQueued = (queued: boolean) =>
        sql`
          UPDATE scheduled_tasks SET last_run_queued = ${queued ? 1 : 0}
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_queued != ${queued ? 1 : 0}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      // Each wait is bounded, so a message can wait in the queue or a turn for any length of
      // time. A newer run of the task replaces this watch, and a deleted task ends it.
      while (true) {
        const [taskRun] = yield* sql<{ readonly retrying: number }>`
          SELECT ${awaitsPreparationRetry} AS retrying FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
        `;
        // A result is owed even after a newer run or a deletion took the task's row.
        const stillThisRun =
          deliveryTitle === undefined
            ? taskRun
            : (yield* sql`SELECT 1 FROM scheduled_task_pending_results
                WHERE message_id = ${messageId} AND result_text IS NULL`)[0];
        if (stillThisRun === undefined) return;
        const retrying = taskRun?.retrying === 1;
        const afterSequence = yield* threadManagement.getThreadEventSequence(threadId);
        const messageRunId = yield* readMessageRunId;
        if (messageRunId == null) {
          if (yield* markQueued(false)) yield* notifyChanged;
          return yield* terminalFailure.pipe(Effect.andThen(finished));
        }
        const runs = yield* readRunsFrom(messageRunId);
        const baseRun = runs.find((candidate) => candidate.id === messageRunId);
        if (baseRun === undefined) return yield* terminalFailure.pipe(Effect.andThen(finished));
        const current = followContinuation(baseRun, runs);
        const runId = current.id;
        const isContinuation = runId !== messageRunId;
        // A declined steer, or one the turn ended without reading, requeues the message as its
        // own run; Send now moves it into the running turn.
        const movedToNewRun = Stream.merge(
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.created",
          }),
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.updated",
          }),
        ).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === messageId &&
              event.payload.id !== messageRunId,
          ),
          Stream.runHead,
          Effect.as(null),
        );
        const queued = current.status === "queued";
        // A run that already ended is recorded below in one write, so it never reads as
        // succeeded with Queued cleared in between.
        // The thread's own Retry prepared the run again before the scheduler did.
        if (
          retrying &&
          current.status !== "failed" &&
          (yield* sql`
            UPDATE scheduled_tasks
            SET next_run_at = NULL, last_run_status = 'succeeded', last_run_error = NULL
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId} AND ${awaitsPreparationRetry}
            RETURNING task_id
          `).length > 0
        )
          yield* notifyChanged;
        if (!ThreadManagementService.isTerminalRunStatus(current.status)) {
          const changed = yield* markQueued(queued);
          if ((!queued && (yield* clearHeldWarning(isContinuation))) || changed)
            yield* notifyChanged;
        }
        const run = yield* Effect.raceFirst(
          threadManagement
            .waitForThread({
              ...thread,
              runId,
              timeoutMs: RUN_OUTCOME_WAIT_MS,
              untilStarted: queued,
            })
            .pipe(Effect.map(({ run }) => run)),
          movedToNewRun,
        );
        if (run === null || queued || !ThreadManagementService.isTerminalRunStatus(run.status)) {
          continue;
        }
        if ((yield* readMessageRunId) !== messageRunId) continue;
        if (run.id !== messageRunId && isUnsentCancelledRetry(run)) continue;
        // A message steered into another run's turn is settled only once its delivery is. A
        // late fallback moves it to its own run, which this watch then follows.
        let undelivered = false;
        if (baseRun.userMessageId !== messageId) {
          yield* threadManagement.awaitActiveSteerDelivery(threadId, {
            messageId,
            runId: messageRunId,
          });
          const beforeRead = yield* threadManagement.getThreadEventSequence(threadId);
          // The steer's item stays on the run it was sent to, even after a continuation runs.
          const { turnItems: unread } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunIds: [...new Set([messageRunId, runId, run.id])],
              turnItemTypes: ["user_message"],
              turnItemStatuses: ["pending"],
            },
          );
          // Checked after the read: a requeue that lands during it has already moved the message.
          if ((yield* readMessageRunId) !== messageRunId) continue;
          if (unread.some((item) => item.type === "user_message" && item.messageId === messageId)) {
            const unreadSettled = threadManagement
              .streamStoredEventsFrom({
                threadId,
                afterSequence: beforeRead,
                eventType: "turn-item.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "turn-item.updated" &&
                    event.payload.type === "user_message" &&
                    event.payload.messageId === messageId &&
                    event.payload.status !== "pending",
                ),
                Stream.runHead,
                Effect.as(null),
              );
            // The delivery and checkpoint have settled. Allow the terminal reaction to commit
            // a follow-up without watching an orphaned pending item forever.
            const settled = yield* Effect.raceFirst(movedToNewRun, unreadSettled).pipe(
              Effect.timeoutOption("30 seconds"),
            );
            if (Option.isSome(settled) || (yield* readMessageRunId) !== messageRunId) continue;
            undelivered = true;
          }
        }
        if (run.status === "completed" && !undelivered) {
          const cleared = yield* clearHeldWarning(isContinuation || run.id !== messageRunId);
          const unqueued = yield* markQueued(false);
          const removed = yield* sql`
            DELETE FROM scheduled_tasks
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId}
              AND last_run_status = 'succeeded' AND next_run_at IS NULL
              AND json_extract(schedule_json, '$.type') = 'once'
              AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
            RETURNING task_id
          `;
          if (deliveryTitle !== undefined) {
            const { turnItems } = yield* threadManagement.getProjectThreadRecords(
              thread,
              ["turnItems"],
              {
                turnItemTypes: ["assistant_message"],
                turnItemRunIds: [run.id],
              },
            );
            const answers = turnItems.filter(
              (item) =>
                item.type === "assistant_message" &&
                item.text.trim() !== "" &&
                item.phase !== "commentary",
            );
            const answer =
              answers.findLast(
                (item) => item.type === "assistant_message" && item.phase === "final_answer",
              ) ?? answers.at(-1);
            yield* recordResultText(
              messageId,
              answer?.type === "assistant_message"
                ? answer.text
                : `${deliveryTitle}: the scheduled run completed.`,
            );
          }
          if (cleared || unqueued || removed.length > 0) yield* notifyChanged;
          return yield* finished;
        }
        // A cancelled queued run never delivered its message, so it fails like any other end.
        // Only the run's failed errors feed latestRootHarnessFailure; a long-lived task
        // thread holds tens of thousands of items.
        const { turnItems } = yield* threadManagement.getProjectThreadRecords(
          thread,
          ["turnItems"],
          { turnItemRunId: run.id, turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
        );
        const failure = latestRootHarnessFailure(run, turnItems);
        const error =
          failure?.message ??
          (run.status === "completed"
            ? "The turn ended without reading this prompt."
            : UNSUCCESSFUL_RUN_ERRORS[run.status]);
        // The prompt never reached the agent and Git called its failure temporary, so a used
        // one-time task prepares this run again: after as long as it has already waited,
        // between a minute and an hour, for a day.
        const waitedMs = (yield* Clock.currentTimeMillis) - Date.parse(startedAtIso);
        const retriesPreparation =
          failure?.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
          failure.retryable === true;
        const retryAt =
          retriesPreparation && waitedMs < PREPARATION_RETRY_WINDOW_MS
            ? iso(
                DateTime.makeUnsafe(
                  Date.parse(startedAtIso) +
                    waitedMs +
                    Math.min(
                      Math.max(waitedMs, PREPARATION_RETRY_MIN_MS),
                      PREPARATION_RETRY_MAX_MS,
                    ),
                ),
              )
            : null;
        // Clears Queued in the same write, so no read sees the run as succeeded meanwhile.
        const updated = yield* sql<{ readonly retrying: number }>`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed', last_run_error = ${error}, last_run_queued = 0
              ${
                retryAt === null
                  ? sql``
                  : sql`, next_run_at = CASE
                      WHEN enabled = 1 AND next_run_at IS NULL AND ${usedOnce}
                      THEN ${retryAt} ELSE next_run_at END`
              }
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND (last_run_status = 'succeeded'
              OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR})
              ${isContinuation || run.id !== messageRunId ? sql`OR (last_run_status = 'failed' AND last_run_error IS NOT ${error})` : sql``})
          RETURNING ${awaitsPreparationRetry} AS retrying
        `;
        if (updated.length > 0 || (yield* markQueued(false))) yield* notifyChanged;
        // Usage-limit recovery continues the thread in a new run; keep following until it settles.
        if (run.status === "failed" && !undelivered && failure?.class === "usage_limit") {
          const waitFromSequence = yield* threadManagement.getThreadEventSequence(threadId);
          const latestShell = yield* threadManagement.getThreadShell(threadId);
          if (latestShell === null || latestShell.deletedAt !== null)
            return yield* terminalFailure.pipe(Effect.andThen(finished));
          const afterRuns = yield* readRunsFrom(messageRunId);
          const mergedRuns = afterRuns.some((c) => c.id === run.id)
            ? afterRuns
            : [...afterRuns, run];
          if (followContinuation(run, mergedRuns).id !== run.id) continue;
          if (latestExecutedRun(mergedRuns)?.id !== run.id)
            return yield* terminalFailure.pipe(Effect.andThen(finished));
          const chain = usageLimitContinuationChain(run, mergedRuns);
          const chainItems =
            chain.length <= 1
              ? turnItems
              : (yield* threadManagement.getProjectThreadRecords(thread, ["turnItems"], {
                  turnItemRunIds: chain.map((c) => c.id),
                  turnItemTypes: ["error"],
                  turnItemStatuses: ["failed"],
                })).turnItems;
          const resetAt = usageLimitRecoveryResetAt(run, chain, chainItems);
          const armed =
            latestShell.limitRecovery?.runId === run.id &&
            latestShell.limitRecovery.autoResume === true;
          const graceAnchorMs =
            resetAt !== null
              ? Date.parse(resetAt)
              : DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);
          const remainingGraceMs =
            graceAnchorMs + MAX_OVERDUE_ARM_MS - (yield* Clock.currentTimeMillis);
          if (armed || remainingGraceMs >= 0) {
            yield* threadManagement
              .streamStoredEventsFrom({ threadId, afterSequence: waitFromSequence })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "thread.deleted" ||
                    (event.type === "run.created" && event.payload.id !== run.id) ||
                    (event.type === "run.updated" &&
                      event.payload.id !== run.id &&
                      event.payload.status !== "queued"),
                ),
                Stream.runHead,
                Effect.timeoutOption(
                  armed ? RUN_OUTCOME_WAIT_MS : Math.min(RUN_OUTCOME_WAIT_MS, remainingGraceMs + 1),
                ),
              );
            continue;
          }
        }
        // The scheduler or the thread's Retry prepares this run again; follow it from there.
        // A later run means the thread was taken up by hand, which ends the retry.
        if (
          retriesPreparation &&
          (updated[0] === undefined ? retrying : updated[0].retrying === 1) &&
          latestExecutedRun(runs)?.id === run.id
        ) {
          const threadTookOver = threadManagement
            .streamStoredEventsFrom({ threadId, afterSequence })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "thread.deleted" ||
                  event.type === "run.created" ||
                  (event.type === "run.updated" &&
                    event.payload.id === run.id &&
                    event.payload.status !== "failed"),
              ),
              Stream.runHead,
            );
          // A pause, edit, deletion or newer run ends the retry without a thread event, and an
          // owed result must not wait out the day to say so.
          const retryEnded = Effect.scoped(
            Effect.gen(function* () {
              const changes = yield* PubSub.subscribe(changesPubSub);
              while (
                (yield* sql`
                  SELECT 1 FROM scheduled_tasks
                  WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
                    AND pending_outcome_message_id = ${messageId} AND ${awaitsPreparationRetry}
                `).length > 0
              )
                yield* PubSub.take(changes);
            }),
          );
          yield* Effect.raceFirst(threadTookOver, retryEnded).pipe(
            Effect.timeoutOption(RUN_OUTCOME_WAIT_MS),
          );
          continue;
        }
        return yield* terminalFailure.pipe(Effect.andThen(finished));
      }
    });

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
      deliveryTitle?: string,
    ) =>
      recordRunOutcome(taskId, startedAtIso, threadId, messageId, deliveryTitle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        FiberMap.run(outcomeWatches, deliveryTitle === undefined ? taskId : messageId),
        Effect.asVoid,
      );

    // Passed: exit 0. Skipped: any other exit. A string: the command could not finish.
    const checkGate = Effect.fn("ScheduledTaskService.checkGate")(function* (
      task: ScheduledTask,
      script: string,
    ) {
      if (Option.isNone(processRunner)) return "Gate scripts cannot run on this server.";
      // A bound run works in its thread's folder, whatever strategy the task saved.
      const thread =
        task.threadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (task.threadId !== null && thread === null) {
        return "Could not find the thread for the gate script.";
      }
      const [project] = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${thread?.projectId ?? task.projectId} AND deleted_at IS NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const root = project?.workspace_root;
      const worktreePath =
        thread !== null
          ? thread.worktreePath
          : task.workspaceStrategy.type === "existing_worktree"
            ? task.workspaceStrategy.worktreePath
            : null;
      const cwd = worktreePath ?? root;
      if (cwd === undefined) return "Could not find the project folder for the gate script.";
      const shell = (yield* HostProcess.isWindows) ? "cmd.exe" : "/bin/sh";
      const runIn = (folder: string) =>
        processRunner.value.run({
          command: shell,
          args: [script],
          shell: true,
          cwd: folder,
          timeout: GATE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 4096,
          outputMode: "truncate",
        });
      const result = yield* runIn(cwd).pipe(
        // Storage cleanup removes a thread's worktree but keeps its path; only the run recreates it.
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            thread !== null && root !== undefined && root !== cwd
              ? runIn(root)
              : Effect.fail(error),
        }),
        Effect.result,
      );
      if (Result.isFailure(result)) return `Gate script could not run: ${result.failure.message}`;
      if (result.success.timedOut) return `Gate script timed out after ${GATE_TIMEOUT}.`;
      return result.success.code === 0 ? "passed" : "skipped";
    });

    const findCommittedWebhookCommand = Effect.fn(
      "ScheduledTaskService.findCommittedWebhookCommand",
    )(function* (commandId: string, messageId: string) {
      const [committed] = yield* sql<{ stream_id: string }>`
          SELECT stream_id FROM orchestration_events
          WHERE command_id IN (${commandId}, ${`${commandId}:initial-message`})
            AND aggregate_kind = 'thread'
            AND (
              event_type = 'run.created'
              OR (event_type = 'message.updated' AND json_extract(payload_json, '$.id') = ${messageId})
            )
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(dedupeError));
      return committed === undefined ? undefined : ThreadId.make(committed.stream_id);
    });

    const hasCommittedWebhookDelivery = Effect.fn(
      "ScheduledTaskService.hasCommittedWebhookDelivery",
    )(function* (taskId: string, deliveryId: string) {
      const fireKey = `${taskId}:webhook:${deliveryId}`;
      if (
        yield* findCommittedWebhookCommand(
          `scheduled-task:${fireKey}`,
          `scheduled-task-message:${fireKey}`,
        )
      )
        return true;
      const [fire] = yield* sql`
          SELECT 1 FROM xcode_workflow_v2_assistant_routine_fires AS fire
          JOIN orchestration_command_receipts AS receipt
            ON receipt.command_id = fire.command_id AND receipt.aggregate_kind = 'thread'
            AND receipt.aggregate_id = fire.thread_id AND receipt.status = 'accepted'
          WHERE fire.task_id = ${taskId} AND fire.trigger_kind = 'webhook'
            AND fire.trigger_identity = ${deliveryId}
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(dedupeError));
      return fire !== undefined;
    });

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook" | "event",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      manualCommandId?: CommandId,
      slot?: DateTime.DateTime,
      eventRun?: EventTriggers.PendingEventRun,
    ) {
      const routine = Option.isSome(routineRepository)
        ? yield* routineRepository.value
            .find(task.id)
            .pipe(
              Effect.mapError((cause) =>
                taskError("Assistant routine is unavailable.", { taskId: task.id, cause }),
              ),
            )
        : null;
      if (routine === null)
        yield* assertOrdinary({
          projectId: task.projectId,
          ...(task.threadId === null ? {} : { threadId: task.threadId }),
        }).pipe(Effect.mapError((cause) => taskError(cause.message, { taskId: task.id, cause })));
      if (routine !== null && trigger === "manual" && manualCommandId === undefined)
        return yield* taskError("Assistant run-now requires a retained command identity.", {
          taskId: task.id,
        });
      if (
        routine !== null &&
        trigger === "manual" &&
        manualCommandId !== undefined &&
        Option.isSome(routineRepository)
      ) {
        const retained = yield* routineRepository.value
          .recoverTask(task.id, { trigger, triggerIdentity: manualCommandId })
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not recover assistant manual fire.", { taskId: task.id, cause }),
            ),
          );
        if (retained?.receiptStatus === "accepted")
          return { task, threadId: retained.threadId, dispatchFailed: false };
      }
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      let persistedWebhook = false;
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const found = yield* findTaskWithOutcome(task.id);
        if (found === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        const { task: active, pendingMessageId } = found;
        if (
          eventRun !== undefined &&
          (!active.enabled ||
            active.createdAt !== eventRun.task_created_at ||
            active.projectId !== eventRun.project_id ||
            active.schedule.type !== "event" ||
            !isSameSchedule(active.schedule, yield* decodeScheduleJson(eventRun.schedule_json)))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }

        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt) ||
            // The clock can step back after the poll picked a later slot for a missed one.
            (slot !== undefined &&
              DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(startedAt)))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A used one-time task is due again only to prepare its failed run's workspace once
        // more, never to launch or send: the run already holds the prompt. Decided from the
        // row as read, so losing the claim below (the thread's own Retry won) launches nothing.
        // A Run now that failed before the task's time left its occurrence unused.
        if (
          trigger === "scheduled" &&
          pendingMessageId !== null &&
          active.schedule.type === "once" &&
          active.lastRunStatus === "failed" &&
          active.lastRunAt !== null &&
          Date.parse(active.lastRunAt) >= Date.parse(active.schedule.runAt)
        ) {
          const [retry] = yield* sql<{
            readonly threadId: ThreadId;
            readonly startedAtIso: string;
          }>`
            UPDATE scheduled_tasks
            SET next_run_at = NULL, last_run_status = 'succeeded', last_run_error = NULL
            WHERE task_id = ${active.id} AND pending_outcome_message_id = ${pendingMessageId}
              AND ${awaitsPreparationRetry}
            RETURNING pending_outcome_thread_id AS "threadId", last_run_at AS "startedAtIso"
          `.pipe(
            Effect.mapError((cause) =>
              taskError("Could not start schedule task retry.", { taskId: active.id, cause }),
            ),
          );
          if (retry === undefined) return { task: active, threadId: null, dispatchFailed: false };
          const retried = yield* threadManagement
            .getThreadRecords(retry.threadId, ["messages"], { messageIds: [pendingMessageId] })
            .pipe(
              Effect.flatMap(({ messages }) => {
                const runId = messages.find((message) => message.id === pendingMessageId)?.runId;
                return runId == null
                  ? Effect.succeed(false)
                  : threadLaunch
                      .retryPreparation({
                        commandId: CommandId.make(
                          `scheduled-task-retry:${active.id}:${startedAtIso}`,
                        ),
                        threadId: retry.threadId,
                        runId,
                      })
                      .pipe(Effect.as(true));
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not retry scheduled task workspace preparation", {
                  taskId: active.id,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          const [owed] = yield* sql<{ readonly title: string }>`
            SELECT title FROM scheduled_task_pending_results
            WHERE message_id = ${pendingMessageId} AND result_text IS NULL
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError((cause) =>
              taskError("Could not read schedule task delivery.", { taskId: active.id, cause }),
            ),
          );
          // A refused retry leaves the failure as it was recorded, with nothing left to
          // wait for; a started one is followed like the first attempt.
          if (retried) {
            yield* watchRunOutcome(
              active.id,
              retry.startedAtIso,
              retry.threadId,
              pendingMessageId,
              owed?.title,
            );
          } else {
            const settled = yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed', last_run_error = ${active.lastRunError},
                    pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
                WHERE task_id = ${active.id} AND last_run_at = ${retry.startedAtIso}
                  AND pending_outcome_message_id = ${pendingMessageId}
                  AND last_run_status = 'succeeded' AND next_run_at IS NULL
                RETURNING task_id
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record schedule task retry.", { taskId: active.id, cause }),
              ),
            );
            if (owed !== undefined && settled.length > 0)
              yield* recordResultText(
                pendingMessageId,
                `${owed.title}: the scheduled run failed.`,
              ).pipe(
                Effect.mapError((cause) =>
                  taskError("Could not record schedule task delivery.", {
                    taskId: active.id,
                    cause,
                  }),
                ),
              );
          }
          yield* notifyChanged;
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        const checksQueuedRun =
          trigger === "scheduled" && active.schedule.type !== "once" && active.threadId !== null;
        if (checksQueuedRun && active.threadId !== null) {
          const threadId = ThreadId.make(active.threadId);
          // A promoted message has left the queue. Check delivery first so a declined steer
          // that moves back to the queue is covered by the lookup below.
          if (
            pendingMessageId !== null &&
            scheduledTaskEffectiveSendMode(active) === "auto" &&
            (yield* threadManagement.hasUnreadSteer(threadId, pendingMessageId).pipe(
              Effect.mapError((cause) =>
                taskError("Could not check scheduled steer delivery.", {
                  taskId: active.id,
                  cause,
                }),
              ),
            ))
          ) {
            yield* rescheduleMissedRun(active, startedAt, "previous steer still unread");
            return { task: active, threadId: null, dispatchFailed: false };
          }
          const occurrence = yield* unfinishedOccurrence(
            active.id,
            threadId,
            scheduledTaskThreadMode(active) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            const promotes =
              occurrence.state === "queued" &&
              scheduledTaskThreadMode(active) === "continue" &&
              active.sendMode === "auto" &&
              !isSlashCommand(occurrence.message);
            // A pause or edit during the lookup wins over promoting the waiting copy.
            if (promotes && (yield* findTask(active.id))?.updatedAt !== active.updatedAt) {
              return { task: active, threadId: null, dispatchFailed: false };
            }
            // A steering task sends the waiting copy now instead of adding a second one.
            const steered =
              promotes &&
              (yield* threadManagement
                .steerQueuedRun({
                  threadId,
                  commandId: CommandId.make(
                    `scheduled-task-steer-queued:${occurrence.runId}:${startedAtIso}`,
                  ),
                  queuedRunId: occurrence.runId,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Could not steer queued scheduled task", {
                      taskId: active.id,
                      queuedRunId: occurrence.runId,
                      reason: error._tag,
                    }).pipe(Effect.as(false)),
                  ),
                ));
            yield* rescheduleMissedRun(
              active,
              startedAt,
              steered
                ? "previous occurrence steered into the running turn"
                : occurrence.state === "awaiting"
                  ? "previous occurrence still awaiting background work"
                  : "previous occurrence still queued",
              occurrence.state === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // Run now and webhook deliveries are explicit requests, so only timed runs check first.
        if (trigger === "scheduled" && active.gateScript !== undefined) {
          const gate = yield* checkGate(active, active.gateScript);
          if (gate !== "passed") {
            yield* rescheduleMissedRun(
              active,
              // A clock step back during the gate must not offer the skipped slot again.
              DateTime.max(startedAt, yield* localNow),
              "gate script did not pass",
              gate === "skipped" ? undefined : gate,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // A pause or edit while the checks above awaited wins; the next poll reads the saved task.
        if (
          (checksQueuedRun || (trigger === "scheduled" && active.gateScript !== undefined)) &&
          (yield* findTask(active.id))?.updatedAt !== active.updatedAt
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        const triggerIdentity =
          trigger === "manual"
            ? (manualCommandId ?? startedAtIso)
            : trigger === "webhook"
              ? webhook!.deliveryId
              : (active.nextRunAt ?? startedAtIso);
        const fireKey =
          eventRun !== undefined
            ? EventTriggers.scheduledEventFireKey(active.id, yield* sha256Hex(eventRun.event_id))
            : routine === null
              ? webhook === undefined
                ? directRunFireKey(active.id, startedAt, trigger)
                : `${active.id}:webhook:${webhook.deliveryId}`
              : `assistant-routine:${yield* sha256Hex(
                  canonicalProjectWorkPayload([active.id, trigger, triggerIdentity]),
                )}`;
        const commandId = CommandId.make(routine === null ? `scheduled-task:${fireKey}` : fireKey);
        const messageId = MessageId.make(
          routine === null ? `scheduled-task-message:${fireKey}` : `${fireKey}:message`,
        );
        const retained =
          routine === null || Option.isNone(routineRepository) || trigger === "event"
            ? null
            : yield* routineRepository.value
                .recoverTask(active.id, { trigger, triggerIdentity })
                .pipe(
                  Effect.mapError((cause) =>
                    taskError("Could not recover assistant routine.", { taskId: active.id, cause }),
                  ),
                );
        const previousFire = retained?.fireKey === fireKey ? retained : null;
        const findCommittedLaunch = Effect.gen(function* () {
          if (webhook === undefined && eventRun === undefined) return undefined;
          if (previousFire?.receiptStatus === "accepted") return previousFire.threadId;
          return yield* findCommittedWebhookCommand(commandId, messageId);
        });
        const committedRun = yield* findCommittedLaunch;
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined && committedRun === undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        const prompt =
          eventRun !== undefined
            ? `${active.prompt}

Trigger: ${eventRun.event_summary}`
            : (webhook?.prompt ?? active.prompt);
        if (previousFire !== null) {
          if (webhook === undefined && previousFire.receiptStatus === "accepted")
            return { task: active, threadId: previousFire.threadId, dispatchFailed: false };
          if (
            webhook === undefined ||
            previousFire.receiptStatus === "rejected" ||
            (committedRun === undefined &&
              (previousFire.threadId !== active.threadId ||
                previousFire.commandId !== commandId ||
                previousFire.messageId !== messageId ||
                previousFire.promptHash !== (yield* sha256Hex(prompt))))
          )
            return yield* taskError(
              "This assistant fire is already retained; inspect its dispatch status before trying again.",
              { taskId: active.id },
            );
        }
        if (routine !== null && Option.isSome(routineRepository) && committedRun === undefined)
          yield* routineRepository.value
            .assertRunnable(active.id)
            .pipe(
              Effect.mapError((cause) =>
                taskError("Assistant routine is not runnable.", { taskId: active.id, cause }),
              ),
            );
        const resultTarget = routine === null ? active.deliverTo : undefined;
        const claim = Effect.gen(function* () {
          yield* yield* AssistantRoutineAuthorization;
          if (
            routine !== null &&
            Option.isSome(routineRepository) &&
            previousFire === null &&
            trigger !== "event"
          )
            yield* routineRepository.value.beginFire({
              taskId: active.id,
              fireKey,
              trigger,
              triggerIdentity,
              commandId,
              messageId,
              startedAt: startedAtIso,
              promptHash: yield* sha256Hex(prompt),
            });
          yield* markRunning(active.id, startedAtIso, webhook?.deliveryId);
          if (eventRun !== undefined) yield* eventTriggers.markStarted(eventRun, startedAtIso);
          if (resultTarget !== undefined) {
            yield* sql`INSERT INTO scheduled_task_pending_results
              (message_id, task_id, task_created_at, started_at, command_id, chat_id, title)
              VALUES (${messageId}, ${active.id}, ${active.createdAt}, ${startedAtIso},
                ${commandId}, ${resultTarget.chatId}, ${active.title})
              ON CONFLICT(message_id) DO NOTHING`;
          }
          if (webhook !== undefined) {
            // Recovery must distinguish this delivery from other windows waiting on the same task.
            const pending = yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running'
              WHERE delivery_id = ${webhook.deliveryId} RETURNING delivery_id`;
            persistedWebhook = pending.length > 0;
          }
        });
        if (
          routine !== null ||
          webhook !== undefined ||
          resultTarget !== undefined ||
          eventRun !== undefined
        )
          yield* sql.withTransaction(claim).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (
                  isAssistantError(cause) &&
                  cause.reason === "needs-repair" &&
                  Option.isSome(routineRepository)
                )
                  yield* routineRepository.value.pause(active.id).pipe(
                    Effect.mapError((pauseCause) =>
                      taskError("Could not pause invalid assistant routine.", {
                        taskId: active.id,
                        cause: pauseCause,
                      }),
                    ),
                  );
                return yield* taskError("Could not claim schedule fire.", {
                  taskId: active.id,
                  cause,
                });
              }),
            ),
          );
        else yield* markRunning(active.id, startedAtIso);
        yield* notifyChanged;

        yield* yield* AssistantRoutineAuthorization;
        const threadMode = scheduledTaskThreadMode(active);

        const boundThreadId = active.threadId === null ? null : ThreadId.make(active.threadId);
        // The orchestrator queues a steer-or-start prompt that would not join the running turn as is.
        const boundMode = scheduledTaskEffectiveSendMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: boundMode,
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: routine === null ? active.createdBy : "system",
              creationSource: routine === null ? active.creationSource : "server",
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        const dispatchedRun =
          committedRun !== undefined
            ? Exit.succeed({ threadId: committedRun, queued: false })
            : boundThreadId === null
              ? yield* Effect.exit(
                  resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                    Effect.flatMap((workspaceStrategy) =>
                      threadLaunch.launch({
                        commandId,
                        projectId: active.projectId,
                        title: active.title,
                        titleRenamed: true,
                        modelSelection: active.modelSelection,
                        runtimeMode: active.runtimeMode,
                        interactionMode: active.interactionMode,
                        workspaceStrategy,
                        initialMessage: {
                          messageId,
                          scheduledTaskId: active.id,
                          text: prompt,
                          attachments: [],
                        },
                        createdBy: routine === null ? active.createdBy : "system",
                        creationSource: routine === null ? active.creationSource : "server",
                      }),
                    ),
                    Effect.map((launched) => launched.threadId),
                    Effect.tap((threadId) =>
                      threadMode === "new_thread" ? Effect.void : bindThread(active, threadId),
                    ),
                    Effect.map((threadId) => ({ threadId, queued: false })),
                  ),
                )
              : yield* Effect.exit(
                  // The stored selection only seeds fresh threads. A bound run
                  // follows the thread's current provider, so it passes none.
                  sendBound(boundThreadId, active.projectId, 2).pipe(
                    Effect.map((sent) => ({
                      threadId: boundThreadId,
                      queued: sent.delivery === "queued",
                    })),
                  ),
                );

        // An accepted command can outlive its caller's response.
        const recoveredRun =
          dispatchedRun._tag === "Failure"
            ? yield* findCommittedLaunch.pipe(
                // An unreadable receipt cannot prove the delivery is safe to replay.
                Effect.onError(() =>
                  webhook === undefined ? Effect.void : Ref.set(webhook.dispatched, true),
                ),
              )
            : undefined;
        const result =
          recoveredRun === undefined
            ? dispatchedRun
            : Exit.succeed({ threadId: recoveredRun, queued: false });
        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) {
          yield* Ref.set(webhook.dispatched, true);
          if (
            (recoveredRun !== undefined || committedRun !== undefined) &&
            active.threadId === null &&
            threadMode !== "new_thread"
          )
            yield* bindThread(active, result.value.threadId);
        }
        if (routine !== null && Option.isSome(assistantBus))
          yield* assistantBus.value.publish(routine);
        if (runSucceeded && routine !== null && Option.isSome(routineRepository))
          yield* routineRepository.value.markDispatched(fireKey).pipe(
            Effect.mapError((cause) =>
              taskError("Could not retain assistant dispatch acknowledgement.", {
                taskId: active.id,
                cause,
              }),
            ),
          );
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value.threadId : null;
        const lastRunQueued = runSucceeded && result.value.queued;
        const moved = result._tag === "Failure" && threadMovedAway(result.cause);
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          if (eventRun !== undefined) yield* eventTriggers.finish(eventRun);
          if (resultTarget !== undefined) {
            yield* sql`UPDATE scheduled_task_pending_results SET thread_id = ${threadId}
              WHERE message_id = ${messageId}`;
            if (threadId === null)
              yield* recordResultText(
                messageId,
                `${active.title}: the scheduled run could not start.`,
              );
          }
          // Completion replaces the running marker needed to recover a missing first binding.
          if (
            webhook !== undefined &&
            runSucceeded &&
            boundThreadId === null &&
            threadMode !== "new_thread"
          ) {
            yield* sql`UPDATE scheduled_tasks SET thread_id = ${recoveredWebhookThread}
              WHERE task_id = ${task.id} AND thread_id IS NULL
                AND last_run_webhook_delivery_id = ${webhook.deliveryId}`;
          }
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          // An unscheduled run starts a fresh interval, unless an edit during dispatch saved a new slot.
          const keepIntervalSlot =
            trigger === "scheduled" || !isSameSchedule(active.schedule, scheduleSource.schedule);
          // A save that pointed the task at another thread mid-run is not refused by this move.
          const movedOff = moved && scheduleSource.threadId === active.threadId;
          const completed: ScheduledTask = {
            ...scheduleSource,
            enabled: scheduleSource.enabled && !movedOff,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            nextRunAt: movedOff
              ? null
              : nextRunAfterRun(
                  { ...scheduleSource, lastRunAt: startedAtIso },
                  completedAt,
                  keepIntervalSlot ? scheduleSource.nextRunAt : null,
                ),
            lastRunStatus,
            lastRunError,
            lastRunQueued,
            lastRunInProgress: threadId !== null,
            runCount: scheduleSource.runCount + 1,
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            queued: lastRunQueued,
            startedAtIso,
            disable: movedOff,
            pendingOutcome: threadId === null ? null : { threadId, messageId },
          });
          let written = false;
          if (webhook === undefined) written = yield* completion;
          else {
            const pending =
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}`;
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not record schedule task run."
                      : "Could not record webhook completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        if (written) yield* notifyChanged;
        if ((written || resultTarget !== undefined) && threadId !== null) {
          yield* watchRunOutcome(
            active.id,
            startedAtIso,
            threadId,
            messageId,
            resultTarget === undefined ? undefined : active.title,
          );
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      }).pipe(
        Effect.onError((cause) =>
          // Leave timed runs and persisted webhook windows running on shutdown so
          // startup can recover their receipts and any missing first thread binding.
          (trigger === "scheduled" || persistedWebhook || eventRun !== undefined) &&
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : releaseStuckRun(
                task,
                startedAtIso,
                errorMessage(cause),
                trigger === "scheduled",
                webhook?.deliveryId,
              ),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({ task, threadId: null, dispatchFailed: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const next = nextRunAt(task, now, task.nextRunAt);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
          AND updated_at = ${task.updatedAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const slotCorrections = makeSlotCorrections();
    // Saved slots are instants, so a zone change leaves them at the old zone's time of day,
    // and a clock that was ahead leaves them further away than the schedule allows.
    const correctSlots = Effect.fn("ScheduledTaskService.correctSlots")(function* (
      now: DateTime.Zoned,
    ) {
      const rows = yield* sql<{
        readonly task_id: string;
        readonly schedule_json: string;
        readonly next_run_at: string;
        readonly last_run_at: string | null;
        readonly saved_at: string;
      }>`
        SELECT task_id, schedule_json, next_run_at, last_run_at,
          -- A run that ends after the clock is put back still counted from its start.
          MAX(updated_at, COALESCE(last_run_at, updated_at)) AS saved_at
        FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of rows) {
        const schedule = yield* Effect.option(decodeScheduleJson(row.schedule_json));
        const saved = DateTime.make(row.next_run_at);
        if (Option.isNone(schedule) || Option.isNone(saved)) continue;
        const savedAt = Option.getOrUndefined(DateTime.make(row.saved_at));
        const slot =
          slotCorrections.correct(
            row.task_id,
            schedule.value,
            saved.value,
            now,
            savedAt,
            row.last_run_at === null
              ? undefined
              : Option.getOrUndefined(DateTime.make(row.last_run_at)),
          ) ?? rezonedFixedTimeSlot(schedule.value, saved.value, now);
        if (slot === null) continue;
        yield* sql`
          UPDATE scheduled_tasks SET next_run_at = ${iso(slot)}, updated_at = ${iso(now)}
          WHERE task_id = ${row.task_id} AND next_run_at = ${row.next_run_at}
            AND schedule_json = ${row.schedule_json} AND last_run_status <> 'running'
        `;
        yield* notifyChanged;
      }
    });
    // Unset until the first poll, which also covers a zone change while the server was off.
    const slotsZone = yield* Ref.make<string | null>(null);

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
        const zone = DateTime.zoneToString(now.zone);
        const clock = slotCorrections.observe(nowMs);
        const previousZone = yield* Ref.get(slotsZone);
        // Until the time catches up, a run started while the clock was ahead can still save its
        // slot. That write ends the idle hint, so quiet polls skip the read.
        if (
          previousZone !== zone ||
          clock.returned ||
          (clock.behind && !(yield* dueTasks.isIdle(nowMs)))
        ) {
          yield* correctSlots(now).pipe(
            Effect.mapError((cause) =>
              taskError("Could not correct the next run of schedule tasks.", { cause }),
            ),
          );
          yield* Ref.set(slotsZone, zone);
          // Lists carry the zone's name, also when no slot moved.
          if (previousZone !== null && previousZone !== zone) yield* notifyChanged;
        }
        if (yield* dueTasks.isIdle(nowMs)) return;
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.suspend(() => {
              // A missed slot does not skip a later one the server is back in time for.
              const slot = isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? currentFixedTimeSlot(task.schedule, now)
                : dueAt;
              return slot === null
                ? rescheduleMissedRun(
                    task,
                    now,
                    "missed",
                    "Missed a scheduled run because the server was not running at that time.",
                  )
                : runTask(task, "scheduled", undefined, undefined, slot);
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              // Not awaited: a dispatch that never returns would hold the scheduler's
              // permit and stop every other task. activeRuns keeps a task to one run.
              Effect.forkIn(serviceScope, { startImmediately: true }),
            ),
          { discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            if (yield* eventTriggers.ownsInterruptedRun(row.task_id, row.last_run_at)) return;
            if (Option.isSome(routineRepository)) {
              const binding = yield* routineRepository.value.find(
                ScheduledTaskId.make(row.task_id),
              );
              // The pending row and fire claim commit together. Dispatch can resume that exact
              // command and account for it after checking its receipt.
              if (
                binding !== null &&
                (yield* sql`SELECT 1 FROM scheduled_tasks AS task
                  JOIN scheduled_task_webhook_pending AS pending
                    ON pending.delivery_id = task.last_run_webhook_delivery_id
                  WHERE task.task_id = ${row.task_id} AND pending.state = 'running'`).length === 0
              ) {
                const retained = yield* routineRepository.value.recoverTask(binding.taskId);
                const decoded = yield* decodeRow(row);
                const accepted = retained?.receiptStatus === "accepted";
                yield* sql`UPDATE scheduled_tasks SET last_run_status=${accepted ? "succeeded" : "failed"},last_run_error=${accepted ? null : "Assistant fire has no accepted receipt; it will not be replayed."},next_run_at=${nextRunAt(decoded, now)},updated_at=${iso(now)},run_count=run_count+1 WHERE task_id=${row.task_id} AND last_run_status='running'`;
                if (retained !== null && accepted)
                  yield* routineRepository.value.markDispatched(retained.fireKey);
                return;
              }
            }
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const startedAt =
                task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
              // A clock step back across the interrupted slot must not hide it from the receipt check.
              const recoveryTime = Option.isSome(startedAt)
                ? DateTime.max(DateTime.setZone(startedAt.value, now.zone), now)
                : now;
              const slot = task.enabled ? currentFixedTimeSlot(task.schedule, recoveryTime) : null;
              const scheduledNext =
                task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
              // A slot still on time that came after the interrupted run started was never sent,
              // unless an edit or re-enable during the run already saved a later occurrence. A
              // stored time between the two (another host zone's today) still means today's slot.
              const laterOccurrence =
                slot === null ? null : nextScheduledRunAt(task.schedule, slot);
              const next =
                slot !== null &&
                Option.isSome(startedAt) &&
                DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot) &&
                !(
                  laterOccurrence !== null &&
                  Option.isSome(scheduledNext) &&
                  DateTime.toEpochMillis(scheduledNext.value) >=
                    DateTime.toEpochMillis(laterOccurrence)
                )
                  ? iso(slot)
                  : nextRunAfterRun(task, now);
              const hasIntervalSlot =
                task.enabled && task.schedule.type === "interval" && Option.isSome(scheduledNext);
              // A one-time run, a still-due fixed-time slot inside its grace period, or an interval
              // run that was due when it started (not a Run now ahead of it) commits its dispatch
              // with an accepted receipt; without one, run it again.
              const retryAt =
                next === null && task.enabled && task.schedule.type === "once"
                  ? DateTime.make(task.schedule.runAt)
                  : slot !== null &&
                      Option.isSome(startedAt) &&
                      DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
                      Option.isSome(scheduledNext) &&
                      DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
                    ? Option.some(slot)
                    : hasIntervalSlot &&
                        Option.isSome(startedAt) &&
                        DateTime.toEpochMillis(scheduledNext.value) <=
                          DateTime.toEpochMillis(startedAt.value)
                      ? scheduledNext
                      : Option.none();
              const runCommandIds = Option.isSome(startedAt)
                ? directRunCommandIds(task.id, startedAt.value)
                : [];
              // An edit during dispatch can move the interval slot into the future. Its receipt
              // still determines cadence even though that slot cannot be retried.
              const accepted =
                (Option.isSome(retryAt) || hasIntervalSlot) &&
                Option.isSome(startedAt) &&
                (yield* sql<{ readonly command_id: string }>`
                  SELECT command_id FROM orchestration_command_receipts
                  WHERE status = 'accepted' AND command_id IN ${sql.in(runCommandIds)}
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.map((row) => row.command_id)),
                  Effect.orElseSucceed(() => false as const),
                ));
              const retry = Option.isSome(retryAt) && accepted !== false && accepted.length === 0;
              // A dispatched scheduled run keeps the cadence of its slot, as when it finishes.
              const keepCadence =
                accepted !== false && accepted.some((id) => id.endsWith(":scheduled"));
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    thread_id = ${recoveredThread(runCommandIds)},
                    next_run_at = ${retry ? iso(retryAt.value) : keepCadence ? nextRunAfterRun(task, now, task.nextRunAt) : next},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN ${retry ? 1 : 0} = 1 THEN 0 WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Older versions could leave a task on without its next run, which never comes due.
    yield* Effect.gen(function* () {
      const rows = yield* sql<ScheduledTaskRow>`
        SELECT * FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NULL AND last_run_status <> 'running'
      `.pipe(NodeSqliteClient.readOnly);
      const now = yield* localNow;
      for (const row of rows) {
        const task = yield* Effect.option(decodeRow(row));
        const next = Option.isSome(task) ? nextRunAfterRun(task.value, now) : null;
        // Webhook tasks and used one-time tasks have none, and a one-time task is not sent late.
        if (next === null || next <= iso(now)) continue;
        yield* sql`UPDATE scheduled_tasks SET next_run_at = ${next} WHERE task_id = ${row.task_id}`;
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not restore missing schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished.
    yield* sql<{
      task_id: ScheduledTaskId;
      last_run_at: string;
      pending_outcome_thread_id: ThreadId;
      pending_outcome_message_id: MessageId;
    }>`
      SELECT task_id, last_run_at, pending_outcome_thread_id, pending_outcome_message_id
      FROM scheduled_tasks
      WHERE pending_outcome_message_id IS NOT NULL AND last_run_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM scheduled_task_pending_results
          WHERE message_id = scheduled_tasks.pending_outcome_message_id)
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            watchRunOutcome(
              row.task_id,
              row.last_run_at,
              row.pending_outcome_thread_id,
              row.pending_outcome_message_id,
            ),
          { discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
      ),
    );

    const recoverPendingResults = Effect.fn("ScheduledTaskService.recoverPendingResults")(
      function* () {
        const results = yield* sql<PendingTaskResult>`SELECT * FROM scheduled_task_pending_results
        WHERE result_text IS NULL`.pipe(NodeSqliteClient.readOnly);
        for (const row of results) {
          const threadId =
            row.thread_id ?? (yield* findCommittedWebhookCommand(row.command_id, row.message_id));
          if (threadId === undefined) {
            yield* removePendingResult(row.message_id);
            continue;
          }
          if (row.thread_id === null)
            yield* sql`UPDATE scheduled_task_pending_results SET thread_id = ${threadId}
            WHERE message_id = ${row.message_id}`;
          yield* watchRunOutcome(row.task_id, row.started_at, threadId, row.message_id, row.title);
        }
      },
    );
    if (Option.isSome(channels)) {
      yield* recoverPendingResults().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not recover scheduled task deliveries", { cause }),
        ),
      );
      yield* scheduler.register("scheduled-task-results", deliverResults());
    }

    const recordRepoMerge = Effect.fn("ScheduledTaskService.recordRepoMerge")(
      (event: RepoMergeEvent) =>
        eventTriggers
          .record({
            id: event.id,
            projectIds: event.projectIds,
            type: "pr.merged",
            occurredAt: event.mergedAt,
            merged: event,
            summary: `Pull request #${event.number} was merged in ${event.repository}. ${event.url}`,
          })
          .pipe(Effect.mapError((cause) => taskError("Could not queue repo event.", { cause }))),
    );

    const dispatchEventRun = Effect.fn("ScheduledTaskService.dispatchEventRun")(function* (
      entry: EventTriggers.PendingEventRun,
    ) {
      const task = yield* findTask(entry.task_id);
      if (
        task !== null &&
        task.enabled &&
        task.createdAt === entry.task_created_at &&
        task.projectId === entry.project_id &&
        task.schedule.type === "event"
      ) {
        yield* runTask(task, "event", undefined, undefined, undefined, entry);
      }
      yield* eventTriggers.finish(entry);
    });

    const dispatchEventRuns = Effect.fn("ScheduledTaskService.dispatchEventRuns")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const pending = yield* eventTriggers.listPending(now);
      for (const entry of pending) {
        yield* dispatchEventRun(entry).pipe(
          Effect.catch(() =>
            eventTriggers.defer(entry, now).pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not defer automation dispatch.", {
                  taskId: entry.task_id,
                }),
              ),
            ),
          ),
          FiberMap.run(eventDispatches, entry.task_id, { onlyIfMissing: true }),
        );
      }
    });

    if (Option.isSome(milestones)) {
      const events = yield* milestones.value.subscribe({
        types: EventTriggers.scheduledMilestoneTypes,
      });
      yield* forkParked(
        Stream.runForEach(events, (event) => {
          const candidate = EventTriggers.scheduledEventFromMilestone(event);
          return candidate === undefined
            ? Effect.void
            : eventTriggers
                .record(candidate)
                .pipe(
                  Effect.catch(() =>
                    Effect.logWarning("Could not retain automation event.", { eventId: event.id }),
                  ),
                );
        }),
      );
    }
    yield* scheduler.register("scheduled-task-events", dispatchEventRuns());

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const initial = yield* findTask(id, null);
      if (
        input.schedule.type === "webhook" &&
        input.schedule.relayEnabled === true &&
        !isRelayHookId(id)
      ) {
        return yield* taskError("This task ID cannot be used as a relay hook.", { taskId: id });
      }
      // An unchanged destination is not validated (it may be archived). Inherit the
      // binding at commit time so a concurrent unbind cannot restore the old thread.
      const threadId = input.threadId === initial?.threadId ? null : (input.threadId ?? null);
      if (threadId !== null && input.threadMode !== "new_thread") {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const origin = yield* readWebhookOrigin;
      const saved = yield* sql
        .withTransaction(
          saveTaskInTx(id, { ...input, threadId, workspaceStrategy }, initial, origin),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save schedule task.", { taskId: id, cause }),
          ),
        );
      yield* notifyChanged;
      return { task: saved };
    });

    const saveTaskInTx = Effect.fnUntraced(function* (
      id: ScheduledTaskId,
      input: ScheduledTaskUpsertInput,
      initial: ScheduledTask | null,
      origin: WebhookOrigin,
    ) {
      const now = yield* localNow;
      const existingTask = yield* findTask(id, origin);
      if (input.requireExisting === true && existingTask === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      // Preserve a concurrent toggle or departure disable on an unrelated edit.
      const enabled =
        initial?.enabled === input.enabled && existingTask !== null
          ? existingTask.enabled
          : input.enabled;
      if (enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(webhookPolicyBlock, { taskId: id });
      }
      const threadMode = resolveThreadMode(input, existingTask ?? initial);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // Checks the resolved destination, so a routine cannot leave its assistant thread.
      yield* assertMutation(id, { projectId: input.projectId, threadId });
      if (existingTask !== null) yield* assertMutation(id, existingTask);
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.relayEnabled === undefined
                ? {}
                : { relayEnabled: input.schedule.relayEnabled }),
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule;
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === enabled &&
        isSameSchedule(existingTask.schedule, schedule);
      if (!scheduleUnchanged) yield* requireFutureOnce({ enabled, schedule }, now, id);
      let webhook;
      if (input.schedule.type === "webhook") {
        const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
        const token = existing?.token ?? (yield* newWebhookToken);
        const signature = input.schedule.signature;
        // A secretRef is a value the user entered for an agent; this
        // save consumes it, so it cannot be used again. A replay of a
        // save that already used it keeps the secret that save stored.
        const replay = input.commandId !== undefined && existing?.secret != null;
        const fromRef =
          signature?.secretRef === undefined
            ? undefined
            : yield* secretRequests
                .consume({ ref: signature.secretRef, projectId: input.projectId })
                .pipe(
                  Effect.catch((error) =>
                    replay ? Effect.void : Effect.fail(taskError(error.message, { taskId: id })),
                  ),
                );
        // A ref, when given, is the only source: a plain secret sent
        // alongside it must not replace what a replayed save stored.
        const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
        const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
        const secretChanged = signature == null || provided !== undefined || existing === null;
        if (signature != null && secret === null) {
          return yield* taskError("A webhook signature check needs a signing secret.", {
            taskId: id,
          });
        }
        webhook = { token, secret, secretChanged };
      } else {
        webhook = { token: null, secret: null, secretChanged: true };
      }
      if (
        schedule.type === "event" &&
        schedule.workflow !== undefined &&
        !schedule.eventType.startsWith("workflow.")
      ) {
        return yield* taskError("Only workflow events can select a workflow.", { taskId: id });
      }
      const gateScript =
        input.gateScript === undefined ? existingTask?.gateScript : input.gateScript;
      const deliverTo = input.deliverTo === undefined ? existingTask?.deliverTo : input.deliverTo;
      if (input.deliverTo != null) {
        const candidates = Option.isNone(settings)
          ? []
          : ((yield* settings.value.getSettings.pipe(Effect.orElseSucceed(() => null)))
              ?.notificationChannels?.imessage?.recipients ?? []);
        if (!candidates.some(({ chatId }) => chatId === input.deliverTo?.chatId)) {
          return yield* taskError("Choose a saved iMessage recipient.", { taskId: id });
        }
      }
      const { createdFrom } = existingTask ?? initial ?? input;
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled,
        schedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
        sendMode: input.sendMode ?? existingTask?.sendMode ?? "queue",
        workspaceStrategy: input.workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? initial?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt({ enabled, schedule }, now),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        ...(existingTask?.lastRunQueued === true ? { lastRunQueued: true } : {}),
        ...(existingTask?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
        runCount: existingTask?.runCount ?? 0,
        ...(gateScript == null ? {} : { gateScript }),
        ...(deliverTo == null ? {} : { deliverTo }),
      };
      yield* saveTask(
        task,
        input.requireExisting === true,
        input.sendMode,
        input.deliverTo,
        scheduleUnchanged ? existingTask.schedule : null,
        threadId === null && input.unbindThread === true ? (existingTask?.threadId ?? null) : null,
        webhook,
      );
      return (yield* findTask(id, origin)) ?? task;
    });

    const setEnabledInTx = Effect.fnUntraced(function* (
      input: ScheduledTaskSetEnabledInput,
      origin: WebhookOrigin,
    ) {
      const existing = yield* findTask(input.id, origin);
      if (existing === null) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      yield* assertMutation(input.id, existing);
      if (existing.enabled === input.enabled) return { task: existing, changed: false };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = ${next},
              updated_at = ${iso(now)}
          WHERE task_id = ${input.id}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      return {
        task: { ...existing, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
        changed: true,
      };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const origin = yield* readWebhookOrigin;
      const existing = yield* findTask(input.id, origin);
      if (existing !== null) yield* assertMutation(input.id, existing);
      if (existing !== null && existing.enabled === input.enabled) return { task: existing };
      const result = yield* sql
        .withTransaction(setEnabledInTx(input, origin))
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      if (result.changed) yield* notifyChanged;
      return { task: result.task };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = Effect.fn(
      "ScheduledTaskService.delete",
    )(function* (input) {
      const existing = yield* findTask(input.id);
      if (existing !== null) yield* assertMutation(input.id, existing);
      yield* deleteRow(input.id);
      yield* forgetWebhookTask(input.id);
      yield* notifyChanged;
      return { id: input.id };
    });

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      yield* assertOrdinary({ threadId }).pipe(
        Effect.mapError((cause) => taskError(cause.message, { cause })),
      );
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const { removed, cancelled } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            const removed = yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
            // A task whose run opened this thread stays, but its outcome watch cannot read a
            // deleted thread. The deletion cancelled the run, so record that here.
            const cancelled = yield* sql`
            UPDATE scheduled_tasks
            SET last_run_error = CASE last_run_status
                  WHEN 'succeeded' THEN ${UNSUCCESSFUL_RUN_ERRORS.cancelled} ELSE last_run_error END,
                last_run_status = 'failed', last_run_queued = 0,
                next_run_at = CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE next_run_at END,
                pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
            WHERE pending_outcome_thread_id = ${threadId}
            RETURNING task_id
          `;
            return { removed, cancelled };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
      if (removed.length > 0 || cancelled.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      yield* assertMutation(input.id, task);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(task, "manual", undefined, input.commandId).pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      yield* assertMutation(input.id, task);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliverySummaryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliverySummaryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliverySummaryRow>`
        SELECT
          d.delivery_id, d.task_id, d.received_at, d.method, d.headers_json,
          d.body_bytes, d.outcome, d.signature_verified, d.missing_fields_json, d.error,
          EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.coalesce_key <> '' AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.coalesce_key <> '' AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const retainedAssistantDelivery = Effect.fn("ScheduledTaskService.retainedAssistantDelivery")(
      function* (deliveryId: string) {
        if (Option.isNone(routineRepository)) return null;
        const row = (yield* sql<{
          task_id: ScheduledTaskId;
        }>`SELECT task_id FROM xcode_workflow_v2_assistant_routine_fires WHERE trigger_kind='webhook' AND trigger_identity=${deliveryId} LIMIT 1`)[0];
        return row === undefined
          ? null
          : yield* routineRepository.value.recoverTask(row.task_id, {
              trigger: "webhook",
              triggerIdentity: deliveryId,
            });
      },
      Effect.mapError(dedupeError),
    );

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        // A retained fire may already own an accepted V2 command even when its callback was lost.
        // Uncertain retained fires also keep their replay identity until explicitly reconciled.
        if ((yield* retainedAssistantDelivery(deliveryId)) !== null) return;
        yield* releaseReplay(deliveryId);
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", { deliveryId, prompt, dispatched }).pipe(
        Effect.flatMap(({ dispatchFailed }) =>
          Effect.gen(function* () {
            const accepted =
              (yield* retainedAssistantDelivery(deliveryId))?.receiptStatus === "accepted";
            if (accepted) yield* Ref.set(dispatched, true);
            if (dispatchFailed && !accepted) {
              yield* runOutcome("failed");
              yield* markDeliveryFailed(deliveryId, "The run failed to start.");
              yield* releaseFailedDelivery(deliveryId);
            } else yield* runOutcome("started");
          }),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            ),
        }),
        Effect.as(true),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const retained = yield* retainedAssistantDelivery(deliveryId);
            const started = (yield* Ref.get(dispatched)) || retained?.receiptStatus === "accepted";
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted =
                      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                    if (counted.length > 0)
                      yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              yield* releaseFailedDelivery(deliveryId);
            }
            // Retained deliveries retry the same command id to finish bookkeeping.
            return !started;
          }),
        ),
      );
    });

    const finishPendingWebhook = Effect.fn("ScheduledTaskService.finishPendingWebhook")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      if (!(yield* runWebhookDelivery(task, deliveryId, prompt))) return false;
      yield* sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`;
      return true;
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerRelayWebhook = Effect.fn("ScheduledTaskService.triggerRelayWebhook")(function* (
      request: WebhookTriggerRequest,
      issuer: string,
      relayId: string,
    ) {
      yield* enableRelayWriter();
      const relayIdentity = `self-hosted:${issuer}`;
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        `delivery:relay:${yield* sha256Hex(canonicalProjectWorkPayload([relayIdentity, relayId]))}`,
      );
      const relay = { deliveryId, workDeliveryId: null as string | null, immediate: false };
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const now = DateTime.toEpochMillis(yield* localNow);
            const [receipt] = yield* sql<{
              hook_id: string;
              result_json: string;
              expires_at: number;
            }>`
            SELECT hook_id, result_json, expires_at FROM scheduled_task_webhook_relay_receipts
            WHERE relay_issuer = ${relayIdentity} AND relay_delivery_id = ${relayId}
          `;
            const rejectAccess = observeDelivery(request, "not_found", undefined, undefined).pipe(
              Effect.as({ _tag: "not_found" as const }),
            );
            if (receipt !== undefined && receipt.expires_at > now) {
              if (receipt.hook_id !== request.hookId) return yield* rejectAccess;
              const original = yield* decodeRelayReceipt(receipt.result_json);
              yield* observeDelivery(
                request,
                original._tag === "accepted" ? original.outcome : original._tag,
                undefined,
                undefined,
              );
              return original;
            }
            const result =
              request.relayAdmissionCheck !== undefined && !(yield* request.relayAdmissionCheck)
                ? yield* rejectAccess
                : yield* triggerWebhookUnobserved(request, relay);
            if (result._tag === "rate_limited") return result;
            const receivedAt =
              request.receivedAt === undefined
                ? now
                : DateTime.make(request.receivedAt).pipe(
                    Option.map(DateTime.toEpochMillis),
                    Option.getOrElse(() => now),
                  );
            const expiresAt = Math.min(now, receivedAt) + RELAY_RECEIPT_TTL;
            yield* sql`DELETE FROM scheduled_task_webhook_relay_receipts WHERE rowid IN (
              SELECT rowid FROM scheduled_task_webhook_relay_receipts
              WHERE expires_at <= ${now} ORDER BY expires_at LIMIT ${RELAY_RECEIPT_PRUNE_BATCH}
            )`;
            if (expiresAt > now) {
              if (receipt !== undefined)
                yield* sql`DELETE FROM scheduled_task_webhook_relay_receipts
                  WHERE relay_issuer = ${relayIdentity} AND relay_delivery_id = ${relayId}`;
              yield* sql`INSERT INTO scheduled_task_webhook_relay_receipts
                (relay_issuer, relay_delivery_id, hook_id, expires_at, result_json, work_delivery_id)
                VALUES (${relayIdentity}, ${relayId}, ${request.hookId}, ${expiresAt}, ${yield* encodeRelayReceipt(result)}, ${relay.workDeliveryId})`;
            }
            return result;
          }),
        )
        .pipe(
          Effect.mapError((cause) => (isScheduledTaskError(cause) ? cause : dedupeError(cause))),
        );
      if (relay.immediate) {
        yield* pendingWebhooks.invalidate;
        yield* dispatchPending().pipe(
          Effect.catch((cause) => Effect.logWarning("Pending webhook dispatch failed", { cause })),
        );
      }
      return result;
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      (request.relayDeliveryId === undefined &&
      request.relayIssuer === undefined &&
      request.relaySource === undefined &&
      request.relayAdmissionCheck === undefined
        ? triggerWebhookUnobserved(request)
        : !request.relayDeliveryId || !request.relayIssuer
          ? observeDelivery(request, "not_found", undefined, undefined).pipe(
              Effect.as({ _tag: "not_found" as const }),
            )
          : triggerRelayWebhook(request, request.relayIssuer, request.relayDeliveryId)
      ).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      relay?: {
        readonly deliveryId: ScheduledTaskWebhookDeliveryId;
        workDeliveryId: string | null;
        immediate: boolean;
      },
    ) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (
        schedule.type !== "webhook" ||
        (request.relaySource === "self-hosted" && schedule.relayEnabled !== true)
      )
        return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId =
        relay?.deliveryId ??
        ScheduledTaskWebhookDeliveryId.make(
          `delivery:${yield* random
            .uuidV4()
            .pipe(
              Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
            )}`,
        );
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return { _tag: "rate_limited", outcome: "rate_limited" } as const;
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
            Math.min(
              maxAgeMinutes === null ? Infinity : maxAgeMinutes * 60_000,
              relay === undefined ? Infinity : RELAY_DELIVERY_MAX_AGE,
            )
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return {
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            };
          }

          const renderPrompt = Effect.gen(function* () {
            const frameId = yield* random.randomBytes(6).pipe(
              Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
              Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
            );
            return renderWebhookPrompt(task.prompt, request, frameId);
          });
          const rejectLongPrompt = Effect.fn("ScheduledTaskService.rejectLongWebhookPrompt")(
            function* (rendered: ReturnType<typeof renderWebhookPrompt>) {
              yield* log("dispatch_failed", {
                signatureVerified: signature !== null,
                missing: rendered.missing,
                renderedPrompt: rendered.prompt,
                error: PROMPT_TOO_LONG,
              });
              yield* observe("prompt_too_long");
              return { _tag: "accepted", deliveryId, outcome: "prompt_too_long" } as const;
            },
          );
          const replyDuplicate = Effect.gen(function* () {
            if (relay !== undefined) {
              const template = schedule.dedupe?.replayKey;
              if (template === undefined) return yield* notFound;
              const key = renderWebhookPrompt(template, request, "", true).prompt;
              const [owner] = yield* sql<{ delivery_id: string; has_pending: number }>`
                SELECT replay.delivery_id, EXISTS (
                  SELECT 1 FROM scheduled_task_webhook_pending AS pending
                  WHERE pending.delivery_id = replay.delivery_id AND pending.state <> 'failed'
                ) AS has_pending
                FROM scheduled_task_webhook_replay_keys AS replay
                WHERE replay.task_id = ${task.id} AND replay.replay_key = ${yield* sha256Hex(key)}
              `.pipe(Effect.mapError(dedupeError));
              // Pre-upgrade immediate deliveries could leave only a replay key after a crash.
              if (
                owner === undefined ||
                (owner.has_pending !== 1 &&
                  !(yield* hasCommittedWebhookDelivery(task.id, owner.delivery_id)))
              )
                return yield* notFound;
              relay.workDeliveryId = owner.delivery_id;
            }
            yield* observe("duplicate");
            return { _tag: "accepted", deliveryId, outcome: "duplicate" } as const;
          });
          const replayTemplate = schedule.dedupe?.replayKey;
          if (relay !== undefined && replayTemplate !== undefined) {
            const renderedKey = renderWebhookPrompt(replayTemplate, request, "", true);
            if (renderedKey.missing.length === 0 && renderedKey.prompt !== "") {
              const existing = yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys
                WHERE task_id = ${task.id} AND replay_key = ${yield* sha256Hex(renderedKey.prompt)}
                  AND expires_at > ${DateTime.toEpochMillis(now)}`.pipe(
                Effect.mapError(dedupeError),
              );
              if (existing.length > 0) {
                yield* refundRejectionSlot;
                return yield* replyDuplicate;
              }
            }
          }
          const relayRendered = relay === undefined ? undefined : yield* renderPrompt;
          if (
            relayRendered &&
            relayRendered.prompt.trim().length > HARNESS_SEND_TURN_MAX_INPUT_CHARS
          ) {
            yield* refundRejectionSlot;
            return yield* rejectLongPrompt(relayRendered);
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return { _tag: "rate_limited", outcome: "rate_limited" } as const;
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if ((row?.count ?? 0) >= WEBHOOK_MAX_QUEUED_PER_TASK)
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => {
                        if (relay !== undefined) relay.workDeliveryId = ownerId;
                        return replaceDeliveryRequest(ownerId, request);
                      },
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return { _tag: "rate_limited", outcome: deduped.outcome } as const;
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            if (deduped === "duplicate") return yield* replyDuplicate;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "pending" && relay !== undefined) relay.workDeliveryId = deliveryId;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const rendered = relayRendered ?? (yield* renderPrompt);
          // Providers trim the prompt before checking the limit.
          if (rendered.prompt.trim().length > HARNESS_SEND_TURN_MAX_INPUT_CHARS)
            return yield* rejectLongPrompt(rendered);
          yield* refundRejectionSlot;
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                checkCapacity.pipe(Effect.andThen(reserve)),
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else {
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
                yield* sql`INSERT INTO scheduled_task_webhook_pending
                  (delivery_id, task_id, coalesce_key, due_at, state, task_json, request_json, delivery_ids_json, rendered_prompt)
                  VALUES (${deliveryId}, ${task.id}, '', ${DateTime.toEpochMillis(now)}, 'dispatching',
                    ${yield* encodePendingTask(task)}, '{}', json_array(${deliveryId}), ${rendered.prompt})`;
                if (relay !== undefined) {
                  relay.workDeliveryId = deliveryId;
                  relay.immediate = true;
                }
              }
              return outcome;
            }),
          );
          if (typeof admitted !== "string") {
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return {
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const;
          }
          if (admitted === "duplicate") return yield* replyDuplicate;
          yield* observe("accepted");
          if (relay !== undefined)
            return { _tag: "accepted", deliveryId, outcome: "accepted" } as const;
          const permit = yield* webhookPermit(task.id);
          yield* Effect.gen(function* () {
            const pending = yield* sql`SELECT 1 FROM scheduled_task_webhook_pending
              WHERE delivery_id = ${deliveryId} AND state = 'dispatching'`.pipe(
              NodeSqliteClient.readOnly,
            );
            if (pending.length > 0) yield* finishPendingWebhook(task, deliveryId, rendered.prompt);
          }).pipe(
            permit.withPermits(1),
            Effect.catch((cause) =>
              Effect.logWarning("Pending webhook dispatch failed", { cause }),
            ),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                rendered_prompt: string | null;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, rendered_prompt, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              // An accepted command belongs to its original thread, even if the task was rebound.
              // Finish its bookkeeping before parsing or dispatching the pending request again.
              if (entry.state === "running") {
                const fireKey = `${taskId}:webhook:${entry.delivery_id}`;
                const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
                const threadId = yield* findCommittedWebhookCommand(
                  `scheduled-task:${fireKey}`,
                  messageId,
                );
                if (threadId !== undefined) {
                  const [recorded] = yield* sql.withTransaction(
                    Effect.gen(function* () {
                      // Count each running window once, even when a newer run owns the outcome.
                      const counted = yield* sql`
                        UPDATE scheduled_tasks SET run_count = run_count + 1
                        WHERE task_id = ${taskId} AND EXISTS (
                          SELECT 1 FROM scheduled_task_webhook_pending
                          WHERE delivery_id = ${entry.delivery_id} AND state = 'running'
                        ) RETURNING task_id
                      `;
                      if (counted.length === 0) return [];
                      yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
                      WHERE delivery_id = ${entry.delivery_id}`;
                      const latest = yield* sql<{ last_run_at: string }>`
                        UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL,
                          thread_id = ${recoveredWebhookThread}, pending_outcome_thread_id = ${threadId},
                          pending_outcome_message_id = ${messageId}
                        WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                        RETURNING last_run_at
                      `;
                      yield* remove;
                      return latest;
                    }),
                  );
                  yield* notifyChanged;
                  if (recorded !== undefined) {
                    yield* watchRunOutcome(taskId, recorded.last_run_at, threadId, messageId);
                  }
                  continue;
                }
              }
              if (entry.rendered_prompt !== null) {
                const task = yield* decodePendingTask(entry.task_json);
                if (!(yield* finishPendingWebhook(task, entry.delivery_id, entry.rendered_prompt)))
                  return;
                continue;
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > HARNESS_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                yield* sql`UPDATE scheduled_task_webhook_pending
                  SET task_json = COALESCE(${taskJson}, task_json), rendered_prompt = ${rendered.prompt}
                  WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* finishPendingWebhook(task, entry.delivery_id, rendered.prompt)))
                  return;
                continue;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    return ScheduledTaskService.of({
      recordRepoMerge,
      listRepoMergeProjectIds: Effect.fn("ScheduledTaskService.listRepoMergeProjectIds")(() =>
        eventTriggers.repoProjects.pipe(
          Effect.mapError((cause) => taskError("Could not list repo event tasks.", { cause })),
        ),
      ),
      get: Effect.fn("ScheduledTaskService.get")((input) => findTask(input.id)),
      list,
      find: findTask,
      findSettled,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
