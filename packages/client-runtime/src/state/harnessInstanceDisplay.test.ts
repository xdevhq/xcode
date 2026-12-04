import { HarnessDriverKind } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeHarnessAccentColor,
  harnessAccentForegroundColor,
  harnessInstanceInitials,
  shouldShowInstanceBadge,
} from "./harnessInstanceDisplay.ts";

const codex = HarnessDriverKind.make("codex");
const acpRegistry = HarnessDriverKind.make("acpRegistry");

describe("harnessInstanceInitials", () => {
  it("treats punctuation and camel-case humps as word breaks but keeps apostrophes between letters", () => {
    expect(harnessInstanceInitials("Codex (hub)")).toBe("CH");
    expect(harnessInstanceInitials("work_codex")).toBe("WC");
    expect(harnessInstanceInitials("Riley's Codex")).toBe("RC");
    expect(harnessInstanceInitials("Codex 'hub'")).toBe("CH");
    expect(harnessInstanceInitials("‘hub’")).toBe("HU");
    expect(harnessInstanceInitials("(hub)")).toBe("HU");
    expect(harnessInstanceInitials("ClaudeProx")).toBe("CP");
    expect(harnessInstanceInitials("ClaudeAPI")).toBe("CA");
    expect(harnessInstanceInitials("API")).toBe("AP");
    expect(harnessInstanceInitials("ClaudeProx Work")).toBe("CW");
    expect(harnessInstanceInitials("(ClaudeProx)")).toBe("CP");
  });

  it("keeps an emoji whole instead of splitting its surrogate pair", () => {
    expect(harnessInstanceInitials("😀 Work")).toBe("😀W");
    expect(harnessInstanceInitials("😀")).toBe("😀");
  });

  it("normalizes decomposed accents before extracting initials", () => {
    expect(harnessInstanceInitials("E\u0301clair")).toBe("ÉC");
    expect(harnessInstanceInitials("E\u0301clair Pro")).toBe("ÉP");
  });

  it("keeps combining marks that have no precomposed form on their letter", () => {
    expect(harnessInstanceInitials("हिन्दी Codex")).toBe("हिC");
    expect(harnessInstanceInitials("ที่บ้าน")).toBe("ที่บ้");
  });
});

describe("normalizeHarnessAccentColor", () => {
  // regression: #9899 a non-hex accent must not render as the account badge color
  it("rejects a non-hex value", () => {
    expect(normalizeHarnessAccentColor("blue")).toBeUndefined();
  });
});

describe("harnessAccentForegroundColor", () => {
  it.each([
    ["#b5f23d", "#000000"],
    ["#2563eb", "#ffffff"],
    ["#777777", "#000000"],
  ])("chooses the higher WCAG contrast foreground for %s", (accent, foreground) => {
    expect(harnessAccentForegroundColor(accent)).toBe(foreground);
  });
});

describe("shouldShowInstanceBadge", () => {
  it("hides badges for distinct ACP agents sharing the registry driver", () => {
    const mistral = { driverKind: acpRegistry, acpRegistryAgentId: "mistral-vibe", enabled: true };
    const devin = { driverKind: acpRegistry, acpRegistryAgentId: "devin", enabled: true };
    expect(shouldShowInstanceBadge(mistral, [mistral, devin])).toBe(false);
    expect(shouldShowInstanceBadge(devin, [mistral, devin])).toBe(false);
  });

  it("distinguishes registry instances whose agent identity is unavailable", () => {
    const entry = { driverKind: acpRegistry, enabled: true };
    expect(shouldShowInstanceBadge(entry, [entry, { ...entry }])).toBe(true);
  });

  it("shows the badge when the entry has an accent color", () => {
    const entry = { driverKind: codex, accentColor: "#ff8800", enabled: true };
    expect(shouldShowInstanceBadge(entry, [entry])).toBe(true);
  });

  it("ignores a non-hex accent color", () => {
    const entry = { driverKind: codex, accentColor: "blue", enabled: true };
    expect(shouldShowInstanceBadge(entry, [entry])).toBe(false);
  });

  it("shows the badge when two entries share a driver, even without an accent", () => {
    const first = { driverKind: codex, accentColor: undefined, enabled: true };
    const second = { driverKind: codex, accentColor: undefined, enabled: true };
    expect(shouldShowInstanceBadge(first, [first, second])).toBe(true);
  });

  it("ignores disabled siblings for enabled instances while distinguishing historical owners", () => {
    const enabled = { driverKind: codex, enabled: true };
    const disabled = { driverKind: codex, enabled: false };

    expect(shouldShowInstanceBadge(enabled, [enabled, disabled])).toBe(false);
    expect(shouldShowInstanceBadge(disabled, [enabled, disabled])).toBe(true);
    expect(shouldShowInstanceBadge(disabled, [disabled, { ...disabled }])).toBe(true);
    expect(shouldShowInstanceBadge(disabled, [disabled])).toBe(false);
  });
});
