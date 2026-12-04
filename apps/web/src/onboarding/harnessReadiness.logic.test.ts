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

  it("does not offer installation or sign-in for disabled providers", () => {
    expect(getOnboardingHarnessState({ ...readyCodex, enabled: false, installed: false })).toBe(
      "disabled",
    );
    expect(getOnboardingHarnessState({ ...readyCodex, status: "disabled" })).toBe("disabled");
  });

  it("offers installation only when an enabled provider is missing", () => {
    expect(getOnboardingHarnessState({ ...readyCodex, installed: false, status: "error" })).toBe(
      "install",
    );
  });
});

describe("resolveOnboardingHarnessLoginCommand", () => {
  it("uses the selected Codex account binary", () => {
    const harness = { ...readyCodex, instanceId: HarnessInstanceId.make("codex_work") };

    expect(
      resolveOnboardingHarnessLoginCommand(
        harness,
        {
          ...DEFAULT_SERVER_SETTINGS,
          harnessInstances: {
            [harness.instanceId]: {
              driver: harness.driver,
              config: { binaryPath: "/opt/codex-work/bin/codex" },
            },
          },
        },
        "linux",
      ),
    ).toBe("/opt/codex-work/bin/codex login");
  });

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

  it("quotes a Claude path with shell metacharacters on POSIX", () => {
    const harness: ServerHarness = {
      ...readyCodex,
      driver: HarnessDriverKind.make("claudeAgent"),
      instanceId: HarnessInstanceId.make("claude"),
    };

    expect(
      resolveOnboardingHarnessLoginCommand(
        harness,
        {
          ...DEFAULT_SERVER_SETTINGS,
          harnessInstances: {
            [HarnessInstanceId.make("claude")]: {
              driver: HarnessDriverKind.make("claudeAgent"),
              config: {
                binaryPath: "/opt/Claude Tools/$current/claude",
              },
            },
          },
        },
        "linux",
      ),
    ).toBe("'/opt/Claude Tools/$current/claude' auth login");
  });

  it.each([
    ["~/my tools/codex", "~/'my tools/codex' login"],
    ["~\\my tools/codex", "~/'my tools/codex' login"],
    ["~/tools/codex's build", `~/'tools/codex'"'"'s build' login`],
    ["~\\tools\\codex's build", `~/'tools\\codex'"'"'s build' login`],
    ["~/tools/codex; echo unsafe", "~/'tools/codex; echo unsafe' login"],
  ])("keeps the home prefix expandable while quoting %s", (binaryPath, expectedCommand) => {
    expect(
      resolveOnboardingHarnessLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          harnessInstances: {
            [HarnessInstanceId.make("codex")]: {
              driver: HarnessDriverKind.make("codex"),
              config: {
                binaryPath,
              },
            },
          },
        },
        "linux",
      ),
    ).toBe(expectedCommand);
  });

  it("uses the default command when an old server reports an unknown shell", () => {
    expect(
      resolveOnboardingHarnessLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          harnessInstances: {
            [HarnessInstanceId.make("codex")]: {
              driver: HarnessDriverKind.make("codex"),
              config: {
                binaryPath: "/opt/Codex Tools/codex",
              },
            },
          },
        },
        "unknown",
      ),
    ).toBe("codex login");
  });
});
