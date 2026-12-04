import { describe, expect, it } from "vite-plus/test";

import {
  XCODEAPP_MCP_TOOL_NAMES,
  resolveXcodeMcpSummaryAction,
  resolveXcodeMcpToolDefinition,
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

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveXcodeMcpToolPresentation("xcode-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(resolveXcodeMcpToolPresentation("xcode-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });
});

describe("resolveXcodeMcpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveXcodeMcpToolDefinition("mcp__xcode__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveXcodeMcpToolDefinition("preview_type")?.labels);
    expect(
      resolveXcodeMcpToolDefinition("xcode_thread_transfer", { action: "fork" })?.displayName,
    ).toBe(resolveXcodeMcpToolDefinition("xcode_thread_fork")?.displayName);
    expect(resolveXcodeMcpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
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
    expect(resolveXcodeMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveXcodeMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
