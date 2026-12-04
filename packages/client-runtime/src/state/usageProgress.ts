import type { UsageHarnessKind, UsageSummary } from "@xcode/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

interface UsageProgressEnvironment {
  readonly label: string;
  readonly isConnected: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

export function usageEnvironmentProgress(
  environment: UsageProgressEnvironment,
  refreshing = false,
) {
  const { summary } = environment;
  if (!environment.isConnected || environment.error !== null) return { phase: "inactive" } as const;
  if (summary === null) return { phase: "loading" } as const;
  if (refreshing) return { phase: "stale" } as const;
  if (!environment.isPending) return { phase: "ready" } as const;
  const harnesses = [
    ...new Set(
      summary.sources.flatMap((source) => (source.refreshing ? [source.fingerprint.harness] : [])),
    ),
  ];
  return harnesses.length > 0
    ? ({ phase: "partway", harnesses } as const)
    : ({ phase: "stale" } as const);
}

export function updatingHarnessesLabel(
  harnesses: readonly UsageHarnessKind[],
  harnessLabel: (harness: UsageHarnessKind) => string,
  resolve: MFunctionType = mFallback,
) {
  return harnesses.length === 1
    ? resolve(msg("Updating {provider}…", { provider: harnessLabel(harnesses[0]!) }))
    : resolve(msg("Updating {count} harnesses…", { count: harnesses.length }));
}

export function usageProgress(
  environments: readonly UsageProgressEnvironment[],
  {
    refreshing = false,
    harnessLabel,
  }: {
    readonly refreshing?: boolean;
    readonly harnessLabel: (harness: UsageHarnessKind) => string;
  },
  resolve: MFunctionType = mFallback,
) {
  const progress = environments.map((environment) => ({
    label: environment.label,
    ...usageEnvironmentProgress(environment, refreshing),
  }));
  const waiting = progress.filter(({ phase }) => phase === "loading" || phase === "stale");
  const harnesses = [
    ...new Set(progress.flatMap((entry) => (entry.phase === "partway" ? entry.harnesses : []))),
  ];
  const answered = progress.some(({ phase }) => phase === "partway" || phase === "ready");
  return {
    dimmed: !answered && progress.some(({ phase }) => phase === "stale"),
    label:
      waiting.length === 0
        ? harnesses.length === 0
          ? null
          : updatingHarnessesLabel(harnesses, harnessLabel, resolve)
        : environments.length === 1
          ? resolve(msg("Updating…"))
          : waiting.length === 1
            ? resolve(msg("Updating {environment}…", { environment: waiting[0]!.label }))
            : resolve(msg("Updating {count} environments…", { count: waiting.length })),
  };
}

export function usageLoadingState(
  environments: readonly UsageProgressEnvironment[],
  refreshing = false,
) {
  const harnesses = new Set<UsageHarnessKind>();
  let everyHarness = false;
  for (const environment of environments) {
    const progress = usageEnvironmentProgress(environment, refreshing);
    if (progress.phase === "loading" || progress.phase === "stale") everyHarness = true;
    if (progress.phase === "partway")
      for (const harness of progress.harnesses) harnesses.add(harness);
  }
  return { partial: everyHarness || harnesses.size > 0, everyHarness, harnesses };
}
