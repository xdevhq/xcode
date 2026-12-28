import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import type { ServerConfig } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyHarnessDraft,
  EMPTY_HARNESS_DRAFT,
  hasHarnessDraft,
  harnessDraftProblems,
  withHarnessDraftText,
} from "./harnessInstanceDraft.ts";
import { describeHarnessInstance } from "./harnessInstanceSettings.ts";

describe("harness instance draft", () => {
  const driver = HarnessDriverKind.make("claudeAgent");
  const describeSaved = (saved: object) =>
    describeHarnessInstance({
      config: {
        environment: { label: "Mac", capabilities: {} },
        settings: { harnessInstances: {}, projectSettingsOverrides: {} },
      } as unknown as ServerConfig,
      harnesses: [],
      row: {
        instanceId: HarnessInstanceId.make("claudeAgent"),
        driver,
        isDefault: true,
        explicitInstance: { driver, ...saved },
      },
      projectIds: null,
    });

  it("saves only the typed text, on top of what was saved meanwhile", () => {
    const { instance } = describeSaved({ config: { binaryPath: "claude" } });
    const draft = withHarnessDraftText(
      EMPTY_HARNESS_DRAFT,
      instance,
      "config.binaryPath",
      "/opt/claude",
    );

    expect(
      applyHarnessDraft(
        draft,
        describeSaved({ enabled: false, config: { binaryPath: "claude", launchArgs: "--x" } }),
      ),
    ).toEqual({
      driver,
      enabled: false,
      config: { binaryPath: "/opt/claude", launchArgs: "--x" },
    });
    expect(
      hasHarnessDraft(withHarnessDraftText(draft, instance, "config.binaryPath", "claude")),
    ).toBe(false);
  });

  it("names the texts that cannot be saved", () => {
    const description = describeSaved({});
    const draft = withHarnessDraftText(
      EMPTY_HARNESS_DRAFT,
      description.instance,
      "config.autoCompactWindow",
      "50",
    );
    expect([...harnessDraftProblems(draft, description)]).toEqual(["config.autoCompactWindow"]);
  });
});
