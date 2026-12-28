import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentions,
  composerModelMentionsToPlainText,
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
  return rankComposerModelMentions(models, query, (model) => model).map(
    ({ candidate }) => candidate.id,
  );
}

describe("rankComposerModelMentions", () => {
  it.each([""])("offers no models for a bare or separator-only @%s", (query) => {
    expect(rank(query)).toEqual([]);
  });

  it("finds a model under every provider that serves it", () => {
    expect(rank("gpt").toSorted()).toEqual(["opencode:traex-gpt", "traex:gpt"]);
  });

  it("finds a model by its provider-qualified slug even when the display name omits it", () => {
    const candidate = {
      name: "Kimi K2.5",
      slug: "moonshotai/kimi-k2.5",
      driverKind: "pi",
      harnessDisplayName: "Pi",
    };
    expect(rankComposerModelMentions([candidate], candidate.slug, (model) => model)).toMatchObject([
      { candidate },
    ]);
  });

  it("matches accents by meaning, not encoding, and keeps marks inside words", () => {
    const accented = [
      { id: "cafe", name: "Caf\u00e9 Pro", driverKind: "pi", harnessDisplayName: "Pi" },
      // Cyrillic х + combining diaeresis has no precomposed form and is not folded, so the mark stays inside the word.
      { id: "cyrillic", name: "Х\u0308уз", driverKind: "pi", harnessDisplayName: "Pi" },
    ];
    const rankAccented = (query: string) =>
      rankComposerModelMentions(accented, query, (model) => model).map(
        ({ candidate }) => candidate.id,
      );
    expect(rankAccented("cafe\u0301")).toEqual(["cafe"]);
    expect(rankAccented("уз")).toEqual([]);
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
        ({ candidate }) => candidate.id,
      ),
    ).toEqual(["traex:gpt", "opencode:traex-gpt", spaced.id]);
  });

  it("keeps all matching models in the results", () => {
    const candidates = Array.from({ length: 12 }, (_, index) => ({
      name: `GPT ${index}`,
      driverKind: "codex",
      harnessDisplayName: "Codex",
    }));
    expect(
      rankComposerModelMentions(candidates, "gpt", (model) => model).map(
        ({ candidate }) => candidate,
      ),
    ).toEqual(candidates);
  });

  it("finds models by a slug that differs from the display name", () => {
    const model = {
      name: "Opus 5.5",
      slug: "anthropic/claude-opus-5-5",
      driverKind: "opencode",
      harnessDisplayName: "OpenCode",
    };
    expect(
      rankComposerModelMentions([model], "anthropic/claude", (model) => model).map(
        ({ candidate }) => candidate,
      ),
    ).toEqual([model]);
  });

  it.each(["g", "pus"])("does not offer models whose words only contain @%s", (query) => {
    expect(rank(query)).toEqual([]);
  });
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
    ["(model:codex/GPT-6.1-Sol[1m]).", ["codex/GPT-6.1-Sol[1m]"]],
    ["[model:codex/gpt-5.4](https://example.com)", ["codex/gpt-5.4"]],
    ["(model:codex/gpt-5.4)(fast)", ["codex/gpt-5.4"]],
    ["(model:codex/gpt-5.4)[1]", ["codex/gpt-5.4"]],
  ])("bounds the reference in %s", (text, expected) => {
    const { mentions, rescans } = (() => {
      using split = vi.spyOn(String.prototype, "split");
      const mentions = collectComposerModelMentions(text);
      return { mentions, rescans: split.mock.calls.length };
    })();
    expect(mentions.map(({ instanceId, model }) => `${instanceId}/${model}`)).toEqual(expected);
    expect(rescans).toBeLessThanOrEqual(expected.length * 4);
  });
});

describe("composerModelMentionsToPlainText", () => {
  it("writes known models as their labels and leaves unknown ones raw", () => {
    const labels = new Map([["model:codex/gpt-6.1", "GPT-6.1"]]);
    expect(
      composerModelMentionsToPlainText(
        "Compare model:codex/gpt-6.1. with model:pi/other",
        (source) => labels.get(source),
      ),
    ).toBe("Compare GPT-6.1. with model:pi/other");
  });
});
