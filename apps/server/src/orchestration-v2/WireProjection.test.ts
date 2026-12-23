import {
  OmpEvalDetailState,
  makeOmpEvalEnvelope,
  decodeOmpEvalDetail,
} from "@xcode/shared/ompEval";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  ContextHandoffId,
  HarnessThreadId,
  NodeId,
  EventId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
} from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { restoreSubagentBodies } from "@xcode/shared/orchestrationV2DedupedBodies";
import { coalesceLiveUpdatedEvents } from "./ThreadLiveEventCoalescer.ts";
import {
  compactHistoryPageForWire,
  capProjectionCheckpointFilesForWire,
  compactThreadStreamItemForWire,
  makeLiveBodyDeduper,
  projectTurnItemForWire,
  projectTurnItemForDetail,
  projectDomainEventForWire,
  projectThreadProjectionForWire,
} from "./WireProjection.ts";
import { threadShellFromProjection } from "./ProjectionStore.ts";
import { toolOutputImages } from "@xcode/shared/toolOutput";

const decodeTurnItem = Schema.decodeUnknownSync(OrchestrationV2TurnItem);
const encodeTurnItemJson = Schema.encodeSync(OrchestrationV2TurnItemJson);
const decodeTurnItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);

const base = {
  id: TurnItemId.make("tool-1"),
  type: "dynamic_tool" as const,
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  harnessThreadId: null,
  harnessTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: "MCP tool",
  toolName: "mcp__github__fetch_pr",
  input: { pr: 42 },
  startedAt: DateTime.makeUnsafe("2026-08-13T00:00:00.000Z"),
  completedAt: DateTime.makeUnsafe("2026-08-13T00:00:01.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-08-13T00:00:01.000Z"),
};

