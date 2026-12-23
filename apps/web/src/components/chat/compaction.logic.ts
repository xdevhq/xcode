import type { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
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
  resolve: MessageResolver = mSource,
  locale?: string,
): string {
  if (typeof autoCompactThreshold === "number" && autoCompactThreshold > 0) {
    return resolve(
      msg`Compacts automatically at about ${{ tokens: autoCompactThreshold.toLocaleString(locale) }} tokens.`,
    );
  }
  return resolve(msg("Context compacts automatically when needed."));
}
