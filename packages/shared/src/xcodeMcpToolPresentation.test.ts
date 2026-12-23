import { describe, expect, it } from "vite-plus/test";

import {
  XCODEAPP_MCP_TOOL_NAMES,
  resolveXcodeMcpSummaryAction,
  resolveXcodeMcpToolPresentation,
} from "./xcodeMcpToolPresentation.ts";

describe("resolveXcodeMcpToolPresentation", () => {
  it("recognizes every X Code tool across provider prefixes and completion suffixes", () => {
    for (const tool of XCODEAPP_MCP_TOOL_NAMES) {
      const presentation = resolveXcodeMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__xcode__",
        "xcode.",
        "xcode-direct.",
        "mcp__xcode_direct__",
        "xcode/",
        "xcode:",
        "mcp_xcode_",
        "X Code ",
        "xcode · ",
      ]) {
        expect(resolveXcodeMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveXcodeMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveXcodeMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveXcodeMcpSummaryAction("mcp__xcode__xcode_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveXcodeMcpSummaryAction("xcode_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveXcodeMcpSummaryAction("xcode_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveXcodeMcpSummaryAction("xcode_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveXcodeMcpSummaryAction("xcode_thread_configure", {
        toolName: "xcode_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveXcodeMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveXcodeMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
