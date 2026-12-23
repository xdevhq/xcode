import {
  HarnessDriverKind,
  type ModelCapabilities,
  type ServerHarnessModel,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getHarnessModelCapabilities } from "./harnessModels";

const PROVIDER = HarnessDriverKind.make("claudeAgent");

function capabilities(id: string): ModelCapabilities {
  return {
    optionDescriptors: [{ id, label: id, type: "boolean" }],
  };
}

function model(input: {
  slug: string;
  capabilities: ModelCapabilities;
  aliases?: ReadonlyArray<string>;
  isCustom?: boolean;
}): ServerHarnessModel {
  return {
    slug: input.slug,
    name: input.slug,
    ...(input.aliases ? { aliases: [...input.aliases] } : {}),
    provider: "test",
    isCustom: input.isCustom ?? false,
    capabilities: input.capabilities,
  };
}

function agentDescriptor(input: {
  options: ReadonlyArray<{ id: string; isDefault?: true }>;
  currentValue: string;
}) {
  const caps = getHarnessModelCapabilities(
    [
      model({
        slug: "synthetic-model",
        capabilities: {
          optionDescriptors: [
            {
              id: "agent",
              label: "Agent",
              type: "select",
              options: input.options.map((option) => ({ ...option, label: option.id })),
              currentValue: input.currentValue,
            },
          ],
        },
      }),
    ],
    "synthetic-model",
    PROVIDER,
  );
  return caps.optionDescriptors?.find((descriptor) => descriptor.id === "agent");
}

describe("getHarnessModelCapabilities", () => {
  it("resolves model-declared aliases", () => {
    const aliasCapabilities = capabilities("aliased-option");
    const models = [
      model({
        slug: "synthetic-model",
        aliases: ["Legacy-Synthetic-Model"],
        capabilities: aliasCapabilities,
      }),
    ];

    expect(getHarnessModelCapabilities(models, "legacy-synthetic-model", PROVIDER)).toEqual(
      aliasCapabilities,
    );
  });

  it("does not substitute another agent for a hidden plan agent", () => {
    const descriptor = agentDescriptor({
      options: [{ id: "plan", isDefault: true }, { id: "reviewer" }, { id: "writer" }],
      currentValue: "plan",
    });

    expect(descriptor).toMatchObject({ options: [{ id: "reviewer" }, { id: "writer" }] });
    expect(descriptor).not.toHaveProperty("currentValue");
  });

  it("falls back to the declared default agent when plan is hidden", () => {
    const descriptor = agentDescriptor({
      options: [{ id: "plan" }, { id: "reviewer" }, { id: "writer", isDefault: true }],
      currentValue: "plan",
    });

    expect(descriptor?.currentValue).toBe("writer");
  });
});
