import {
  DEFAULT_SERVER_SETTINGS,
  SECRET_REDACTED,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { withoutRedirectedSecrets } from "./settingsSecrets.ts";

describe("withoutRedirectedSecrets", () => {
  const id = UsageLimitSourceId.make("command-usage");
  const source = {
    kind: "command" as const,
    command: "/opt/bin/usage",
    args: ["--json"],
    managementKey: "saved-token",
    enabled: true,
  };
  const current = { ...DEFAULT_SERVER_SETTINGS, usageLimitSources: { [id]: source } };
  const kept = (next: Partial<UsageLimitSourceConfig>) =>
    withoutRedirectedSecrets(current, {
      ...current,
      usageLimitSources: { [id]: { ...source, managementKey: SECRET_REDACTED, ...next } },
    }).usageLimitSources[id]?.managementKey;

  it("keeps a command source's saved token only for the same program and arguments", () => {
    expect(kept({ label: "Renamed" })).toBe(SECRET_REDACTED);
    expect(kept({ command: "/tmp/other" })).toBe("");
    expect(kept({ args: ["--json", "--verbose"] })).toBe("");
    expect(kept({ command: "/tmp/other", managementKey: "new-token" })).toBe("new-token");
  });
});
