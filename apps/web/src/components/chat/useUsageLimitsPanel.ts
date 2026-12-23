import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react";

import type {
  EnvironmentId,
  HarnessInstanceId,
  ServerHarness,
  UsageLimitSourceSnapshots,
} from "@xcode/contracts";
import { collectHarnessUsageLimits, hasHarnessUsageLimits } from "@xcode/shared/usageLimits";
import { useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { toastManager } from "../ui/toast";
import { usageLimitsBannerItem } from "./ComposerUsageLimits";

const noLiveHarnessesAtom = Atom.make<ReadonlyArray<ServerHarness> | null>(null);

/** Keep opened data live. Retain hidden panels during reconnect; clear when quota-spending work resumes. */
export function useUsageLimitsPanel(input: {
  readonly environmentId: EnvironmentId;
  readonly harnessEnvironmentId: EnvironmentId | undefined;
  readonly threadKey: string;
  readonly panelKey: string | null;
  readonly harnessInstanceId: HarnessInstanceId | null;
  readonly model: string | null;
  readonly harnessDriver: ServerHarness["driver"] | null;
  readonly harnesses: readonly ServerHarness[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const {
    environmentId,
    harnessEnvironmentId,
    threadKey,
    panelKey,
    harnessInstanceId,
    model,
    harnessDriver,
    harnesses,
    sources,
  } = input;
  const messages = useMessages();
  const [panel, setPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  if (panel !== null && panelKey !== null && panel.key !== panelKey) {
    setPanel(null);
  }
  const activePanel =
    panel !== null && panelKey !== null && panel.key === panelKey && harnessInstanceId !== null
      ? panel
      : null;
  // `harnesses` ignores checkedAt; read the raw timestamps only while the panel is open.
  const liveHarnessesAtom =
    harnessEnvironmentId === undefined
      ? null
      : serverEnvironment.harnessesValueAtom(harnessEnvironmentId);
  const liveHarnesses =
    useAtomValue(
      activePanel !== null && liveHarnessesAtom !== null ? liveHarnessesAtom : noLiveHarnessesAtom,
    ) ?? harnesses;
  const report =
    activePanel !== null && harnessInstanceId !== null
      ? collectHarnessUsageLimits(harnessInstanceId, liveHarnesses, sources, activePanel.now, model)
      : null;
  const banner =
    report !== null && activePanel !== null
      ? // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
        usageLimitsBannerItem(
          `usage-limits:${activePanel.key}:${activePanel.now}`,
          report,
          environmentId,
          () => setPanel(null),
          messages,
        )
      : null;
  // Intercept /usage-limits only when Limits has selected-harness data.
  const offered =
    harnessDriver !== null && hasHarnessUsageLimits(harnessDriver, harnesses, sources);

  const open = useStableCallback(() => {
    const now = Date.now();
    const live =
      (liveHarnessesAtom === null ? null : appAtomRegistry.get(liveHarnessesAtom)) ?? harnesses;
    const nextReport =
      harnessInstanceId !== null && panelKey !== null
        ? collectHarnessUsageLimits(harnessInstanceId, live, sources, now, model)
        : null;
    if (nextReport && panelKey !== null) {
      setPanel({ key: panelKey, threadKey, now });
      return true;
    }
    setPanel(null);
    toastManager.add({
      type: "info",
      title: messages(msg("Usage limits are unavailable for this harness")),
    });
    return false;
  });
  // Async responses may clear only their originating thread's panel.
  const clearFor = useStableCallback((originThreadKey: string) =>
    setPanel((current) =>
      current !== null && current.threadKey === originThreadKey ? null : current,
    ),
  );

  return { banner, offered, open, clearFor };
}
