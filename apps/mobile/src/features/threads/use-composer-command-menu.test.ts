import { describe, expect, it, vi } from "vite-plus/test";
import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));

vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: vi.fn(),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
// The hook's managed-resource and dialog wiring loads Expo; these tests cover pure helpers only.
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: vi.fn() }));
vi.mock("../../state/resources", () => ({
  issueSearchEnvironment: {},
  managedTextEnvironment: {},
  resourceCatalogInput: vi.fn(),
  skillsEnvironment: {},
  useComposerResourceSubscriptions: vi.fn(),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    harnessesValueAtom: vi.fn(),
    refreshHarnesses: Symbol("refreshHarnesses"),
  },
}));

import type { ModelOption } from "../../lib/modelOptions";
import {
  buildComposerModelItems,
  buildComposerSlashCommandItems,
  isComposerMenuVisible,
  resolveComposerCommandSelection,
  resolveComposerMenuSelection,
} from "./use-composer-command-menu";

describe("resolveComposerMenuSelection", () => {
  it("prefers the caret an insertion placed in the current draft text", () => {
    expect(
      resolveComposerMenuSelection({
        draftMessage: "hello @chip ",
        ownerKey: "draft-a",
        inserted: { start: 12, end: 12 },
        local: { ownerKey: "draft-a", start: 2, end: 2 },
      }),
    ).toEqual({ start: 12, end: 12 });
  });

  it("clamps the composer's own caret when the draft shrinks", () => {
    expect(
      resolveComposerMenuSelection({
        draftMessage: "hi",
        ownerKey: "draft-a",
        inserted: null,
        local: { ownerKey: "draft-a", start: 5, end: 9 },
      }),
    ).toEqual({ start: 2, end: 2 });
  });

  it("starts at the end of the draft after switching owners", () => {
    expect(
      resolveComposerMenuSelection({
        draftMessage: "other draft",
        ownerKey: "draft-b",
        inserted: null,
        local: { ownerKey: "draft-a", start: 1, end: 1 },
      }),
    ).toEqual({ start: 11, end: 11 });
  });
});

describe("mobile slash commands", () => {
  it("keeps a provider's native /plan", () => {
    const items = buildComposerSlashCommandItems({
      query: "pl",
      atMessageStart: true,
      hasThread: true,
      selectedHarnessStatus: {
        driver: HarnessDriverKind.make("antigravity"),
        slashCommands: [{ name: "plan", description: "Plan with Antigravity" }],
      },
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("harness-slash-command");
    const item = items[0];
    if (!item) throw new Error("Expected the native plan command");
    expect(
      resolveComposerCommandSelection({
        draftMessage: "/pl",
        trigger: { rangeStart: 0, rangeEnd: 3 },
        item,
      }),
    ).toEqual({ text: "/plan ", cursor: 6 });
  });

  it("offers X Code's /clear in place of the provider's, only at the message start", () => {
    const claude = {
      driver: HarnessDriverKind.make("claudeAgent"),
      slashCommands: [{ name: "clear", description: "Clear conversation history" }],
    };
    const build = (offersFreshSession: boolean, atMessageStart = true) =>
      buildComposerSlashCommandItems({
        query: "cle",
        atMessageStart,
        hasThread: true,
        offersFreshSession,
        selectedHarnessStatus: claude,
      }).map((item) => item.id);
    expect(build(true)).toEqual(["cmd:clear"]);
    expect(build(false)).toEqual(["pcmd:clear"]);
    expect(build(true, false)).toEqual([]);
  });
});

describe("mobile model mentions", () => {
  const harness = (instanceId: string, overrides: Partial<ServerHarness> = {}): ServerHarness => ({
    instanceId: HarnessInstanceId.make(instanceId),
    driver: HarnessDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
  const option = (key: string, overrides: Partial<ModelOption> = {}): ModelOption => {
    const [instanceId = "", model = ""] = key.split(":");
    return {
      key,
      label: "GPT-6.1",
      subtitle: "",
      harnessKey: instanceId,
      harnessLabel: "Traex",
      harnessDriver: "codex",
      isDefault: false,
      isLegacy: false,
      capabilities: null,
      selection: { instanceId: HarnessInstanceId.make(instanceId), model },
      ...overrides,
    };
  };

  it("offers visible models, including legacy models, labelled with their provider", () => {
    const options = [
      option("traex:gpt-6.1"),
      option("opencode:traex/gpt-6.1", {
        subtitle: "Traex",
        harnessLabel: "OpenCode",
        harnessDriver: "opencode",
      }),
      option("hidden:gpt-6.1", { isHidden: true }),
      option("gone:gpt-6.1", { isUnavailable: true }),
      option("old:gpt-5", { label: "GPT-5", isLegacy: true }),
      option("off:gpt-6.1"),
    ];
    const harnesses = ["traex", "opencode", "hidden", "gone", "old", "off"].map((id) =>
      harness(id),
    );
    expect(
      buildComposerModelItems(options, "gpt", harnesses, {
        favorites: [],
        harnessModelPreferences: {},
      }),
    ).toEqual([]);
    const items = buildComposerModelItems(options, "gpt", harnesses, {
      favorites: options
        .filter((option) => option.harnessKey !== "old")
        .map(({ selection }) => ({ harness: selection.instanceId, model: selection.model })),
      harnessModelPreferences: {
        [HarnessInstanceId.make("old")]: {
          hiddenModels: [],
          modelOrder: [],
          mentions: [{ model: "gpt-5", enabled: true }],
        },
        [HarnessInstanceId.make("off")]: {
          hiddenModels: [],
          modelOrder: [],
          mentions: [{ model: "gpt-6.1", enabled: false }],
        },
      },
    });
    expect(items.map((item) => [item.id, item.description]).toSorted()).toEqual([
      ["model:old:gpt-5", "Traex"],
      ["model:opencode:traex/gpt-6.1", "OpenCode · Traex"],
      ["model:traex:gpt-6.1", "Traex"],
    ]);
  });

  it.each([
    ["missing", []],
    ["not installed", [harness("traex", { installed: false })]],
    ["signed out", [harness("traex", { auth: { status: "unauthenticated" } })]],
    ["not ready", [harness("traex", { status: "error" })]],
    ["unavailable", [harness("traex", { availability: "unavailable" })]],
  ] as const)("does not suggest a preserved selection whose provider is %s", (_, harnesses) => {
    expect(
      buildComposerModelItems([option("traex:gpt-6.1")], "gpt", harnesses, {
        favorites: [{ harness: HarnessInstanceId.make("traex"), model: "gpt-6.1" }],
        harnessModelPreferences: {},
      }),
    ).toEqual([]);
  });
});

describe("isComposerMenuVisible", () => {
  it("shows a failed managed or issue lookup even when nothing matches", () => {
    for (const kind of ["slash-command", "skill", "issue"]) {
      const trigger = { kind };
      expect(isComposerMenuVisible({ trigger, items: [], error: null })).toBe(false);
      expect(
        isComposerMenuVisible({ trigger, items: [], error: "Managed skills couldn't be loaded." }),
      ).toBe(true);
    }
    expect(
      isComposerMenuVisible({ trigger: { kind: "pull-request" }, items: [], error: null }),
    ).toBe(true);
    expect(isComposerMenuVisible({ trigger: null, items: [], error: "failed" })).toBe(false);
  });
});