describe("orchestration V2 wire projection", () => {
  it("keeps copied handoff transcripts out of activity items and live events", () => {
    const item = {
      ...base,
      type: "handoff" as const,
      contextHandoffId: ContextHandoffId.make("handoff:wire"),
      fromHarnessThreadIds: [],
      toHarnessThreadId: HarnessThreadId.make("target"),
      fromHarnessInstanceIds: [],
      toHarnessInstanceId: HarnessInstanceId.make("codex"),
      strategy: "full_thread_summary" as const,
      summary: "PRIVATE_HANDOFF_TRANSCRIPT",
    };
    const projected = projectTurnItemForWire(item);
    expect(projected).not.toHaveProperty("summary");
    expect(decodeTurnItem(projected)).toMatchObject({ contextHandoffId: item.contextHandoffId });
    const event = {
      id: EventId.make("handoff:wire"),
      type: "turn-item.updated" as const,
      threadId: base.threadId,
      occurredAt: base.updatedAt,
      payload: item,
    };
    expect(JSON.stringify(projectDomainEventForWire(event))).not.toContain(item.summary);
    expect(item.summary).toBe("PRIVATE_HANDOFF_TRANSCRIPT");
  });

  it("keeps transcript bodies out of shell rows", () => {
    const now = DateTime.makeUnsafe("2026-08-13T00:00:00.000Z");
    const threadId = ThreadId.make("thread-shell-budget");
    const projection = {
      thread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-shell-budget"),
        title: "Shell payload budget",
        harnessInstanceId: HarnessInstanceId.make("codex"),
        modelSelection: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        activeHarnessThreadId: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      runtimeRequests: [],
      messages: [
        {
          id: MessageId.make("message-shell-budget"),
          role: "assistant",
          text: "x".repeat(1_000_000),
          updatedAt: now,
        },
      ],
      harnessSessions: [],
      harnessThreads: [],
      turnItems: [],
      visibleTurnItems: [],
      plans: [],
      updatedAt: now,
    } as unknown as OrchestrationV2ThreadProjection;

    const shell = threadShellFromProjection(projection);

    expect(shell.latestVisibleMessage).toBeNull();
    expect(JSON.stringify(shell).length).toBeLessThan(2_000);
  });

  it("omits even small dynamic tool results while retaining input", () => {
    const item = { ...base, output: { ok: true } } satisfies OrchestrationV2TurnItem;
    expect(projectTurnItemForWire(item)).toEqual({ ...base, outputOmitted: true });
    expect(item.output).toEqual({ ok: true });
  });

  it("uses encoded JSON bytes for strings near the dynamic-value limit", () => {
    const small = '"'.repeat(8_191);
    const large = '"'.repeat(8_192);
    const smallItem = { ...base, input: small };
    expect(projectTurnItemForWire(smallItem)).toEqual(smallItem);
    const projected = projectTurnItemForWire({ ...base, input: large });
    expect(projected.type === "dynamic_tool" ? projected.input : null).toEqual({
      summary: '"'.repeat(159) + "…",
      truncated: true,
    });

    // The cut falls inside the flag's second surrogate pair.
    const boundary = projectTurnItemForWire({
      ...base,
      input: { text: "a".repeat(147) + "🇺🇸" + "b".repeat(17_000) },
    });
    expect(boundary.type === "dynamic_tool" ? boundary.input : null).toEqual({
      summary: '{"text":"' + "a".repeat(147) + "…",
      truncated: true,
    });
  });

  it("marks truncated command notices while preserving their detail on demand", () => {
    const detail = `printf '${"é".repeat(20_000)}'`;
    const item = {
      ...base,
      type: "notification",
      source: { kind: "command" },
      outcome: "completed",
      summary: "Command finished",
      detail,
    } satisfies OrchestrationV2TurnItem;
    const projected = decodeTurnItem(
      decodeTurnItemJson(encodeTurnItemJson(projectTurnItemForWire(item))),
    );

    expect(projected).toMatchObject({
      detailTruncated: true,
      detail: expect.stringContaining("… output truncated for transport"),
    });
    expect(projectTurnItemForWire(projected)).toEqual(projected);
    expect(projectTurnItemForDetail(item)).toEqual(item);
    const short = { ...item, detail: "printf ok" };
    expect(projectTurnItemForWire(short)).toBe(short);
  });

  it("leaves a screenshot's bytes out of the fetched tool output", () => {
    const data = "A".repeat(600_000);
    const item = {
      ...base,
      type: "dynamic_tool" as const,
      toolName: "mcp__xcode__device_screenshot",
      input: { deviceId: "phone" },
      output: {
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
      },
    };
    expect(projectTurnItemForDetail(item)).toMatchObject({
      output: { content: [{ type: "image", mimeType: "image/png" }] },
    });
    expect(item.output.content[0]?.source.data).toBe(data);

    const xcodeMcpApp = {
      attachmentId: "app-html",
      server: "repro",
      tool: "chart",
      resourceUri: "ui://repro/chart",
    };
    const text = { type: "text", text: "Rendered chart" };
    const appItem = {
      ...item,
      toolName: "repro.chart",
      output: {
        xcodeMcpApp,
        result: { content: [text, { type: "image", mimeType: "image/png", data }] },
      },
    };
    expect(projectTurnItemForDetail(appItem)).toMatchObject({
      output: {
        xcodeMcpApp,
        result: { content: [text, { type: "image", mimeType: "image/png" }] },
      },
    });
    const largeOutput = projectTurnItemForDetail(appItem);
    expect(
      JSON.stringify(largeOutput.type === "dynamic_tool" ? largeOutput.output : null),
    ).not.toContain(data);

    const smallApp = {
      xcodeMcpApp,
      result: { content: [text, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] },
    };
    expect(projectTurnItemForDetail({ ...appItem, output: smallApp })).toMatchObject({
      output: smallApp,
    });

    const forged = projectTurnItemForDetail({
      ...appItem,
      output: { xcodeMcpApp: { ...xcodeMcpApp, resourceUri: data }, result: { content: [text] } },
    });
    expect(
      JSON.stringify(forged.type === "dynamic_tool" ? forged.output : null).length,
    ).toBeLessThan(270_000);
  });

  it("never hands an MCP app a truncated string in place of its large tool result", () => {
    const xcodeMcpApp = {
      attachmentId: "app-html",
      server: "repro",
      tool: "tasks",
      resourceUri: "ui://repro/tasks",
    };
    const task = { id: "t1", title: "Buy milk" };
    const result = {
      content: [{ type: "text", text: `${JSON.stringify([task])}${" ".repeat(300_000)}` }],
      structuredContent: { tasks: [task] },
      _meta: { tasks: [task] },
    };
    const detail = projectTurnItemForDetail({
      ...base,
      type: "dynamic_tool" as const,
      toolName: "repro.tasks",
      input: {},
      output: { xcodeMcpApp, result },
    });
    const output = detail.type === "dynamic_tool" ? detail.output : undefined;

    expect(output).toMatchObject({ xcodeMcpApp });
    expect(typeof (output as { result?: unknown } | undefined)?.result).toBe("object");
    expect(output).toMatchObject({
      result: { structuredContent: result.structuredContent, _meta: result._meta },
    });
    const projected = (output as { result: { content: ReadonlyArray<{ text: string }> } }).result;
    expect(Buffer.byteLength(JSON.stringify(projected), "utf8")).toBeLessThanOrEqual(262_144);

    // JSON escaping grows this text sixfold; it must still be cut, not dropped.
    const escaped = projectTurnItemForDetail({
      ...base,
      type: "dynamic_tool" as const,
      toolName: "repro.tasks",
      input: {},
      output: {
        xcodeMcpApp,
        result: { ...result, content: [{ type: "text", text: "\u0001".repeat(200_000) }] },
      },
    });
    const escapedResult = (
      escaped as { output: { result: { content: ReadonlyArray<{ text: string }> } } }
    ).output.result;
    expect(escapedResult.content[0]?.text).toMatch(/output truncated for transport$/);
    expect(Buffer.byteLength(JSON.stringify(escapedResult), "utf8")).toBeLessThanOrEqual(262_144);
  });

  it("keeps failure evidence without retaining command output", () => {
    const item = {
      ...base,
      type: "command_execution" as const,
      input: "cat missing-file",
      output: "cat: missing-file: No such file or directory",
      savedOutputPath: "/logs/output.txt",
    };
    const projected = projectTurnItemForWire(item);
    expect(projected).not.toHaveProperty("output");
    expect(projected).not.toHaveProperty("savedOutputPath");
    expect(projected).toMatchObject({ outputIndicatesFailure: true });
    expect(projectTurnItemForWire(projected)).toEqual(projected);
    expect(projectTurnItemForWire({ ...item, output: "", exitCode: 2 })).toMatchObject({
      outputIndicatesFailure: true,
      exitCode: 2,
    });
  });

  it.each(["logs/app.log:12: Error: ENOENT: no such file or directory"])(
    "trusts a zero exit code over failure text in the output: %s",
    (output) => {
      const projected = projectTurnItemForWire({
        ...base,
        type: "command_execution" as const,
        input: "rg -n error logs fixtures",
        output,
        exitCode: 0,
      });
      expect(projected).not.toHaveProperty("outputIndicatesFailure");
      expect(projected).toMatchObject({ exitCode: 0, outputOmitted: true });
    },
  );

  it("omits inline file bodies but preserves file identity and change counts", () => {
    const item = {
      ...base,
      type: "file_change" as const,
      fileName: "src/main.ts",
      additions: 3,
      deletions: 1,
      diffStr: "+new code",
      oldStr: "old code",
      newStr: "new code",
    };
    const projected = projectTurnItemForWire(item);
    expect(projected).not.toHaveProperty("diffStr");
    expect(projected).not.toHaveProperty("oldStr");
    expect(projected).not.toHaveProperty("newStr");
    expect(projected).toMatchObject({ fileName: "src/main.ts", additions: 3, deletions: 1 });
    expect(item.diffStr).toBe("+new code");
    expect(projectTurnItemForDetail(item)).toMatchObject({ diffStr: "+new code" });
    expect(projectTurnItemForDetail(item)).not.toHaveProperty("oldStr");
    expect(projectTurnItemForDetail(item)).not.toHaveProperty("newStr");
    const { diffStr: _diff, ...contentOnly } = item;
    expect(projectTurnItemForDetail(contentOnly)).toMatchObject({
      oldStr: "old code",
      newStr: "new code",
    });
    expect(projectTurnItemForWire(contentOnly)).not.toHaveProperty("newStr");
    const failed = projectTurnItemForWire({
      ...item,
      status: "failed",
      diffStr: "String to replace not found",
    });
    expect(failed).toMatchObject({ diffStr: "String to replace not found" });
    expect(failed).not.toHaveProperty("newStr");
  });

  it("sends a file change's diff when its row asks for the detail", () => {
    const item = {
      ...base,
      type: "file_change" as const,
      fileName: "src/main.ts",
      diffStr: "@@ -1 +1 @@\n-old code\n+new code",
    };
    expect(projectTurnItemForDetail(item)).toMatchObject({ diffStr: item.diffStr });
  });

  it("retains only result identities and failure metadata in live tool events", () => {
    const output = {
      isError: true,
      structuredContent: { threadId: "child-thread", messageId: "message", text: "PRIVATE_BODY" },
      content: [{ type: "text", text: "PRIVATE_BODY" }],
    };
    const event = {
      id: EventId.make("result-event"),
      type: "turn-item.updated" as const,
      threadId: base.threadId,
      occurredAt: base.updatedAt,
      payload: { ...base, output },
    };
    const projected = projectDomainEventForWire(event);
    expect(projected.payload).toMatchObject({
      output: { isError: true, threadId: "child-thread", messageId: "message" },
    });
    expect(JSON.stringify(projected)).not.toContain("PRIVATE_BODY");
    expect(event.payload.output).toBe(output);
    expect(projectDomainEventForWire(projected)).toEqual(projected);
    const arrayResult = projectTurnItemForWire({
      ...base,
      output: [
        {
          type: "text",
          text: JSON.stringify({
            threadId: "child-thread",
            taskId: "child-task",
            isError: true,
            text: "PRIVATE_BODY",
          }),
        },
      ],
    });
    expect(arrayResult).toMatchObject({
      output: { threadId: "child-thread", taskId: "child-task", isError: true },
      outputOmitted: true,
    });
    expect(JSON.stringify(arrayResult)).not.toContain("PRIVATE_BODY");
  });
});

