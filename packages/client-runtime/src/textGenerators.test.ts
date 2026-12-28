import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { nextTextGeneratorId } from "./textGenerators.ts";

describe("nextTextGeneratorId", () => {
  it("skips ids that would make a selection name another target", () => {
    const settings = {
      harnessInstances: {
        [HarnessInstanceId.make("openai")]: { driver: HarnessDriverKind.make("codex") },
      },
      textGenerators: {
        [HarnessInstanceId.make("openai-2")]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };
    const harnesses = [{ instanceId: HarnessInstanceId.make("openai-3") }];

    expect(nextTextGeneratorId("openai", settings, harnesses)).toBe("openai-4");
    // A driver's default instance id is taken even before it has a snapshot or config.
    expect(nextTextGeneratorId("cursor", settings, [])).toBe("cursor-2");
    expect(nextTextGeneratorId("openrouter", settings, harnesses)).toBe("openrouter");
  });
});
