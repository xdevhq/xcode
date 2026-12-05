import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentions,
  formatComposerModelMention,
  rankComposerModelMentions,
} from "./composerModelMentions.ts";

const models = [
  { id: "traex:gpt", name: "GPT-6.1", driverKind: "codex", harnessDisplayName: "Traex" },
  {
    id: "opencode:traex-gpt",
    name: "GPT-6.1",
    provider: "Traex",
    driverKind: "opencode",
    harnessDisplayName: "OpenCode",
  },
  {
    id: "opencode:opus",
    name: "Claude Opus 5.5",
    provider: "Anthropic",
    driverKind: "opencode",
    harnessDisplayName: "OpenCode",
  },
  {
    id: "claude:opus",
    name: "Claude Opus 5.5",
    driverKind: "claudeAgent",
    harnessDisplayName: "Claude",
  },
];

function rank(query: string): string[] {
  return rankComposerModelMentions(models, query, (model) => model).map((model) => model.id);
}

describe("rankComposerModelMentions", () => {
  it.each(["", "-", "---", ":/-/:"])(
    "offers no models for a bare or separator-only @%s",
    (query) => {
      expect(rank(query)).toEqual([]);
    },
  );

  it("finds a model under every provider that serves it", () => {
    expect(rank("gpt").toSorted()).toEqual(["opencode:traex-gpt", "traex:gpt"]);
  });

  it("splits words a mention joins with :, / or -", () => {
    expect(rank("opencode:traex")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode/gpt")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode-gpt")).toEqual(["opencode:traex-gpt"]);
  });

  it("keeps a hyphenated model name whole when it matches", () => {
    const spaced = {
      id: "codex:spaced",
      name: "GPT 6.1",
      driverKind: "codex",
      harnessDisplayName: "Codex",
    };
    expect(
      rankComposerModelMentions([...models, spaced], "gpt-6.1", (model) => model).map(
        (model) => model.id,
      ),
    ).toEqual(["traex:gpt", "opencode:traex-gpt", spaced.id]);
  });

  it("keeps all matching models in the results", () => {
    const candidates = Array.from({ length: 12 }, (_, index) => ({
      name: `GPT ${index}`,
      driverKind: "codex",
      harnessDisplayName: "Codex",
    }));
    expect(rankComposerModelMentions(candidates, "gpt", (model) => model)).toEqual(candidates);
  });

  it("finds models by a slug that differs from the display name", () => {
    const model = {
      name: "Opus 5.5",
      slug: "anthropic/claude-opus-5-5",
      driverKind: "opencode",
      harnessDisplayName: "OpenCode",
    };
    expect(rankComposerModelMentions([model], "anthropic/claude", (model) => model)).toEqual([
      model,
    ]);
  });

  it.each(["src", "g", "agent", "pus"])(
    "does not offer models whose words only contain @%s",
    (query) => {
      expect(rank(query)).toEqual([]);
    },
  );
});

describe("collectComposerModelMentions", () => {
  it("keeps the exact model and effort option together through round trips", () => {
    const effort = { id: "reasoningEffort", value: "High (max)" };
    const source = formatComposerModelMention("opencode", "anthropic/opus", effort);
    expect(collectComposerModelMentions(`${source}, then model:codex/gpt.`)).toEqual([
      {
        instanceId: "opencode",
        model: "anthropic/opus",
        effort,
        source,
        start: 0,
        end: source.length,
      },
      {
        instanceId: "codex",
        model: "gpt",
        source: "model:codex/gpt",
        start: source.length + 7,
        end: source.length + 22,
      },
    ]);
  });

  it("reads back what formatComposerModelMention writes, inside prose", () => {
    const text = `use ${formatComposerModelMention("opencode", "anthropic/opus")}, then model:codex/gpt-5.4.`;
    expect(collectComposerModelMentions(text)).toEqual([
      {
        instanceId: "opencode",
        model: "anthropic/opus",
        source: "model:opencode/anthropic/opus",
        start: 4,
        end: 33,
      },
      { instanceId: "codex", model: "gpt-5.4", source: "model:codex/gpt-5.4", start: 40, end: 59 },
    ]);
  });

  it.each([
    ["(model:codex/gpt-6.1).", ["codex/gpt-6.1"]],
    ['"model:codex/gpt-6.1"', ["codex/gpt-6.1"]],
    ["model:codex/gpt-6.1,model:claudeAgent/sonnet", ["codex/gpt-6.1", "claudeAgent/sonnet"]],
    ["model:codex/gpt-6.1's output", ["codex/gpt-6.1"]],
    ["model:opencode/foo(bar)", ["opencode/foo(bar)"]],
    ["(model:codex/GPT-6.1-Sol[1m]).", ["codex/GPT-6.1-Sol[1m]"]],
    ["model:codex/gpt-6.1" + ")".repeat(128), ["codex/gpt-6.1"]],
  ])("bounds the reference in %s", (text, expected) => {
    const { mentions, rescans } = (() => {
      using split = vi.spyOn(String.prototype, "split");
      const mentions = collectComposerModelMentions(text);
      return { mentions, rescans: split.mock.calls.length };
    })();
    expect(mentions.map(({ instanceId, model }) => `${instanceId}/${model}`)).toEqual(expected);
    expect(rescans).toBeLessThanOrEqual(expected.length * 4);
  });

  it.each(["remodel:codex/gpt", "model:codex", "model:/gpt", "model:codex/.", "model:1x/gpt"])(
    "ignores %s",
    (text) => {
      expect(collectComposerModelMentions(text)).toEqual([]);
    },
  );
});