describe("live body deduper", () => {
  const at = base.updatedAt;
  const messageId = MessageId.make("message-live");
  const event = (
    sequence: number,
    rest: Pick<OrchestrationV2DomainEvent, "type" | "payload">,
  ): Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }> => ({
    kind: "event",
    sequence,
    event: {
      id: EventId.make(`event-${sequence}`),
      threadId: base.threadId,
      occurredAt: at,
      ...rest,
    } as OrchestrationV2DomainEvent,
  });
  const message = (sequence: number, text: string) =>
    event(sequence, {
      type: "message.updated",
      payload: {
        id: messageId,
        threadId: base.threadId,
        runId: null,
        nodeId: null,
        role: "assistant",
        text,
        attachments: [],
        streaming: true,
        createdBy: "agent",
        creationSource: "harness",
        createdAt: at,
        updatedAt: at,
      },
    });
  const reply = (sequence: number, text: string) =>
    event(sequence, {
      type: "turn-item.updated",
      payload: {
        ...base,
        status: "running",
        type: "assistant_message",
        messageId,
        text,
        streaming: true,
      },
    });
  const payloadOf = (item: OrchestrationV2ThreadStreamItem) =>
    item.kind === "event" ? item.event.payload : undefined;

  it("blanks a reply that repeats the message delivered before it, after coalescing", () => {
    const delivered = coalesceLiveUpdatedEvents([
      message(1, "a"),
      reply(2, "a"),
      message(3, "ab"),
      reply(4, "ab"),
    ]).map(makeLiveBodyDeduper());

    expect(
      delivered.map((item) => [item.kind === "event" && item.sequence, payloadOf(item)]),
    ).toEqual([
      [3, message(3, "ab").event.payload],
      [4, { ...reply(4, "ab").event.payload, text: "", textOmitted: true }],
    ]);
  });

  it("caps a large checkpoint's files for the wire and still dedupes its item", () => {
    const files = Array.from({ length: 250 }, (_, index) => ({
      path: `vendor/file-${index}.ts`,
      kind: "modified",
      additions: 2,
      deletions: 1,
    }));
    const checkpointId = CheckpointId.make("checkpoint-large");
    const scopeId = CheckpointScopeId.make("scope-large");
    const captured = event(1, {
      type: "checkpoint.captured",
      payload: {
        id: checkpointId,
        threadId: base.threadId,
        scopeId,
        runId: null,
        nodeId: NodeId.make("node-large"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: null,
        ref: CheckpointRef.make("refs/xcode/checkpoints/large"),
        status: "ready",
        files,
        capturedAt: at,
      },
    });
    const item = event(2, {
      type: "turn-item.updated",
      payload: { ...base, type: "checkpoint", checkpointId, scopeId, files },
    });
    const dedupe = makeLiveBodyDeduper();
    const [record, card] = [captured, item].map((streamed) =>
      dedupe({ ...streamed, event: projectDomainEventForWire(streamed.event) }),
    );

    const filesTotal = { count: 250, additions: 500, deletions: 250 };
    expect(payloadOf(record!)).toMatchObject({ files: files.slice(0, 200), filesTotal });
    expect(payloadOf(card!)).toMatchObject({ files: [], filesOmitted: true, filesTotal });
  });

  it("ships a reply whole when its message arrives after it", () => {
    const first = reply(1, "a");
    expect([first, message(2, "a")].map(makeLiveBodyDeduper())[0]).toBe(first);
  });

  it("tracks message text-deltas so a subsequent fallback reply still omits duplicated text", () => {
    const dedupe = makeLiveBodyDeduper();
    const delta: OrchestrationV2ThreadStreamItem = {
      kind: "text-delta",
      sequence: 2,
      target: "message",
      id: messageId,
      offset: 3,
      chunk: "lo!",
      occurredAt: at,
      done: true,
    };
    const fallbackReply = reply(3, "Hello!");
    const delivered = [message(1, "Hel"), delta, fallbackReply].map(dedupe);

    expect(delivered[1]).toBe(delta);
    expect(payloadOf(delivered[2]!)).toEqual({
      ...fallbackReply.event.payload,
      text: "",
      textOmitted: true,
    });
  });

  it("forgets tracked message text if a text-delta offset mismatches", () => {
    const dedupe = makeLiveBodyDeduper();
    const mismatched: OrchestrationV2ThreadStreamItem = {
      kind: "text-delta",
      sequence: 2,
      target: "message",
      id: messageId,
      offset: 99,
      chunk: "!",
      occurredAt: at,
    };
    const fallbackReply = reply(3, "Hel");
    const delivered = [message(1, "Hel"), mismatched, fallbackReply].map(dedupe);

    expect(delivered[2]).toBe(fallbackReply);
  });
});

