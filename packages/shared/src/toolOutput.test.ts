import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { makeOmpEvalEnvelope } from "./ompEval.ts";
import { describe, expect, it } from "vite-plus/test";

import {
  asXcodeWebSearchTurnItem,
  xcodeWebSearchDisplayItem,
  commandIndicatesFailure,
  compactDynamicToolOutput,
  omitToolOutputImageData,
  compactXcodeMcpToolOutput,
  homeWidgetIdFromToolItem,
  mcpToolResultOutput,
  SEND_TO_USER_MAX_LENGTH,
  sentMessageFromToolItem,
  toolOutputImages,
  toolOutputIndicatesFailure,
} from "./toolOutput.ts";

describe("compactDynamicToolOutput", () => {
  it("extracts IDs and outcomes through the MCP result envelopes used by X Code summaries", () => {
    const metadata = { threadId: "thread-1", messageId: "message-1", watching: false };
    const json = JSON.stringify({ ...metadata, response: "Private response body" });
    for (const value of [
      { ...metadata, response: "Private response body" },
      { structuredContent: JSON.parse(json), content: "Ignored alternative body" },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
      ` \t\n${json}`,
      JSON.stringify(json),
    ]) {
      expect(compactDynamicToolOutput(value)).toEqual(metadata);
    }
  });

  it("keeps a send_to_user message up to its limit, even in 3-byte characters", () => {
    const longest = "界".repeat(SEND_TO_USER_MAX_LENGTH);
    for (const sentMessage of ["Draft:\n\n> Hi Sam,", longest]) {
      const json = JSON.stringify({ sentMessage, message: "Shown to the user." });
      expect(compactDynamicToolOutput([{ type: "text", text: json }])).toEqual({ sentMessage });
    }
    expect(compactDynamicToolOutput({ sentMessage: `${longest}界` })).toBeUndefined();
    // OpenCode 2 Code Mode reports a script's nested send_to_user call as one `execute` item.
    const output = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });
    expect(sentMessageFromToolItem({ toolName: "execute", output })).toBe("Draft");
    expect(compactXcodeMcpToolOutput("xcode.send_to_user", output)).toEqual({
      sentMessage: "Draft",
    });
    expect(
      compactXcodeMcpToolOutput("xcode.preview_recording_stop", {
        structuredContent: { id: "thread-rec-1", path: "/tmp/rec.webm" },
      }),
    ).toEqual({ id: "thread-rec-1" });
    expect(
      compactXcodeMcpToolOutput("xcode.preview_recording_stop", { isError: true, id: "ignored" }),
    ).toEqual({ isError: true });
    expect(compactXcodeMcpToolOutput("other.send_to_user", output)).toBeUndefined();
  });

  it("keeps a saved widget's id through the server's compaction and the client's", () => {
    const content = JSON.stringify({ widget: { id: "home-widget:1", title: "Game night" } });
    const toolName = "mcp__xcode__xcode_widget_set";
    const wire = compactDynamicToolOutput({ content }, toolName);
    expect(homeWidgetIdFromToolItem({ toolName, output: wire })).toBe("home-widget:1");
  });

  it("keeps explicit envelope failure while dropping error text and arbitrary output", () => {
    for (const failure of [
      { isError: true },
      { is_error: true },
      { _tag: "OrchestratorMcpFailure" },
      { error: { message: "Private error" } },
    ]) {
      expect(
        compactDynamicToolOutput({
          ...failure,
          structuredContent: { threadId: "thread-1", error: "Private details" },
        }),
      ).toEqual({ isError: true, threadId: "thread-1" });
    }
    expect(compactDynamicToolOutput("Private plain text")).toBeUndefined();
    expect(compactDynamicToolOutput({ result: { body: "Private result" } })).toBeUndefined();
  });

  it("bounds parsing and envelope scanning while preserving an outer failure marker", () => {
    const oversizedJson = JSON.stringify({ threadId: "hidden", body: "😄".repeat(5_000) });
    for (const content of [
      "x".repeat(1_000_000),
      oversizedJson,
      [{ text: "a".repeat(16_370) }, { text: JSON.stringify({ threadId: "hidden" }) }],
      Array.from({ length: 33 }, () => ({ text: JSON.stringify({ threadId: "hidden" }) })),
      { content: { content: { content: { content: { threadId: "too-deep" } } } } },
    ]) {
      expect(compactDynamicToolOutput({ isError: true, content })).toEqual({ isError: true });
    }
    expect(compactDynamicToolOutput({ threadId: "known", body: "x".repeat(1_000_000) })).toEqual({
      threadId: "known",
    });
  });
});

