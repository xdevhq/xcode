import { describe, expect, it } from "@effect/vitest";
import { mcpToolPresentation } from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it.each(["javascript:alert(1)"])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });

  it.each([
    { toolName: "mcp__xcode_catalog__notice_board__show_board" },
    { serverName: "xcode_catalog", toolName: "notice_board__show_board" },
  ])("names the server a Resources tool comes from: $toolName", (input) => {
    expect(mcpToolPresentation(input)).toEqual({
      title: "show board",
      toolSource: { key: "mcp:notice_board", name: "notice board", kind: "integration" },
    });
  });
});
