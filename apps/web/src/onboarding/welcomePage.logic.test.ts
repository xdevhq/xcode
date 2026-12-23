import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupWelcomeAgents } from "./welcomePage.logic";

function harness(name: string, overrides: Partial<ServerHarness> = {}): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make(name.toLowerCase()),
    driver: HarnessDriverKind.make(name.toLowerCase()),
    displayName: name,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const nameOf = (entry: ServerHarness) => entry.displayName ?? entry.driver;
const names = (entries: ReadonlyArray<ServerHarness>) => entries.map(nameOf);
const allowAll = () => true;

describe("groupWelcomeAgents", () => {
  it("lists agents on the computer by state, then name, and everything else by name", () => {
    const groups = groupWelcomeAgents(
      [
        harness("Zeta", { auth: { status: "unauthenticated" }, status: "error" }),
        harness("Kiro"),
        harness("Pi", { enabled: false, status: "disabled" }),
        harness("Grok", { installed: false, status: "error", auth: { status: "unknown" } }),
        harness("Claude"),
        harness("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        // Dev servers always have this one ready; it must not count as a set-up agent.
        { ...harness("Replay"), instanceId: HarnessInstanceId.make("devReplay") },
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.found)).toEqual(["Claude", "Kiro", "Zeta"]);
    // Cursor is still being checked; it stays listed instead of disappearing.
    expect(names(groups.available)).toEqual(["Cursor", "Grok", "Pi", "Replay"]);
    expect(groups.checking).toBe(true);
    expect(groups.readyCount).toBe(2);
  });

  it("puts Claude Code, Codex, and Antigravity first in that order, whatever their state", () => {
    const named = (name: string, driver: string, overrides: Partial<ServerHarness> = {}) =>
      harness(name, { driver: HarnessDriverKind.make(driver), ...overrides });
    const groups = groupWelcomeAgents(
      [
        named("Antigravity", "antigravity", { enabled: false, status: "disabled" }),
        // A second Codex account is listed like any other agent; the default instance leads.
        named("Codex_Work", "codex"),
        named("Codex", "codex", {
          instanceId: HarnessInstanceId.make("codex"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        named("Claude", "claudeAgent", { instanceId: HarnessInstanceId.make("claudeAgent") }),
        harness("Pi"),
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.firstClass)).toEqual(["Claude", "Codex", "Antigravity"]);
    expect(names(groups.found)).toEqual(["Codex_Work", "Pi"]);
    expect(groups.readyCount).toBe(3);
  });
});
