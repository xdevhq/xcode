import type {
  ModelSelection,
  OrchestrationV2ModelSwitch,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  HarnessInstanceId,
  ServerHarness,
  ServerHarnessModel,
} from "@xcode/contracts";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionStringOptionValue,
  getHarnessOptionCurrentValue,
} from "@xcode/shared/model";

import { isReasoningSelect } from "./modelTraits.ts";
import { resolveModelShortName } from "./harnessClients.ts";
import type { ThreadStructure } from "./state/models.ts";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";

export type HandoffTimelineRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "harnessInstanceId" | "modelSelection"
>;

export type HandoffEndpoints = ReturnType<typeof resolveHandoffEndpoints>;

export function resolvePendingHandoff(
  projection: Pick<ThreadStructure, "runs" | "visibleTurnItems"> | null | undefined,
  selection: ModelSelection | null | undefined,
  harnesses: ReadonlyArray<ServerHarness>,
  // `/clear` armed a fresh session for the next message.
  freshSession = false,
): HandoffEndpoints | null {
  // A thread with an empty timeline has nothing to hand off. Any loaded row
  // counts: paging can leave a window of only tool rows.
  if (freshSession || !projection?.visibleTurnItems.length) return null;
  // A fresh session starts without the earlier conversation, so nothing is handed off to it,
  // from `/clear` until its run starts. A fresh run cancelled before starting no longer counts,
  // and a scheduled task's fresh run is a side conversation that leaves the thread's in place.
  const latest = projection.runs.findLast((run) => run.status !== "rolled_back");
  if (
    latest?.freshContext === true &&
    latest.startedAt === null &&
    (latest.status === "preparing" || latest.status === "queued" || latest.status === "starting") &&
    !projection.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        item.runId === latest.id &&
        item.scheduledTaskId !== undefined,
    )
  ) {
    return null;
  }
  // The handoff row is committed before the provider starts. Use its destination
  // during startup so the footer does not duplicate the committed handoff.
  const from = projection.runs.findLast(
    (run) =>
      run.status !== "rolled_back" &&
      (run.startedAt !== null || (run.status === "starting" && run.contextHandoffId !== null)),
  )?.modelSelection;
  if (from === undefined || selection == null) return null;
  return canContinueConversation(from.instanceId, selection.instanceId, harnesses)
    ? null
    : { from: [from], to: selection };
}

/** Whether `to` resumes a conversation held by `from`, instead of starting its own. */
export function canContinueConversation(
  from: HarnessInstanceId,
  to: HarnessInstanceId,
  harnesses: ReadonlyArray<ServerHarness>,
): boolean {
  if (from === to) return true;
  const source = harnesses.find((harness) => harness.instanceId === from);
  const target = harnesses.find((harness) => harness.instanceId === to);
  return (
    source?.continuation?.groupKey !== undefined &&
    source.driver === target?.driver &&
    source.continuation.groupKey === target.continuation?.groupKey
  );
}

export function resolveHandoffEndpoints(
  item: Pick<
    Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
    "runId" | "fromModelSelections" | "fromHarnessInstanceIds" | "toModel" | "toHarnessInstanceId"
  >,
  runs: ReadonlyArray<HandoffTimelineRun>,
) {
  const handoffRun = item.runId === null ? undefined : runs.find((run) => run.id === item.runId);
  const toModel =
    item.toModel ??
    (handoffRun !== undefined && handoffRun.harnessInstanceId === item.toHarnessInstanceId
      ? handoffRun.modelSelection.model
      : undefined);
  const fromEndpoints: ReadonlyArray<{
    readonly instanceId: HarnessInstanceId;
    readonly model?: string | undefined;
  }> =
    item.fromModelSelections !== undefined && item.fromModelSelections.length > 0
      ? item.fromModelSelections
      : item.fromHarnessInstanceIds.map((instanceId) => ({
          instanceId,
          model: latestRunModelBefore(runs, instanceId, handoffRun?.ordinal),
        }));
  return { from: fromEndpoints, to: { instanceId: item.toHarnessInstanceId, model: toModel } };
}

