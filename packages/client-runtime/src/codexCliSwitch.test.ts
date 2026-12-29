import { HarnessDriverKind, HarnessInstanceId, type HarnessInstanceConfig } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatGptSwitchBack, codexCliSwitch } from "./codexCliSwitch.ts";

const driver = HarnessDriverKind.make("codex");
const codex = HarnessInstanceId.make("codex");
const work = HarnessInstanceId.make("codex_work");

const harness = (runtimePaths?: ServerHarness["runtimePaths"]) =>
  ({ driver, ...(runtimePaths ? { runtimePaths } : {}) }) as ServerHarness;
const connection = (config: Record<string, unknown> = {}): HarnessInstanceConfig => ({
  driver,
  enabled: false,
  config: { ...config, setupMode: "managed" },
});
const HOME = "/home/me/.codex";
const WORK_HOME = "/state/harnesses/codex/codex_work/shadow";

describe("codexCliSwitch", () => {
  // Without its own folder an account signs in over the default Codex and the user's terminal.
  it.each([
    {
      name: "the default instance keeps its home, whatever CODEX_HOME says",
      instanceId: codex,
      config: {},
      paths: { homePath: HOME, shadowHomePath: null },
      expected: { homePath: HOME },
    },
    {
      name: "another account keeps its own folder",
      instanceId: work,
      config: {},
      paths: { homePath: HOME, shadowHomePath: WORK_HOME },
      expected: { homePath: HOME, shadowHomePath: WORK_HOME },
    },
    {
      name: "folders the user set win",
      instanceId: work,
      config: { homePath: "~/c", shadowHomePath: "~/w" },
      paths: { homePath: HOME, shadowHomePath: WORK_HOME },
      expected: { homePath: "~/c", shadowHomePath: "~/w" },
    },
  ])("$name", ({ instanceId, config, paths, expected }) => {
    const instance = connection(config);
    const offer = codexCliSwitch({
      instanceId,
      instance,
      harness: harness(paths),
      policy: undefined,
    });
    if (offer?.kind !== "ready") throw new Error("expected a switch");
    expect(offer.next).toEqual({
      driver,
      enabled: false,
      config: { setupMode: "existing", switchedFromChatGpt: true, ...expected },
    });
    const back = chatGptSwitchBack({
      instanceId,
      instance: offer.next,
      harness: undefined,
      policy: undefined,
    });
    expect(back).toEqual({ ...instance, config: { setupMode: "managed", ...expected } });
  });

  it("refuses an account whose folder an older server does not report", () => {
    expect(
      codexCliSwitch({
        instanceId: work,
        instance: connection(),
        harness: harness(),
        policy: undefined,
      }),
    ).toEqual({ kind: "updateServer" });
  });
});