describe("compactItemBodies wire projection", () => {
  const at = base.updatedAt;
  const { toolName: _toolName, input: _input, ...itemBase } = base;
  const subagentId = NodeId.make("node:subagent-compact");
  const checkpointId = CheckpointId.make("checkpoint-compact");
  const scopeId = CheckpointScopeId.make("scope-compact");

  const makeReasoning = (
    text: string,
    overrides?: Partial<Extract<OrchestrationV2TurnItem, { type: "reasoning" }>>,
  ): Extract<OrchestrationV2TurnItem, { type: "reasoning" }> => ({
    ...itemBase,
    id: TurnItemId.make("reasoning-compact"),
    type: "reasoning",
    status: "completed",
    title: null,
    text,
    streaming: false,
    ...overrides,
  });

  const makeSubagentItem = (
    overrides?: Partial<Extract<OrchestrationV2TurnItem, { type: "subagent" }>>,
  ): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
    ...itemBase,
    id: TurnItemId.make("subagent-item-compact"),
    type: "subagent",
    subagentId,
    origin: "app_owned",
    driver: HarnessDriverKind.make("codex"),
    harnessInstanceId: HarnessInstanceId.make("codex"),
    childThreadId: null,
    status: "completed",
    title: "Audit cache",
    prompt: "Inspect the cache layer carefully. ".repeat(20),
    result: "Cache audit findings with full trace. ".repeat(20),
    ...overrides,
  });

  const makeSubagentRecord = (
    overrides?: Partial<OrchestrationV2Subagent>,
  ): OrchestrationV2Subagent => ({
    id: subagentId,
    threadId: base.threadId,
    runId: null,
    parentNodeId: NodeId.make("node:root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: HarnessDriverKind.make("codex"),
    harnessInstanceId: HarnessInstanceId.make("codex"),
    harnessThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Inspect the cache layer carefully. ".repeat(20),
    title: "Audit cache",
    model: null,
    status: "completed",
    result: "Cache audit findings with full trace. ".repeat(20),
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    ...overrides,
  });

  const files = [
    { path: "src/a.ts", kind: "modified", additions: 12, deletions: 4 },
    { path: "src/b.ts", kind: "added", additions: 30, deletions: 0 },
  ];

  const makeCheckpointItem = (): Extract<OrchestrationV2TurnItem, { type: "checkpoint" }> => ({
    ...itemBase,
    id: TurnItemId.make("checkpoint-item-compact"),
    type: "checkpoint",
    checkpointId,
    scopeId,
    files,
  });

  it("leaves legacy callers untouched when compactItemBodies is not opted in", () => {
    const reasoning = makeReasoning("Thinking deeply about the architecture.\n".repeat(20));
    const subagent = makeSubagentItem();
    const checkpoint = makeCheckpointItem();

    expect(projectTurnItemForWire(reasoning)).toEqual(reasoning);
    expect(projectTurnItemForWire(subagent)).toEqual(subagent);
    expect(projectTurnItemForWire(checkpoint)).toEqual(checkpoint);
  });

  it("clips settled long reasoning without splitting UTF-16 surrogate pairs and keeps live or short reasoning full", () => {
    const emojiBoundary = `${"a".repeat(198)}😀${"b".repeat(80)}`;
    const compacted = projectTurnItemForWire(makeReasoning(emojiBoundary), {
      compactItemBodies: true,
    });
    expect(compacted.type).toBe("reasoning");
    if (compacted.type !== "reasoning") return;
    expect(compacted.textOmitted).toBe(true);
    expect(compacted.text.length).toBeLessThanOrEqual(200);
    expect(compacted.text).toBe(`${"a".repeat(198)}…`);
    expect(decodeTurnItem(compacted)).toEqual(compacted);
    expect(projectTurnItemForWire(compacted, { compactItemBodies: true })).toBe(compacted);

    for (const [prefixLength, cluster] of [
      [197, "🇺🇸"],
      [196, "👩‍💻"],
      [198, "e\u0301"],
      [198, "\u1000\u102b"],
    ] as const) {
      const graphemeCompacted = projectTurnItemForWire(
        makeReasoning(`${"a".repeat(prefixLength)}${cluster}${"b".repeat(80)}`),
        { compactItemBodies: true },
      );
      expect(graphemeCompacted).toMatchObject({
        text: `${"a".repeat(prefixLength)}…`,
        textOmitted: true,
      });
    }

    const streaming = makeReasoning(emojiBoundary, { status: "running", streaming: true });
    expect(projectTurnItemForWire(streaming, { compactItemBodies: true })).toBe(streaming);

    const runningNotStreaming = makeReasoning(emojiBoundary, {
      status: "running",
      streaming: false,
    });
    expect(projectTurnItemForWire(runningNotStreaming, { compactItemBodies: true })).toBe(
      runningNotStreaming,
    );

    const short = makeReasoning("Short settled thought.");
    expect(projectTurnItemForWire(short, { compactItemBodies: true })).toBe(short);

    const headed = `**Analyzing cache invalidation**\n\n${"Inspecting eviction paths and invalidation timing. ".repeat(10)}`;
    const compactedHeaded = projectTurnItemForWire(makeReasoning(headed), {
      compactItemBodies: true,
    });
    expect(compactedHeaded.type).toBe("reasoning");
    if (compactedHeaded.type === "reasoning") {
      expect(compactedHeaded.textOmitted).toBe(true);
      expect(compactedHeaded.text.length).toBeLessThanOrEqual(200);
      expect(compactedHeaded.text.startsWith("**Analyzing cache invalidation**\n")).toBe(true);
      expect(/^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/.exec(compactedHeaded.text)?.[1]).toBe(
        "Analyzing cache invalidation",
      );
    }

    const detail = projectTurnItemForDetail(makeReasoning(emojiBoundary));
    expect(detail).toMatchObject({ text: emojiBoundary });
    expect("textOmitted" in detail).toBe(false);
  });

  it("compacts settled subagent prompts and results while preserving fallback previews and active subagents", () => {
    const settled = makeSubagentItem();
    const compacted = projectTurnItemForWire(settled, { compactItemBodies: true });
    expect(compacted.type).toBe("subagent");
    if (compacted.type !== "subagent") return;
    expect(compacted.prompt).toBe("");
    expect(compacted.promptOmitted).toBe(true);
    expect(compacted.resultOmitted).toBe(true);
    expect(compacted.result?.length).toBeLessThanOrEqual(320);
    expect(compacted.result?.endsWith("…")).toBe(true);

    // Empty result + empty progress keeps a <=280-char prompt preview so cards retain fallback text.
    const emptyResult = makeSubagentItem({ result: null, progress: undefined });
    const compactedFallback = projectTurnItemForWire(emptyResult, { compactItemBodies: true });
    expect(compactedFallback).toMatchObject({ promptOmitted: true });
    if (compactedFallback.type === "subagent") {
      expect(compactedFallback.prompt.length).toBeGreaterThan(0);
      expect(compactedFallback.prompt.length).toBeLessThanOrEqual(280);
      expect(compactedFallback.resultOmitted).toBeUndefined();
    }

    // Untitled subagents retain a <=280-char prompt preview so title fallback stays intact.
    const untitled = makeSubagentItem({ title: null });
    const compactedUntitled = projectTurnItemForWire(untitled, { compactItemBodies: true });
    if (compactedUntitled.type === "subagent") {
      expect(compactedUntitled.prompt.length).toBeGreaterThan(0);
      expect(compactedUntitled.prompt.length).toBeLessThanOrEqual(280);
      expect(compactedUntitled.promptOmitted).toBe(true);
    }

    for (const activeStatus of ["pending", "running", "waiting", "idle"] as const) {
      const active = makeSubagentItem({ status: activeStatus });
      expect(projectTurnItemForWire(active, { compactItemBodies: true })).toEqual(active);
    }

    const detail = projectTurnItemForDetail(settled);
    expect(detail).toMatchObject({ prompt: settled.prompt, result: settled.result });
    expect("promptOmitted" in detail).toBe(false);
    expect("resultOmitted" in detail).toBe(false);
  });

  it("keeps the text after a long Markdown link in a settled subagent result preview", () => {
    const result = `See [the report](https://example.com/${"a".repeat(400)}) for the cache eviction fix.`;
    const compacted = projectTurnItemForWire(makeSubagentItem({ result }), {
      compactItemBodies: true,
    });
    expect(compacted).toMatchObject({
      result: "See the report for the cache eviction fix.",
      resultOmitted: true,
    });
  });

  it("preserves failed subagent error results in full across records, items, history, and live streams", () => {
    const failedError = `Unhandled rejection in worker:\n${"at frame() src/worker.ts:42\n".repeat(30)}`;
    const failedItem = makeSubagentItem({ status: "failed", result: failedError });
    const failedRecord = makeSubagentRecord({ status: "failed", result: failedError });

    const compactedItem = projectTurnItemForWire(failedItem, { compactItemBodies: true });
    expect(compactedItem).toMatchObject({
      status: "failed",
      prompt: "",
      promptOmitted: true,
      result: failedError,
    });
    expect("resultOmitted" in compactedItem).toBe(false);

    const projection = {
      thread: { id: base.threadId },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [failedRecord],
      harnessSessions: [],
      harnessThreads: [],
      harnessTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [failedItem],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: base.threadId,
          sourceItemId: failedItem.id,
          item: failedItem,
        },
      ],
      updatedAt: at,
    } as unknown as OrchestrationV2ThreadProjection;

    const projected = projectThreadProjectionForWire(projection, { compactItemBodies: true });
    expect(projected.subagents[0]?.result).toBe(failedError);
    expect(projected.subagents[0]?.resultOmitted).toBeUndefined();
    expect(projected.turnItems[0]).toMatchObject({ result: failedError });
    expect("resultOmitted" in projected.turnItems[0]!).toBe(false);

    const page = compactHistoryPageForWire({
      items: projection.visibleTurnItems,
      subagents: [failedRecord],
    });
    expect(page.subagents?.[0]?.result).toBe(failedError);
    expect(page.subagents?.[0]?.resultOmitted).toBeUndefined();
    expect(page.items[0]?.item).toMatchObject({ result: failedError });
    expect("resultOmitted" in page.items[0]!.item).toBe(false);

    const streamedRecord = compactThreadStreamItemForWire({
      kind: "event",
      sequence: 1,
      event: {
        id: EventId.make("compact-failed-subagent"),
        threadId: base.threadId,
        occurredAt: at,
        type: "subagent.updated",
        payload: failedRecord,
      } as OrchestrationV2DomainEvent,
    });
    expect(
      streamedRecord.kind === "event" &&
        streamedRecord.event.type === "subagent.updated" &&
        streamedRecord.event.payload.result,
    ).toBe(failedError);
    expect(
      streamedRecord.kind === "event" &&
        streamedRecord.event.type === "subagent.updated" &&
        streamedRecord.event.payload.resultOmitted,
    ).toBeUndefined();
  });

  it("still caps a visible checkpoint with no corresponding local record", () => {
    const original = makeCheckpointItem();
    const item = {
      ...original,
      files: Array.from({ length: 205 }, (_, index) => ({
        path: "src/" + index,
        additions: 1,
        deletions: 0,
      })),
    };
    const projection = {
      checkpoints: [],
      turnItems: [],
      visibleTurnItems: [{ item }],
    } as unknown as OrchestrationV2ThreadProjection;
    const capped = capProjectionCheckpointFilesForWire(projection);
    expect(capped.visibleTurnItems[0]?.item).toMatchObject({
      filesTotal: { count: 205, additions: 205, deletions: 0 },
    });
    expect(item.files).toHaveLength(205);
  });

  it("empties checkpoint turn item files with exact totals while leaving projection.checkpoints untouched", () => {
    const checkpointItem = makeCheckpointItem();
    const checkpointRecord = {
      id: checkpointId,
      threadId: base.threadId,
      scopeId,
      runId: null,
      nodeId: NodeId.make("node:checkpoint"),
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("refs/xcode/checkpoints/compact"),
      status: "ready" as const,
      files,
      capturedAt: at,
    };
    const projection = {
      thread: { id: base.threadId },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [makeSubagentRecord()],
      harnessSessions: [],
      harnessThreads: [],
      harnessTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [checkpointItem],
      checkpointScopes: [],
      checkpoints: [checkpointRecord],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: base.threadId,
          sourceItemId: checkpointItem.id,
          item: checkpointItem,
        },
      ],
      updatedAt: at,
    } as unknown as OrchestrationV2ThreadProjection;

    const projected = projectThreadProjectionForWire(projection, { compactItemBodies: true });
    expect(projected.checkpoints[0]?.files).toEqual(files);
    expect(projected.turnItems[0]).toMatchObject({
      files: [],
      filesOmitted: true,
      filesTotal: { count: 2, additions: 42, deletions: 4 },
    });
    expect(projected.visibleTurnItems[0]?.item).toBe(projected.turnItems[0]);
    expect(projected.subagents[0]).toMatchObject({
      prompt: "",
      promptOmitted: true,
      resultOmitted: true,
    });

    const page = compactHistoryPageForWire({
      items: [
        {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: base.threadId,
          sourceItemId: checkpointItem.id,
          item: checkpointItem,
        },
      ],
      subagents: [makeSubagentRecord()],
    });
    expect(page.items[0]?.item).toMatchObject({
      files: [],
      filesOmitted: true,
      filesTotal: { count: 2, additions: 42, deletions: 4 },
    });
    expect(page.subagents?.[0]).toMatchObject({ prompt: "", promptOmitted: true });

    const detail = projectTurnItemForDetail(checkpointItem);
    expect(detail).toMatchObject({ files });
    expect("filesOmitted" in detail).toBe(false);
  });

  it("round-trips compacted live subagent transitions through makeLiveBodyDeduper and restoreSubagentBodies", () => {
    const runningRecord = makeSubagentRecord({ status: "running", result: null });
    const settledRecord = makeSubagentRecord({ status: "completed" });
    const settledItem = makeSubagentItem({ status: "completed" });
    const dedupe = makeLiveBodyDeduper();

    const stream = (
      sequence: number,
      event:
        | { readonly type: "subagent.updated"; readonly payload: OrchestrationV2Subagent }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem },
    ): OrchestrationV2ThreadStreamItem =>
      dedupe(
        compactThreadStreamItemForWire({
          kind: "event",
          sequence,
          event: {
            id: EventId.make(`compact-live-${sequence}`),
            threadId: base.threadId,
            occurredAt: at,
            ...event,
          } as OrchestrationV2DomainEvent,
        }),
      );

    const first = stream(1, { type: "subagent.updated", payload: runningRecord });
    const second = stream(2, { type: "subagent.updated", payload: settledRecord });
    const third = stream(3, { type: "turn-item.updated", payload: settledItem });

    expect(first.kind === "event" && first.event.type === "subagent.updated").toBe(true);
    expect(second.kind === "event" && second.event.type === "subagent.updated").toBe(true);
    expect(third.kind === "event" && third.event.type === "turn-item.updated").toBe(true);
    if (
      first.kind !== "event" ||
      first.event.type !== "subagent.updated" ||
      second.kind !== "event" ||
      second.event.type !== "subagent.updated" ||
      third.kind !== "event" ||
      third.event.type !== "turn-item.updated" ||
      third.event.payload.type !== "subagent"
    ) {
      return;
    }

    const clientRunning = first.event.payload;
    const clientSettled = restoreSubagentBodies(second.event.payload, clientRunning);
    expect(clientSettled.prompt).toBe(runningRecord.prompt);
    expect(clientSettled.promptOmitted).toBeUndefined();
    expect(clientSettled.result?.length).toBeLessThanOrEqual(320);
    expect(clientSettled.resultOmitted).toBe(true);

    // Deduped turn item arrives with result: null and restores the compacted preview with resultOmitted kept.
    expect(third.event.payload.result).toBeNull();
    expect(third.event.payload.resultOmitted).toBe(true);
    const clientItem = restoreSubagentBodies(third.event.payload, clientSettled);
    expect(clientItem.result).toBe(clientSettled.result);
    expect(clientItem.resultOmitted).toBe(true);
  });
});

