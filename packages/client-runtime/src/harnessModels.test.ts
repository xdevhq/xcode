import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import type { ServerHarnessModel } from "@xcode/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@xcode/contracts/settings";
import { applyServerSettingsPatch, resolveModelPreferences } from "@xcode/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  forgetModelPatch,
  hideModelsPatch,
  listHarnessModels,
  moveHarnessModel,
  outstandingModelWrites,
  settleModelWrite,
} from "./harnessModels.ts";

const model = (slug: string, isCustom = false): ServerHarnessModel => ({
  slug,
  name: slug,
  provider: "openai",
  isCustom,
  capabilities: null,
});

describe("harness models", () => {
  it("moves a model only within its group and saves the whole order", () => {
    const { rows } = listHarnessModels(
      {
        driver: HarnessDriverKind.make("codex"),
        models: ["a", "b", "c", "d"].map((slug) => model(slug)),
        hiddenModels: ["b"],
        favoriteModels: ["d", "gone"],
        modelOrder: ["c"],
      },
      new Map(),
      "",
    );
    expect(rows.map(({ model: { slug }, group }) => [slug, group])).toEqual([
      ["d", "favorite"],
      ["gone", "favorite"],
      ["c", "visible"],
      ["a", "visible"],
      ["b", "hidden"],
    ]);
    expect(moveHarnessModel(rows, "a", 0)).toEqual(["d", "gone", "a", "c", "b"]);
    expect(moveHarnessModel(rows, "c", "up")).toBeNull();
    expect(moveHarnessModel(rows, "a", "down")).toBeNull();
    // One that was just hidden keeps its place, so the others count it when they move.
    const held = listHarnessModels(
      {
        driver: HarnessDriverKind.make("codex"),
        models: ["a", "b", "c"].map((slug) => model(slug)),
        hiddenModels: ["b"],
        favoriteModels: [],
        modelOrder: [],
      },
      new Map([["b", false]]),
      "",
    );
    expect(moveHarnessModel(held.rows, "a", 2)).toEqual(["b", "c", "a"]);
  });

  it("shows a change until the settings that follow its reply, and takes back a failed one", () => {
    const patch = hideModelsPatch(HarnessInstanceId.make("codex"), ["a"], true);
    const settings = DEFAULT_SERVER_SETTINGS;
    const sent = [{ patch, saved: null }];
    expect(outstandingModelWrites(sent, settings)).toBe(sent);
    expect(settleModelWrite(sent, patch, null)).toEqual([]);

    const answered = settleModelWrite(sent, patch, settings);
    expect(outstandingModelWrites(answered, settings)).toBe(answered);
    expect(outstandingModelWrites(answered, applyServerSettingsPatch(settings, patch))).toEqual([]);
  });

  it("keeps the other favorites a device saved when a custom model is removed first", () => {
    const harness = HarnessInstanceId.make("opencode");
    const favorites = ["my-custom", "retained"].map((slug) => ({ harness, model: slug }));
    const settings = { ...DEFAULT_SERVER_SETTINGS, favorites: null };
    const patch = forgetModelPatch(
      settings,
      [],
      harness,
      {
        driver: HarnessDriverKind.make("codex"),
        models: [model("retained")],
        hiddenModels: [],
        modelOrder: [],
        favoriteModels: ["my-custom", "retained"],
        favorites,
      },
      { lists: null, favorites: null },
      "my-custom",
    );
    const saved = applyServerSettingsPatch(settings, patch ?? {});
    expect(resolveModelPreferences(saved, { favorites }).favorites).toEqual([
      { harness, model: "retained" },
    ]);
  });
});
