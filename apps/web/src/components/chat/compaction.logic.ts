import type { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import { msg } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "../../i18n/messages";
import {
  resolveSelectableHarnessInstanceEntry,
  type HarnessInstanceEntry,
} from "../../harnessInstances";

function harnessSupportsManualCompaction(
  harness: HarnessInstanceEntry | null | undefined,
): boolean {
  return harness?.snapshot.slashCommands.some((command) => command.name === "compact") ?? false;
}

export function hasAvailableCompactionHarness(input: {
  readonly harnesses: ReadonlyArray<HarnessInstanceEntry>;
  readonly driverKind: HarnessDriverKind;
  readonly instanceId: HarnessInstanceId | null;
  readonly lockedInstanceId: HarnessInstanceId | null;
}): boolean {
  const driverHarnesses = input.harnesses.filter(
    (harness) => harness.driverKind === input.driverKind,
  );
  const lockedContinuationGroupKey = input.lockedInstanceId
    ? driverHarnesses.find((harness) => harness.instanceId === input.lockedInstanceId)
        ?.continuationGroupKey
    : undefined;
  const compatibleHarnesses = lockedContinuationGroupKey
    ? driverHarnesses.filter(
        (harness) => harness.continuationGroupKey === lockedContinuationGroupKey,
      )
    : driverHarnesses;

  return harnessSupportsManualCompaction(
    resolveSelectableHarnessInstanceEntry(compatibleHarnesses, input.instanceId ?? undefined),
  );
}

export function formatContextWindowCompactionMessage(
  autoCompactThreshold?: number | null,
  resolve: MessageResolver = m,
  locale: string = getActiveLocale(),
): string {
  if (typeof autoCompactThreshold === "number" && autoCompactThreshold > 0) {
    return resolve(
      msg("Compacts automatically at about {tokens} tokens.", {
        tokens: autoCompactThreshold.toLocaleString(locale),
      }),
    );
  }
  return resolve(msg("Context compacts automatically when needed."));
}
