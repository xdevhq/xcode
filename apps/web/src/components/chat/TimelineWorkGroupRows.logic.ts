import { toServerClock } from "@xcode/client-runtime/clock";
import type { EnvironmentId } from "@xcode/contracts";
import type { M } from "gt-react";
import { formatWholeSecondsDuration } from "@xcode/shared/orchestrationTimingCopy";

export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
): string {
  const startedAtMs = Date.parse(startIso);
  return formatWholeSecondsDuration(toServerClock(environmentId, Date.now()) - startedAtMs, m);
}
