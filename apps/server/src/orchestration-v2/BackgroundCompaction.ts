import type {
  ModelSelection,
  OrchestrationV2DomainEvent,
  OrchestrationV2HarnessThread,
  OrchestrationV2HarnessTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  ThreadId,
} from "@xcode/contracts";
import { modelSelectionsEqual } from "@xcode/shared/model";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";

// Codex starts its own background compaction at 65% of its compaction point
// (model_async_compact_threshold_percent), so other harnesses start there too.
const BACKGROUND_COMPACTION_START_RATIO = 0.65;

/** What a background compaction was made from, kept to tell whether the session moved on since. */
export interface BackgroundCompactionSource {
  readonly appThreadId: ThreadId;
  readonly harnessThreadId: HarnessThreadId;
  readonly harnessSessionId: HarnessSessionId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly sourceNativeThreadId: string;
  readonly modelSelection: ModelSelection;
  /** False for a harness that records a head after every turn, where a head is not a rewind. */
  readonly requiresUnpinnedHead: boolean;
  /** The session's context size when the copy was cut. */
  readonly usedTokensAtCut: number;
}

/** A prepare registered before it has read what it copies; any change to its thread drops it. */
export interface BackgroundCompactionStart {
  readonly appThreadId: ThreadId;
  readonly harnessThreadId: HarnessThreadId;
}

export interface PreparedBackgroundCompaction extends BackgroundCompactionSource {
  readonly prepared: HarnessAdapter.HarnessAdapterPreparedCompaction;
}

/**
 * The session is close enough to the harness's own compaction point to prepare one beside it.
 * `sessionThreshold` is the point the session reports when its token usage does not.
 */
export function shouldPrepareBackgroundCompaction(
  usage: OrchestrationV2HarnessTurnTokenUsage | undefined,
  sessionThreshold?: number,
  retainedTokens = 0,
): boolean {
  const threshold = usage?.autoCompactThreshold ?? sessionThreshold;
  return (
    usage !== undefined &&
    threshold !== undefined &&
    usage.usedTokens - retainedTokens >=
      BACKGROUND_COMPACTION_START_RATIO * (threshold - retainedTokens)
  );
}

/** The domain event shows the session moved on from what the compaction was made from. */
export function invalidatesBackgroundCompaction(
  source: BackgroundCompactionSource | BackgroundCompactionStart,
  event: OrchestrationV2DomainEvent,
): boolean {
  const starting = !("sourceNativeThreadId" in source);
  switch (event.type) {
    case "harness-thread.updated":
      return (
        event.payload.id === source.harnessThreadId &&
        (starting ||
          event.payload.harnessSessionId !== source.harnessSessionId ||
          event.payload.nativeThreadRef?.nativeId !== source.sourceNativeThreadId ||
          (source.requiresUnpinnedHead && event.payload.nativeConversationHeadRef !== null))
      );
    case "turn-item.updated":
      return (
        event.payload.type === "compaction" &&
        event.payload.harnessThreadId === source.harnessThreadId
      );
    case "run.created":
      return (
        event.threadId === source.appThreadId &&
        (starting ||
          event.payload.harnessThreadId !== source.harnessThreadId ||
          !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection))
      );
    case "thread.model-selection-updated":
      return (
        event.threadId === source.appThreadId &&
        (starting || !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection))
      );
    // A prepare runs on its session's process, and a copy applies only through that session.
    case "harness-session.detached":
      return (
        event.threadId === source.appThreadId &&
        (starting || event.payload.harnessSessionId === source.harnessSessionId)
      );
    case "harness-session.updated":
      return (
        event.threadId === source.appThreadId &&
        (starting || event.payload.id === source.harnessSessionId) &&
        (event.payload.status === "stopped" || event.payload.status === "error")
      );
    // Stop/Force stop interrupt a run (may keep the session); rollback discards runs.
    case "run.updated":
      return (
        event.payload.harnessThreadId === source.harnessThreadId &&
        (event.payload.status === "interrupted" || event.payload.status === "rolled_back")
      );
    case "thread.archived":
    case "thread.deleted":
    case "thread.harness-switched":
      return event.threadId === source.appThreadId;
    default:
      return false;
  }
}

/** The run about to start may use the compaction: same native session, head and selection. */
export function backgroundCompactionMatches(
  source: BackgroundCompactionSource,
  current: {
    readonly harnessThread: OrchestrationV2HarnessThread;
    readonly run: Pick<OrchestrationV2Run, "harnessInstanceId" | "modelSelection">;
  },
): boolean {
  return (
    current.harnessThread.id === source.harnessThreadId &&
    current.harnessThread.harnessSessionId === source.harnessSessionId &&
    current.harnessThread.nativeThreadRef?.nativeId === source.sourceNativeThreadId &&
    (!source.requiresUnpinnedHead || current.harnessThread.nativeConversationHeadRef === null) &&
    current.run.harnessInstanceId === source.harnessInstanceId &&
    modelSelectionsEqual(current.run.modelSelection, source.modelSelection)
  );
}