function latestRunModelBefore(
  runs: ReadonlyArray<HandoffTimelineRun>,
  instanceId: HarnessInstanceId,
  beforeOrdinal: number | undefined,
): string | undefined {
  let latest: HandoffTimelineRun | undefined;
  for (const run of runs) {
    if (run.harnessInstanceId !== instanceId) continue;
    if (beforeOrdinal !== undefined && run.ordinal >= beforeOrdinal) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest?.modelSelection.model;
}

export interface ModelSwitchChange {
  readonly modelChanged: boolean;
  /** Effort labels, set only when the effort changed. */
  readonly effort: { readonly from: string; readonly to: string } | null;
}

/**
 * What a recorded model switch visibly changed, or null when it changed neither the model nor the
 * effort. The composer omits an untouched effort, so an unset effort reads as the model's default.
 */
export function resolveModelSwitchChange(
  { from, to }: OrchestrationV2ModelSwitch,
  harnesses: ReadonlyArray<ServerHarness>,
): ModelSwitchChange | null {
  const modelsOf = (selection: ModelSelection) =>
    harnesses.find((harness) => harness.instanceId === selection.instanceId)?.models;
  const fromEffort = resolveEffort(from, modelsOf(from));
  const toEffort = resolveEffort(to, modelsOf(to));
  const modelChanged = from.model !== to.model;
  const effort =
    fromEffort && toEffort && fromEffort.value !== toEffort.value
      ? { from: fromEffort.label, to: toEffort.label }
      : null;
  return modelChanged || effort ? { modelChanged, effort } : null;
}

/**
 * The note under the message that switched models, such as `GPT-5 → Mini` or `Medium → High`,
 * or null when the switch changed nothing visible.
 */
export function resolveModelSwitchLabel(
  modelSwitch: OrchestrationV2ModelSwitch,
  harnesses: ReadonlyArray<ServerHarness>,
  displayModelName: (model: ServerHarnessModel, harness: ServerHarness | undefined) => string = (
    model,
    harness,
  ) => resolveModelShortName(model, harness?.driver) ?? model.name,
): string | null {
  const change = resolveModelSwitchChange(modelSwitch, harnesses);
  if (change === null) return null;
  const nameOf = (selection: ModelSelection) => {
    const harness = harnesses.find((candidate) => candidate.instanceId === selection.instanceId);
    const model = harness?.models.find((candidate) => candidate.slug === selection.model);
    return model ? displayModelName(model, harness) : selection.model;
  };
  const describe = (selection: ModelSelection, effort: string | undefined) =>
    [change.modelChanged ? nameOf(selection) : null, effort].filter(Boolean).join(" ");
  return `${describe(modelSwitch.from, change.effort?.from)} → ${describe(modelSwitch.to, change.effort?.to)}`;
}

/** The composer's reasoning control for the model; stated values only when the catalog lacks it. */
function resolveEffort(
  selection: ModelSelection,
  models: ReadonlyArray<ServerHarnessModel> | undefined,
): { readonly value: string; readonly label: string } | undefined {
  const model = models?.find((candidate) => candidate.slug === selection.model);
  if (model === undefined) {
    const value = REASONING_EFFORT_OPTION_IDS.map((id) =>
      getModelSelectionStringOptionValue(selection, id),
    ).find((candidate) => candidate !== undefined);
    return value === undefined ? undefined : { value, label: statedEffortLabel(value) };
  }
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelect);
  if (descriptor === undefined) return undefined;
  const value =
    getModelSelectionStringOptionValue(selection, descriptor.id) ??
    getHarnessOptionCurrentValue(descriptor, selection);
  if (typeof value !== "string") return undefined;
  return {
    value,
    label:
      descriptor.options.find((option) => option.id === value)?.label ?? statedEffortLabel(value),
  };
}

const statedEffortLabel = (value: string) =>
  value === DEFAULT_VARIANT_CHOICE_ID ? "Default" : value;
