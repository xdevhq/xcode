import {
  DEFAULT_SERVER_SETTINGS,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getOnboardingHarnessState,
  resolveOnboardingHarnessLoginCommand,
} from "./harnessReadiness.logic";

const readyCodex: ServerHarness = {
  instanceId: HarnessInstanceId.make("codex"),
  driver: HarnessDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getOnboardingHarnessState", () => {
  it("treats authenticated providers as ready only when their provider status is ready", () => {
    expect(getOnboardingHarnessState({ ...readyCodex, auth: { status: "authenticated" } })).toBe(
      "ready",
    );
    expect(
      getOnboardingHarnessState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "error",
      }),
    ).toBe("attention");
    expect(
      getOnboardingHarnessState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "warning",
      }),
    ).toBe("attention");
  });

  it("offers sign-in only when the server reports an authentication failure", () => {
    expect(
      getOnboardingHarnessState({
        ...readyCodex,
        status: "error",
        auth: { status: "unauthenticated" },
      }),
    ).toBe("signIn");
    expect(getOnboardingHarnessState({ ...readyCodex, status: "error" })).toBe("attention");
    expect(getOnboardingHarnessState({ ...readyCodex, status: "warning" })).toBe("attention");
  });

  it("offers installation only when an enabled provider is missing", () => {
    expect(getOnboardingHarnessState({ ...readyCodex, installed: false, status: "error" })).toBe(
      "install",
    );
  });
});

describe("resolveOnboardingHarnessLoginCommand", () => {
  it("quotes a Codex path with spaces for PowerShell", () => {
    expect(
      resolveOnboardingHarnessLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          harnessInstances: {
            [HarnessInstanceId.make("codex")]: {
              driver: HarnessDriverKind.make("codex"),
              config: {
                binaryPath: "C:\\Program Files\\Codex & Tools\\codex.exe",
              },
            },
          },
        },
        "windows",
      ),
    ).toBe("& 'C:\\Program Files\\Codex & Tools\\codex.exe' login");
  });
});
