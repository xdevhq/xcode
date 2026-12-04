import type { UsageHarnessKind } from "@xcode/contracts";
import type { DailyTotals } from "@xcode/shared/usageMerge";

import { HARNESS_ORDER } from "./usageHarnesses";

export type UsageChartMetric = "cost" | "tokens";

export interface UsageChartDay {
  readonly day: string;
  readonly values: readonly { readonly harness: UsageHarnessKind; readonly value: number }[];
  readonly total: number;
}

export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  return days.map((day) => {
    const totals = byDay.get(day);
    const values = HARNESS_ORDER.map((harness) => {
      const entry = totals?.byHarness.get(harness);
      const value = entry === undefined ? 0 : metric === "cost" ? entry.costUsd : entry.totalTokens;
      return { harness, value };
    });
    return {
      day,
      values,
      total: values.reduce((sum, entry) => sum + entry.value, 0),
    };
  });
}
