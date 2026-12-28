import type { HarnessStatusKey } from "@xcode/client-runtime/harness-status";

export const HARNESS_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/50",
  },
  error: {
    dot: "bg-destructive",
  },
  neutral: {
    dot: "bg-muted-foreground",
  },
  ready: {
    dot: "bg-success",
  },
  warning: {
    dot: "bg-warning",
  },
} as const satisfies Record<HarnessStatusKey, { readonly dot: string }>;