describe("toolOutputIndicatesFailure", () => {
  it("preserves the command failure phrases across shells without copying the output", () => {
    for (const text of [
      "FILE NOT FOUND",
      "No files found",
      "ENOENT",
      "No such file or directory",
      "CommandNotFoundException",
      "command not found",
      "Cannot find path 'a' because it does not exist",
      "The term 'example' is not recognized",
      "is not recognized as the name of a cmdlet",
      "A parameter cannot be found that matches parameter name",
      "<exited with exit code 2>",
      "Exited with exit code 1",
      "Command exited with code 1.",
      "exit with code 2",
      "exit code: 127",
      "clean exit first, then ExIt CoDe: 3",
    ])
      expect(toolOutputIndicatesFailure(text)).toBe(true);
  });

  it("does not mark successful exit codes or incomplete failure phrases", () => {
    for (const text of [
      "Done",
      "exit code: 0",
      "Exited with exit code 0",
      "Command exited with code 0.",
      "exit with code\n2\n",
      "243:  // A backend started while another server holds this home's lock can only exit with code 78.",
      "cannot find path",
      "is not recognized",
      "exit",
      "not found",
      "the path cannot be found",
    ]) {
      expect(toolOutputIndicatesFailure(text)).toBe(false);
    }
  });
});

describe("commandIndicatesFailure", () => {
  it("reads a failure at the end of long output without an exit code", () => {
    const log = "compiling module\n".repeat(4_000);
    expect(commandIndicatesFailure({ output: `${log}<exited with exit code 1>` })).toBe(true);
    expect(commandIndicatesFailure({ output: `${log}<exited with exit code 0>` })).toBe(false);
  });
});

