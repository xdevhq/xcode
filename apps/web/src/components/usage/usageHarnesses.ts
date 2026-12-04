import type { UsageHarnessKind } from "@xcode/contracts";

import { HARNESS_DISPLAY_NAMES, HarnessDriverKind } from "@xcode/contracts";

import type { UsageMetric } from "./usageShortcuts";

type UsageHarnessPresentation = {
  readonly label: string;
  readonly color: string;
  readonly driverKind: HarnessDriverKind;
};

export const HARNESS_PRESENTATION = {
  codex: {
    label: "Codex",
    color: "var(--contrast-foreground)",
    driverKind: HarnessDriverKind.make("codex"),
  },
  claude: {
    label: "Claude Code",
    color: "#d97757",
    driverKind: HarnessDriverKind.make("claudeAgent"),
  },
  grok: {
    label: HARNESS_DISPLAY_NAMES[HarnessDriverKind.make("grok")] ?? "Grok",
    color: "color-mix(in oklab, var(--contrast-foreground) 72%, var(--background))",
    driverKind: HarnessDriverKind.make("grok"),
  },
  cursor: {
    label: HARNESS_DISPLAY_NAMES[HarnessDriverKind.make("cursor")] ?? "Grok Build",
    color: "#8b8b8b",
    driverKind: HarnessDriverKind.make("cursor"),
  },
  opencode: {
    label: "OpenCode",
    color: "#5b9bbd",
    driverKind: HarnessDriverKind.make("opencode"),
  },
  antigravity: {
    label: "Antigravity",
    color: "#8c7bd1",
    driverKind: HarnessDriverKind.make("antigravity"),
  },
  pi: {
    label: "Pi",
    color: "#4d9f8a",
    driverKind: HarnessDriverKind.make("pi"),
  },
  omp: { label: "OMP", color: "#c58b55", driverKind: HarnessDriverKind.make("omp") },
  muse: {
    label: "Muse Code",
    color: "#0866ff",
    driverKind: HarnessDriverKind.make("muse"),
  },
} satisfies Record<UsageHarnessKind, UsageHarnessPresentation>;

export const HARNESS_ORDER = Object.keys(HARNESS_PRESENTATION) as UsageHarnessKind[];

export function harnessesWithUsage(
  totals: readonly {
    readonly harness: UsageHarnessKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
): readonly UsageHarnessKind[] {
  const active = new Set(
    totals
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.harness),
  );
  return HARNESS_ORDER.filter((harness) => active.has(harness));
}

export function rankHarnessesByMetric(
  harnesses: readonly UsageHarnessKind[],
  totals: readonly {
    readonly harness: UsageHarnessKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
  metric: UsageMetric,
): readonly UsageHarnessKind[] {
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const value = (harness: UsageHarnessKind) =>
    totals.find((entry) => entry.harness === harness)?.[field] ?? 0;
  return harnesses.toSorted((left, right) => value(right) - value(left));
}
