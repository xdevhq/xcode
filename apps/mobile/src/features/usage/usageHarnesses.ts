import { HARNESS_DISPLAY_NAMES, HarnessDriverKind, type UsageHarnessKind } from "@xcode/contracts";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { harnessColors } from "./harnessColors";

export const HARNESS_ORDER: readonly UsageHarnessKind[] = [
  "codex",
  "claude",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "omp",
  "muse",
];

export function usageHarnessKind(driver: string): UsageHarnessKind | null {
  if (driver === "claudeAgent") return "claude";
  return HARNESS_ORDER.find((kind) => kind === driver) ?? null;
}

export const HARNESS_LABEL: Record<UsageHarnessKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: HARNESS_DISPLAY_NAMES[HarnessDriverKind.make("grok")] ?? "Grok",
  cursor: HARNESS_DISPLAY_NAMES[HarnessDriverKind.make("cursor")] ?? "Grok Build",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  omp: "OMP",
  muse: "Muse Code",
};

export function useHarnessColors(): Record<UsageHarnessKind, string> {
  return harnessColors(useAppearancePreferences().themeAppearance);
}

export function useUsageMixColors() {
  const { themeAppearance: scheme } = useAppearancePreferences();
  const dark = scheme === "dark";
  return {
    input: dark ? "#939393" : "#848484",
    cacheRead: dark ? "#646464" : "#c0c0c0",
    cacheWrite: dark ? "#b5b5b5" : "#6d6d6d",
    output: dark ? "#e6e6e6" : "#3c3c43",
    other: dark ? "#7a7a7a" : "#a3a3a3",
    standard: dark ? "#646464" : "#b8b8b8",
    fast: dark ? "#a3a3a3" : "#797979",
    ultrafast: dark ? "#e6e6e6" : "#3c3c43",
  };
}
