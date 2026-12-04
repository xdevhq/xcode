import { describe, expect, it } from "@effect/vitest";

import { guestThreadModel } from "./guestView.ts";

describe("guestThreadModel", () => {
  const harnesses = [
    {
      instanceId: "claude-work",
      driver: "claudeAgent",
      models: [
        {
          slug: "claude-opus",
          name: "Claude Opus",
          shortName: "Opus",
          provider: "anthropic",
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "claude-sonnet",
          name: "Claude Sonnet",
          provider: "bedrock",
          isCustom: false,
          capabilities: null,
        },
      ],
    },
  ] as unknown as Parameters<typeof guestThreadModel>[1];

  it("names the model as the owner's picker does, or by its id when it is not listed", () => {
    const selection = (instanceId: string, model: string) =>
      ({ instanceId, model }) as Parameters<typeof guestThreadModel>[0];
    expect(guestThreadModel(selection("claude-work", "claude-opus"), harnesses)).toEqual({
      driver: "claudeAgent",
      name: "Claude Opus",
      shortName: "Opus",
    });
    // Only a provider other than the harness's own service is worth naming.
    expect(guestThreadModel(selection("claude-work", "claude-sonnet"), harnesses)).toEqual({
      driver: "claudeAgent",
      name: "Claude Sonnet",
      provider: "bedrock",
    });
    expect(guestThreadModel(selection("removed", "gpt-5"), harnesses)).toEqual({
      driver: null,
      name: "gpt-5",
    });
  });
});
