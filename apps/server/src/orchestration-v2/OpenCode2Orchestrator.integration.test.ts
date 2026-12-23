import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  ProjectId,
  HarnessInstanceId,
  type HarnessReplayEntry,
  ThreadId,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  OPENCODE2_HTTP_PROTOCOL,
  OpenCode2OrchestratorReplayHarness,
} from "./Adapters/OpenCode2Adapter.testkit.ts";
import { xcodeMcpServerName } from "@xcode/harness-opencode/server/v2/adapter";
import { OPENCODE_HARNESS } from "@xcode/harness-opencode/testing";
import { provideDeterministicTestRuntime } from "../../testkit/DeterministicRuntime.ts";
import { runOrchestratorV2HarnessReplayScenario } from "../../testkit/HarnessReplayHarness.ts";
import { checkpointWorkspace } from "@xcode/harness-testing/replayWorkspace";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";

const instanceId = HarnessInstanceId.make("opencode");

const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };

const out = (type: string, input?: unknown): HarnessReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});

const reply = (operation: string, data: unknown): HarnessReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});

const event = (type: string, data: Record<string, unknown>): HarnessReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: { id: `evt_${type.replaceAll(".", "")}`, created: 1, type, data },
  },
});

/** MCP rules are last-match-wins; allow this thread after denying all X Code servers. */
const xcodeRules = Effect.fn("test.xcodeRules")(function* (threadId: ThreadId) {
  return [
    { action: "*", resource: "*", effect: "allow" },
    { action: "xcode-*", resource: "*", effect: "deny" },
    { action: `${yield* xcodeMcpServerName(threadId)}_*`, resource: "*", effect: "allow" },
    { action: "xcu-*", resource: "*", effect: "deny" },
  ];
});

const sessionInfo = (directory: string, permissions: ReadonlyArray<unknown>, title: string) => ({
  data: {
    id: SESSION,
    title,
    projectID: "global",
    model: { id: "big-pickle", providerID: "opencode", variant: "default" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1790656601394, updated: 1790656601394 },
    location: { directory },
    permissions,
  },
});

const instructionsWritten: ReadonlyArray<HarnessReplayEntry> = [
  out("session.instructions.entry.put", { sessionID: SESSION, key: "xcode", value: "<any>" }),
  reply("session.instructions.entry.put", null),
];

/** A `/api/model` entry as 2.0.18 lists it; a known window means no re-read after a turn. */
const catalogModel = (id: string, name: string) => ({
  id,
  modelID: id,
  providerID: "opencode",
  family: id,
  name,
  compatibility: { reasoningField: "reasoning_content" },
  package: "@opencode/ai/providers/openai-compatible",
  settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1760659200000 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 200000, input: 160000, output: 32000 },
});

const createdSession = (
  directory: string,
  name: string,
  permissions: ReadonlyArray<unknown>,
): ReadonlyArray<HarnessReplayEntry> => [
  out("event.subscribe"),
  out("model.list", "<any>"),
  reply("model.list", {
    location: { directory },
    data: [
      catalogModel("big-pickle", "Big Pickle"),
      catalogModel("mimo-v2.6-flash-free", "MiMo V2.6 Flash Free"),
    ],
  }),
  out("session.create", { location: { directory }, model: "<any>", permissions }),
  reply("session.create", sessionInfo(directory, permissions, name)),
];

const threadCommands = (input: { readonly name: string; readonly worktreePath: string }) => {
  const threadId = ThreadId.make(`thread:${input.name}`);
  const command = (key: string) => CommandId.make(`command:${input.name}:${key}`);
  return {
    threadId,
    create: {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: command("create"),
      threadId,
      projectId: ProjectId.make(`project:${input.name}`),
      title: input.name,
      modelSelection: bigPickle,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath,
    } satisfies OrchestrationV2Command,
    message: {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: command("start"),
      threadId,
      messageId: MessageId.make(`message:${input.name}:start`),
      text: "Reply with exactly: start",
      attachments: [],
      modelSelection: bigPickle,
      dispatchMode: { type: "start_immediately" },
    } satisfies OrchestrationV2Command,
    command,
  };
};

it.effect.each([true, false])("external work termination when explicit Stop=%s", (explicitStop) =>
  Effect.gen(function* () {
    const name = `opencode2-external-explicit-stop-${explicitStop}`;
    const cwd = yield* checkpointWorkspace(name);
    const thread = threadCommands({ name, worktreePath: cwd });
    const ids = yield* IdAllocator.IdAllocatorV2;
    const runId = ids.derive.run({ threadId: thread.threadId, ordinal: 1 });
    const stop: OrchestrationV2Command = {
      type: "thread.stop",
      commandId: thread.command("stop"),
      threadId: thread.threadId,
    };
    const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript({
      harness: OPENCODE_HARNESS,
      protocol: OPENCODE2_HTTP_PROTOCOL,
      version: "2.0.18",
      scenario: name,
      entries: [
        ...createdSession(cwd, name, yield* xcodeRules(thread.threadId)),
        ...instructionsWritten,
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        reply("session.prompt", {
          data: {
            id: "msg_running",
            sessionID: SESSION,
            time: { created: 1 },
            type: "user",
            payload: { text: "<prompt>" },
            delivery: "steer",
          },
        }),
        ...(explicitStop
          ? [
              out("session.interrupt", { sessionID: SESSION }),
              reply("session.interrupt", { interrupted: true }),
              out("session.list", { parentID: SESSION }),
              reply("session.list", { data: [], cursor: {} }),
              event("session.execution.interrupted", { sessionID: SESSION }),
            ]
          : []),
      ],
    });
    const result = yield* runOrchestratorV2HarnessReplayScenario(
      {
        name,
        transcript,
        commands: [thread.create, thread.message, ...(explicitStop ? [stop] : [])],
        steps: [
          { type: "dispatch", command: thread.create },
          { type: "advance_clock", duration: "1 millis" },
          { type: "dispatch", command: thread.message },
          { type: "await_run_steerable", threadId: thread.threadId, runId },
          ...(explicitStop
            ? [
                { type: "dispatch" as const, command: stop },
                { type: "await_thread_idle" as const, threadId: thread.threadId },
              ]
            : []),
        ],
      },
      OpenCode2OrchestratorReplayHarness,
    ).pipe(provideDeterministicTestRuntime);
    const projection = result.projections.get(thread.threadId)!;
    assert.deepEqual(
      projection.runs.map((run) => run.status),
      [explicitStop ? "interrupted" : "running"],
    );
    assert.equal(
      projection.harnessTurns.some((turn) => turn.status === "running"),
      !explicitStop,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        NodeCrypto.layerDigest,
      ),
    ),
  ),
);