it("preserves OMP final revision and ordered image/artifact metadata in oversized detail", () => {
  const envelope = {
    origin: "omp.eval",
    version: 1,
    revision: 7,
    language: "python",
    status: "completed",
    title: "Native cell title",
    phase: "Loading native data",
  };
  const item = {
    ...base,
    toolName: "eval",
    nativeItemRef: {
      driver: HarnessDriverKind.make("omp"),
      nativeId: "eval-1",
      strength: "strong" as const,
    },
    input: { language: "python", title: "Plot", code: "print(1)\n".repeat(40000) },
    output: {
      xcodeOmpEval: envelope,
      content: [
        { type: "text", text: "x".repeat(300000) },
        { type: "image", mimeType: "image/png", data: "YQ==" },
      ],
      details: {
        stdout: "y".repeat(300000),
        replies: ["Result published through out://"],
        cells: [
          {
            code: "1",
            output: "1",
            status: "complete",
            views: [
              { type: "text", text: "tiny structured view" },
              { type: "text", text: "oversized".repeat(10000) },
            ],
          },
          { views: Array.from({ length: 8 }, () => ({ type: "text", text: "v".repeat(7000) })) },
        ],
        artifacts: [{ id: "12", uri: "artifact://12" }],
      },
    },
  };
  const detail = projectTurnItemForDetail(item);
  expect(detail).toMatchObject({
    input: { language: "python", title: "Plot", inputTruncated: true },
    output: {
      xcodeOmpEval: {
        revision: 7,
        status: "completed",
        outputTruncated: true,
        title: "Native cell title",
        phase: "Loading native data",
      },
      details: {
        artifacts: [{ id: "12", uri: "artifact://12" }],
        replies: ["Result published through out://"],
      },
    },
  });
  if (detail.type !== "dynamic_tool") throw new Error("Unexpected item");
  expect(toolOutputImages(detail.output)).toHaveLength(1);
  expect(detail.output).toMatchObject({
    details: {
      viewsOmitted: true,
      cells: [
        { views: [{ type: "text", text: "tiny structured view" }], viewsOmitted: true },
        { viewsOmitted: true },
      ],
    },
  });
  const cells = (detail.output as { details: { cells: { views: unknown[] }[] } }).details.cells;
  expect(
    Buffer.byteLength(JSON.stringify(cells.flatMap((cell) => cell.views)), "utf8"),
  ).toBeLessThanOrEqual(32768);
  expect(JSON.stringify(detail).length).toBeLessThan(200000);
  expect(JSON.stringify(detail.output)).not.toContain("YQ==");
  const hydration = new OmpEvalDetailState();
  hydration.updateWire({ xcodeOmpEval: { ...envelope, revision: 6, status: "running" } }, false);
  const old = hydration.begin();
  hydration.updateWire(item.output, true);
  hydration.accept(old, {}, { xcodeOmpEval: { ...envelope, revision: 6, status: "running" } });
  expect(hydration.status).toBe("load");
  const final = hydration.begin();
  hydration.accept(final, detail.input, detail.output);
  expect(hydration.status).toBe("settled");
  expect(hydration.detail).toMatchObject({
    revision: 7,
    images: [{ index: 0 }],
    artifacts: [{ uri: "artifact://12" }],
  });
  expect(projectTurnItemForWire(item)).toMatchObject({
    output: { xcodeOmpEval: envelope },
    outputOmitted: true,
  });
});