/**
 * The last reported usage of each earlier run on the provider thread, oldest run first. Only runs
 * still in the history count, and none from before its latest compaction.
 */
export function harnessThreadUsageByRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "harnessTurns" | "turnItems"
  >,
  harnessThreadId: HarnessThreadId,
  beforeRunOrdinal: number,
): ReadonlyArray<OrchestrationV2HarnessTurnTokenUsage> {
  const ordinalOf = new Map(
    projection.runs.flatMap((run) =>
      run.status === "rolled_back" ? [] : [[run.id, run.ordinal] as const],
    ),
  );
  const compactedAt = Math.max(
    -Infinity,
    ...projection.turnItems.flatMap((item) => {
      const ordinal = item.runId === null ? undefined : ordinalOf.get(item.runId);
      return item.type === "compaction" &&
        item.status === "completed" &&
        item.harnessThreadId === harnessThreadId &&
        ordinal !== undefined &&
        ordinal < beforeRunOrdinal
        ? [ordinal]
        : [];
    }),
  );
  const runOrdinalByAttempt = new Map(
    projection.attempts.flatMap((attempt) => {
      const ordinal = ordinalOf.get(attempt.runId);
      return ordinal === undefined || ordinal >= beforeRunOrdinal || ordinal < compactedAt
        ? []
        : [[attempt.id, ordinal] as const];
    }),
  );
  const latestByRun = new Map<number, OrchestrationV2HarnessTurnTokenUsage>();
  for (const turn of projection.harnessTurns) {
    const ordinal =
      turn.runAttemptId === null ? undefined : runOrdinalByAttempt.get(turn.runAttemptId);
    if (turn.harnessThreadId !== harnessThreadId || ordinal === undefined) continue;
    const usage = turn.tokenUsage;
    const current = latestByRun.get(ordinal);
    if (
      usage !== undefined &&
      (current === undefined || Date.parse(usage.updatedAt) >= Date.parse(current.updatedAt))
    ) {
      latestByRun.set(ordinal, usage);
    }
  }
  return [...latestByRun.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, usage]) => usage);
}

export function backgroundCompactionTokenCounts(
  compaction: PreparedBackgroundCompaction,
  latest: OrchestrationV2HarnessTurnTokenUsage | undefined,
) {
  const { afterTokenCount, tokensAtCut } = compaction.prepared;
  if (afterTokenCount === undefined || latest === undefined) return undefined;
  // Usage when the copy was started can be past a cut placed behind work still in flight.
  const tailTokens = Math.max(0, latest.usedTokens - (tokensAtCut ?? compaction.usedTokensAtCut));
  return { beforeTokenCount: latest.usedTokens, afterTokenCount: afterTokenCount + tailTokens };
}

/**
 * Why the starting run switches to the copy, `does_not_fit` once it never can, or null for later.
 * A bare /compact takes it, other slash commands never do, and other runs only when the last
 * run's growth would pass the compaction point. The copy plus the tail must stay below a known
 * point.
 */
export function backgroundCompactionApplyReason(input: {
  readonly compaction: PreparedBackgroundCompaction;
  /** `other_slash` is a native command other than a bare /compact, such as `/compact <focus>`. */
  readonly message: "compaction" | "other_slash" | "normal";
  readonly usageByRun: ReadonlyArray<OrchestrationV2HarnessTurnTokenUsage>;
  readonly sessionThreshold?: number | undefined;
}): "compaction_command" | "compaction_due" | "does_not_fit" | null {
  if (input.message === "other_slash") return null;
  const latest = input.usageByRun.at(-1);
  const threshold = latest?.autoCompactThreshold ?? input.sessionThreshold;
  if (input.compaction.prepared.afterTokenCount !== undefined) {
    const counts = backgroundCompactionTokenCounts(input.compaction, latest);
    if (counts === undefined || threshold === undefined) return null;
    if (counts.afterTokenCount >= threshold) return "does_not_fit";
  }
  if (input.message === "compaction") return "compaction_command";
  const previous = input.usageByRun.at(-2);
  if (latest === undefined || previous === undefined || threshold === undefined) return null;
  const growth = Math.max(0, latest.usedTokens - previous.usedTokens);
  return latest.usedTokens + growth >= threshold ? "compaction_due" : null;
}
