import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentions,
  composerModelMentionsToPlainText,
  formatComposerModelMention,
  rankComposerModelMentions,
  composerModelMentionCandidates,
  composerModelMentionSources,
  modelMentionLinkPattern,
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
  it("offers no models for a bare @", () => {
    expect(rank("")).toEqual([]);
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
    ["“model:codex/gpt-6.1”", ["codex/gpt-6.1"]],
    ["‘model:codex/gpt-6.1.’", ["codex/gpt-6.1"]],
    ["“model:codex/gpt-6.1”和“model:codex/gpt-5.4”", ["codex/gpt-6.1", "codex/gpt-5.4"]],
    // Outside curly quotes these may be a custom model's own characters, so the catalog decides.
    ["model:codex/team’s please", ["codex/team’s"]],
    ["“try model:codex/team” please", ["codex/team”"]],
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

describe("composerModelMentionCandidates", () => {
  it.each([
    ["model:codex/team’s please", ["model:codex/team’s", "model:codex/team"]],
    ["“try model:codex/team.” please", ["model:codex/team.”", "model:codex/team"]],
    ["“model:codex/team’s”", ["model:codex/team’s", "model:codex/team"]],
    [
      "model:codex/team’s” please",
      ["model:codex/team’s”", "model:codex/team’s", "model:codex/team"],
    ],
    ["model:codex/team’-v2 please", ["model:codex/team’-v2"]],
  ])("offers the mention in %s as written first, then without its curly tail", (text, expected) => {
    const [mention] = collectComposerModelMentions(text);
    const candidates = composerModelMentionCandidates(mention!);
    expect(candidates.map((candidate) => candidate.source)).toEqual(expected);
    for (const candidate of candidates) {
      expect(text.slice(candidate.start, candidate.end)).toBe(candidate.source);
    }
    expect(composerModelMentionSources(text)).toEqual(expected.toSorted());
  });
});

describe("modelMentionLinkPattern", () => {
  const link = (text: string, sources: ReadonlyArray<string>) =>
    new RegExp(modelMentionLinkPattern(sources), "u").exec(text)?.[0];

  it.each([
    ["ask model:codex/team.", "model:codex/team"],
    ["“model:codex/team”", "model:codex/team"],
    ["“model:codex/team.”和", "model:codex/team"],
    ["‘model:codex/team’s", "model:codex/team"],
    ["“try model:codex/team.” please", "model:codex/team"],
    ["model:codex/team’s answer", "model:codex/team"],
    ["model:codex/team’-v2 answer", undefined],
    ["model:codex/team”和", undefined],
    ["“model:codex/team-v2”", undefined],
  ])("links the known model in %s", (text, expected) => {
    expect(link(text, ["model:codex/team"])).toBe(expected);
  });

  it("links a saved model whose name ends in a curly quote or ’s before the shorter one", () => {
    const sources = ["model:codex/team", "model:codex/team’s", "model:codex/team”"];
    expect(link("model:codex/team’s please", sources)).toBe("model:codex/team’s");
    expect(link("model:codex/team” please", sources)).toBe("model:codex/team”");
  });
});

describe("composerModelMentionsToPlainText", () => {
  it("prefers a model saved with a curly tail over the shorter model it also reads as", () => {
    const text = "model:codex/team’s please, “model:codex/team” and model:codex/team” too";
    const labels = (known: Record<string, string>) =>
      composerModelMentionsToPlainText(text, (source) => known[source]);
    expect(labels({ "model:codex/team": "Base" })).toBe("Base’s please, “Base” and Base” too");
    expect(
      labels({
        "model:codex/team": "Base",
        "model:codex/team’s": "Custom",
        "model:codex/team”": "Quoted",
      }),
    ).toBe("Custom please, “Base” and Quoted too");
  });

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
