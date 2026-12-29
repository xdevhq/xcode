import { HarnessDriverKind, type HarnessInstanceConfig } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  finishHarnessInstanceSave,
  observeHarnessInstance,
  savedHarnessInstanceRow,
  startHarnessInstanceSave,
  trackHarnessInstance,
  rebaseHarnessInstance,
} from "./harnessInstanceSaves.ts";

describe("harness instance saves", () => {
  const driver = HarnessDriverKind.make("codex");
  const row = {
    instanceId: "codex",
    driver,
    isDefault: true,
    explicitInstance: undefined,
  } as never;
  // A fresh object each time: the reply and the stream never share identity.
  const version = (displayName: string): HarnessInstanceConfig => ({ driver, displayName });
  const shown = (saves: ReturnType<typeof trackHarnessInstance>) =>
    savedHarnessInstanceRow(saves, row)?.explicitInstance?.displayName;

  it("keeps the newest save through late stream updates and never brings one back", () => {
    let saves = trackHarnessInstance(undefined);
    saves = finishHarnessInstanceSave(startHarnessInstanceSave(saves), {
      instance: version("B"),
    });
    expect(shown(saves)).toBe("B");

    // The stream shows B only while C is being saved.
    saves = observeHarnessInstance(startHarnessInstanceSave(saves), version("B"));
    saves = finishHarnessInstanceSave(saves, { instance: version("C") });
    expect(shown(saves)).toBe("C");
    saves = observeHarnessInstance(saves, version("C"));

    // Another client resets the instance to the entry the first save replaced.
    saves = observeHarnessInstance(saves, undefined);
    expect(shown(saves)).toBeUndefined();
  });

  it("follows the stream when it already passed the save before the reply arrived", () => {
    let saves = startHarnessInstanceSave(trackHarnessInstance(version("A")));
    saves = observeHarnessInstance(saves, version("B"));
    saves = observeHarnessInstance(saves, version("A"));
    saves = finishHarnessInstanceSave(saves, { instance: version("B") });
    expect(shown(observeHarnessInstance(saves, version("A")))).toBe("A");
  });

  it("carries an edit made before the previous save landed over to what it saved", () => {
    const key = { name: "KEY", value: "", sensitive: true, valueRedacted: true };
    const old = { name: "OLD", value: "1", sensitive: false };
    const base = { driver, config: { binaryPath: "a" }, environment: [old] };
    const latest = {
      driver,
      displayName: "Work",
      config: { binaryPath: "b" },
      environment: [old, key],
    };
    const added = { name: "NEW", value: "2", sensitive: false };
    expect(
      rebaseHarnessInstance(
        base,
        { driver, accentColor: "#fff", config: { homePath: "h" }, environment: [added] },
        latest,
      ),
    ).toEqual({
      driver,
      displayName: "Work",
      accentColor: "#fff",
      config: { homePath: "h" },
      environment: [key, added],
    });
    expect(rebaseHarnessInstance(base, { ...base, displayName: "Home" }, latest)).toEqual({
      ...latest,
      displayName: "Home",
    });
  });
});