describe("toolOutputImages", () => {
  const mcpImage = { type: "image", data: "AAAA", mimeType: "image/png" };
  const claudeImage = {
    type: "image",
    source: { type: "base64", media_type: "image/JPEG", data: "BBBB" },
  };
  const text = { type: "text", text: "{}" };

  it("finds images in each place providers store them, in order", () => {
    expect(toolOutputImages({ content: [text, claudeImage, mcpImage] })).toEqual([
      { mimeType: "image/jpeg", data: "BBBB" },
      { mimeType: "image/png", data: "AAAA" },
    ]);
    expect(toolOutputImages([mcpImage])).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(toolOutputImages(mcpImage)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    const native = {
      xcodeOmpEval: makeOmpEvalEnvelope({ revision: 1, status: "running", language: "python" }),
      content: [text, mcpImage],
      details: { images: [mcpImage, claudeImage] },
    };
    expect(toolOutputImages(native)).toEqual([
      { mimeType: "image/png", data: "AAAA" },
      { mimeType: "image/jpeg", data: "BBBB" },
    ]);
    expect(toolOutputImages(omitToolOutputImageData(native))).toEqual([
      { mimeType: "image/png" },
      { mimeType: "image/jpeg" },
    ]);
    const structuredContent = { screenshot: { mimeType: "image/png", width: 728, height: 354 } };
    const content = [text, mcpImage];
    const output = mcpToolResultOutput({ content, structuredContent });
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(output).toEqual({ content, structuredContent });
    expect(mcpToolResultOutput({ content: [text], structuredContent })).toBe(structuredContent);
    expect(mcpToolResultOutput({ content })).toBe(content);
    expect(mcpToolResultOutput({ content: [text], structuredContent: {} })).toEqual([text]);
    expect(mcpToolResultOutput({ content: [text], structuredContent: [] })).toEqual([text]);
  });

  it("skips types the server must not serve inline", () => {
    expect(
      toolOutputImages([
        { ...mcpImage, mimeType: "image/svg+xml" },
        { ...mcpImage, mimeType: "text/html" },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      ]),
    ).toEqual([]);
  });
});

describe("asXcodeWebSearchTurnItem", () => {
  const toolCall = (toolName: string, output: unknown): OrchestrationV2TurnItem => ({
    id: TurnItemId.make("item"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    harnessThreadId: null,
    harnessTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Web search",
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe(0),
    type: "dynamic_tool",
    toolName,
    input: { query: " latest Node.js ", instructions: "Cite nodejs.org" },
    output,
  });
  const result = {
    answer: "Node.js 26.1.0",
    sources: [
      { title: "Releases", url: "https://nodejs.org/en/about/previous-releases" },
      { title: "No link", url: " " },
    ],
  };

  it("stores each provider's X Code web search call as a native web search", () => {
    for (const [toolName, output] of [
      ["mcp__xcode__xcode_web_search", [{ type: "text", text: JSON.stringify(result) }]],
      ["xcode.xcode_web_search", result],
      ["xcode_xcode_web_search", JSON.stringify(result)],
      [
        "xcode-direct.xcode_web_search",
        { content: [{ type: "text", text: JSON.stringify(result) }] },
      ],
    ] as const) {
      const { updatedAt: _updatedAt, ...item } = asXcodeWebSearchTurnItem(
        toolCall(toolName, output),
      );
      expect(item).toEqual({
        id: "item",
        threadId: "thread",
        runId: null,
        nodeId: null,
        harnessThreadId: null,
        harnessTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        type: "web_search",
        patterns: ["latest Node.js"],
        results: [
          { title: "Answer", snippet: "Node.js 26.1.0" },
          { title: "Releases", url: "https://nodejs.org/en/about/previous-releases" },
        ],
      });
    }
  });

  it("marks a returned failure and leaves other tools alone", () => {
    const failed = asXcodeWebSearchTurnItem(
      toolCall("xcode.xcode_web_search", {
        isError: true,
        content: [{ type: "text", text: '{"message":"Web search is off"}' }],
      }),
    );
    expect(failed.status).toBe("failed");
    expect(failed.type === "web_search" ? failed.results : null).toEqual([
      { title: "Error", snippet: "Web search is off" },
    ]);
    for (const toolName of [
      "mcp__xcode__xcode_thread_read",
      "xcode_web_search",
      "mcp__other__xcode_web_search",
      "other.xcode_web_search",
      "xcode-other_thread_xcode_web_search",
    ]) {
      const other = toolCall(toolName, result);
      expect(asXcodeWebSearchTurnItem(other), toolName).toBe(other);
    }
    const running = {
      ...toolCall("xcode.xcode_web_search", undefined),
      status: "running" as const,
    };
    expect(asXcodeWebSearchTurnItem(running)).toBe(running);
  });

  it("shows running, stopped, and per-thread calls as web searches", () => {
    const answer = [{ title: "Answer", snippet: "Node.js 26.1.0" }];
    for (const [toolName, status, output, results] of [
      ["xcode.xcode_web_search", "running", undefined, undefined],
      ["mcp__xcode__xcode_web_search", "cancelled", result, answer],
      ["xcode-thread_1_xcode_web_search", "running", undefined, undefined],
      ["xcode-thread_1_xcode_web_search", "interrupted", result, undefined],
    ] as const) {
      const item = xcodeWebSearchDisplayItem({ ...toolCall(toolName, output), status });
      expect(item, toolName).toMatchObject({
        type: "web_search",
        status,
        patterns: ["latest Node.js"],
      });
      expect(item.type === "web_search" ? item.results?.slice(0, 1) : null, toolName).toEqual(
        results,
      );
    }
    const other = toolCall("mcp__other__xcode_web_search", result);
    expect(xcodeWebSearchDisplayItem(other)).toBe(other);
  });

  it("keeps unparsed output and non-execution, bounded for the timeline", () => {
    const timedOut = asXcodeWebSearchTurnItem({
      ...toolCall("mcp__xcode__xcode_web_search", "MCP error -32001: Request timed out"),
      status: "failed",
      toolNonExecutionKind: "denied",
    });
    expect(timedOut).toMatchObject({
      type: "web_search",
      status: "failed",
      toolNonExecutionKind: "denied",
      results: [{ title: "Error", snippet: "MCP error -32001: Request timed out" }],
    });
    const prose = asXcodeWebSearchTurnItem(toolCall("xcode.xcode_web_search", "Node.js 26.1.0"));
    expect(prose.type === "web_search" ? prose.results : null).toEqual([
      { title: "Output", snippet: "Node.js 26.1.0" },
    ]);

    const oversized = asXcodeWebSearchTurnItem(
      toolCall("xcode.xcode_web_search", {
        structuredContent: {
          answer: "x".repeat(70_000),
          sources: [
            { title: "Script", url: "javascript:alert(1)" },
            { title: "Long", url: `https://example.com/${"u".repeat(3_000)}` },
            ...Array.from({ length: 60 }, (_, index) => ({
              title: "t".repeat(9_000),
              url: `https://example.com/${index}`,
            })),
          ],
        },
      }),
    );
    const results = oversized.type === "web_search" ? (oversized.results ?? []) : [];
    expect(results[0]?.snippet?.length).toBeLessThanOrEqual(8_192);
    expect(results.length).toBeGreaterThan(1);
    expect(results.length).toBeLessThanOrEqual(21);
    expect(results.slice(1).every((entry) => entry.title?.length === 300)).toBe(true);
    expect(results.slice(1).every((entry) => entry.url?.startsWith("https://example.com/"))).toBe(
      true,
    );
    expect(results.some((entry) => entry.url?.includes("uuu"))).toBe(false);
    expect(JSON.stringify(oversized).length).toBeLessThanOrEqual(17_000);
  });
});