it("keeps foreign or unknown eval-looking output on generic truncation", () => {
  const output = {
    xcodeOmpEval: {
      origin: "omp.eval",
      version: 1,
      revision: 1,
      status: "completed",
      language: "python",
    },
    content: [{ type: "text", text: "x".repeat(300000) }],
  };
  const foreign = {
    ...base,
    toolName: "eval",
    nativeItemRef: {
      driver: HarnessDriverKind.make("codex"),
      nativeId: "foreign",
      strength: "strong" as const,
    },
    output,
  };
  expect(typeof (projectTurnItemForDetail(foreign) as typeof foreign).output).toBe("string");
  expect(projectTurnItemForWire(foreign)).not.toMatchObject({
    output: { xcodeOmpEval: output.xcodeOmpEval },
  });
});

it("preserves native live image indexes and attachment markers without duplicating payloads", () => {
  const output = {
    xcodeOmpEval: makeOmpEvalEnvelope({
      revision: 2,
      attachmentRevision: 1,
      images: [{ index: 0, mimeType: "image/png" }],
      status: "running",
      language: "python",
    }),
    content: [{ type: "text", text: "live" }],
    details: {
      images: [{ type: "image", mimeType: "image/png", data: "YQ==" }],
      cells: [{ status: "running" }],
    },
  };
  const item = {
    ...base,
    toolName: "eval",
    nativeItemRef: {
      driver: HarnessDriverKind.make("omp"),
      nativeId: "live-image",
      strength: "strong" as const,
    },
    output,
  };
  const detail = projectTurnItemForDetail(item);
  const wire = projectTurnItemForWire(item);
  if (detail.type !== "dynamic_tool" || wire.type !== "dynamic_tool")
    throw new Error("Expected eval");
  expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "YQ==" }]);
  expect(toolOutputImages(detail.output)).toEqual([{ mimeType: "image/png" }]);
  expect(decodeOmpEvalDetail(wire.output, {}, true)?.images).toEqual([
    { index: 0, mimeType: "image/png" },
  ]);
  expect(JSON.stringify([detail, wire])).not.toContain("YQ==");
  expect(wire.output).toMatchObject({
    xcodeOmpEval: { attachmentRevision: 1, images: [{ index: 0, mimeType: "image/png" }] },
  });
});
