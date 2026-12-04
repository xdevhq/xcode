import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { SidebarHarnessUpdatePill } from "./SidebarHarnessUpdatePill";

const state = vi.hoisted(() => ({ harnesses: [] as ServerHarness[] }));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => state.harnesses,
}));
vi.mock("../../state/server", () => ({ primaryServerHarnessesAtom: {} }));

const checkedAt = "2026-10-19T03:00:00.000Z";

function harness(status: "running" | "succeeded" | "failed"): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make("claude"),
    driver: HarnessDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.303",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    updateState: {
      status,
      startedAt: checkedAt,
      finishedAt: status === "running" ? null : "2026-10-19T04:00:00.000Z",
      message: status === "failed" ? "Update failed." : "Provider updated.",
      output: null,
    },
  };
}

function setup(harnesses: ServerHarness[]) {
  state.harnesses = harnesses;
}

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

// Fake timers move past the exit before any real transitionend can fire, like a skipped or
// cancelled transition in the app.
describe("SidebarHarnessUpdatePill exit", () => {
  it("replaces a finished update's spinner with success, then dismisses it", async () => {
    setup([harness("running")]);
    await using screen = await render(<SidebarHarnessUpdatePill />);
    using _timers = fakeTimers();
    expect(screen.container.querySelector('[role="status"]')).not.toBeNull();

    setup([harness("succeeded")]);
    await screen.rerender(<SidebarHarnessUpdatePill />);
    await advance(180);
    expect(screen.container.textContent).toContain("Claude updated: v2.1.303");
    expect(screen.container.querySelector('[role="status"]')).toBeNull();

    await advance(3_000);
    await advance(180);
    expect(screen.container.textContent).toBe("");
  });

  it("removes a dismissed failure", async () => {
    setup([harness("failed")]);
    await using screen = await render(<SidebarHarnessUpdatePill />);
    using _timers = fakeTimers();
    expect(screen.container.textContent).toContain("Claude update failed");

    await act(() =>
      screen.container
        .querySelector<HTMLButtonElement>('[aria-label="Dismiss harness update notice"]')
        ?.click(),
    );
    await advance(180);
    expect(screen.container.textContent).toBe("");
  });
});
