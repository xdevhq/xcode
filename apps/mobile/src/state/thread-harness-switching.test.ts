import type { OrchestrationV2ThreadProjection } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadAllowsHarnessSwitch } from "./thread-harness-switching";

const startedThread = {
  latestRun: { id: "run-1" },
  latestUserMessageAt: "2026-06-01T00:00:00.000Z",
  runtime: { status: "idle" },
} as never;

function projectionWithSession(supportsHarnessSwitchingViaHandoff: boolean) {
  return {
    thread: { id: "thread", activeHarnessThreadId: "harness-thread" },
    runs: [],
    harnessThreads: [
      { id: "harness-thread", appThreadId: "thread", harnessSessionId: "harness-session" },
    ],
    harnessSessions: [
      {
        id: "harness-session",
        status: "running",
        capabilities: { sessions: { supportsHarnessSwitchingViaHandoff } },
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
}

describe("threadAllowsHarnessSwitch", () => {
  it("keeps a started thread on its provider when the session cannot hand off", () => {
    expect(
      threadAllowsHarnessSwitch({
        thread: startedThread,
        projection: projectionWithSession(false),
      }),
    ).toBe(false);
  });

  it("allows an imported thread to hand off before opening a provider session", () => {
    expect(
      threadAllowsHarnessSwitch({
        thread: startedThread,
        projection: {
          thread: { id: "thread", activeHarnessThreadId: null, historyOrigin: "v1_import" },
          runs: [],
          harnessThreads: [],
          harnessSessions: [],
        } as unknown as OrchestrationV2ThreadProjection,
      }),
    ).toBe(true);
  });

  it("keeps a preparing turn bound before its provider session appears", () => {
    expect(
      threadAllowsHarnessSwitch({
        thread: startedThread,
        projection: {
          thread: { id: "thread", activeHarnessThreadId: null, historyOrigin: "v1_import" },
          runs: [{ status: "preparing", harnessThreadId: "harness-thread" }],
          harnessThreads: [],
          harnessSessions: [],
        } as unknown as OrchestrationV2ThreadProjection,
      }),
    ).toBe(false);
  });

  it("keeps a started thread bound until its projection resolves a session", () => {
    expect(threadAllowsHarnessSwitch({ thread: startedThread, projection: null })).toBe(false);
  });
});
