import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getHarnessSummary } from "./harnessStatus.ts";

const harness: ServerHarness = {
  instanceId: HarnessInstanceId.make("codex"),
  driver: HarnessDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getHarnessSummary", () => {
  it("does not hide a harness error behind a previous authenticated state", () => {
    expect(
      getHarnessSummary({
        ...harness,
        status: "error",
        message: "The harness process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The harness process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their harness status is error", () => {
    expect(
      getHarnessSummary({
        ...harness,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not authenticated",
      detail: "Run codex login.",
    });
  });
});
