import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2RuntimeRequest,
  ProjectId,
  HarnessInstanceId,
  HarnessSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import { assert, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import type * as CodexError from "effect-codex-app-server/errors";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import packageJson from "../../../package.json" with { type: "json" };
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessReplayHarness from "../../../testkit/HarnessReplayHarness.ts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import type * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexAdapterSupport from "./CodexAdapterSupport.ts";

function withCodexReplayChildMetadata(
  client: CodexClient.CodexAppServerClient["Service"],
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  readMetadata: (
    threadId: string,
    method: "thread/read" | "thread/resume",
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError> = (threadId) =>
    Effect.succeed({ thread: { id: threadId }, model: null }),
): CodexClient.CodexAppServerClient["Service"] {
  const childThreadIds = new Set(
    transcript.entries.flatMap((entry) => {
      if (entry.type !== "emit_inbound" || !Predicate.isObject(entry.frame)) return [];
      const params = entry.frame.params;
      if (!Predicate.isObject(params) || !Predicate.isObject(params.item)) return [];
      const item = params.item;
      if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string") {
        return [item.agentThreadId];
      }
      return item.type === "collabAgentToolCall" && Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds.filter(Predicate.isString)
        : [];
    }),
  );
  return {
    ...client,
    raw: {
      ...client.raw,
      request: (method, params) =>
        (method === "thread/read" || method === "thread/resume") &&
        Predicate.isObject(params) &&
        (method === "thread/read" ? params.includeTurns === false : params.excludeTurns === true) &&
        typeof params.threadId === "string" &&
        childThreadIds.has(params.threadId)
          ? readMetadata(params.threadId, method)
          : client.raw.request(method, params),
    },
  };
}

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;

const CODEX_TEST_RUNTIME_POLICY = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

const CODEX_TEST_THREAD_TITLE = "Codex continuation test";

function makeCodexTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: CODEX_TEST_THREAD_TITLE,
    harnessInstanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeHarnessThreadId: input.harnessThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeCodexTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
}): HarnessAdapter.HarnessAdapterTurnInput {
  return {
    appThread: makeCodexTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    harnessTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    harnessThread: input.harnessThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: [],
    },
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  };
}

function makeCodexReplayTurn(input: {
  readonly id: string;
  readonly status: "inProgress" | "completed" | "interrupted" | "failed";
}): Record<string, unknown> {
  const terminal =
    input.status === "completed" || input.status === "interrupted" || input.status === "failed";
  return {
    id: input.id,
    items: [],
    itemsView: "notLoaded",
    status: input.status,
    error: null,
    startedAt: 1782622440,
    completedAt: terminal ? 1782622450 : null,
    durationMs: null,
  };
}

function codexReplayPreamble(input: {
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly prompt: string;
  readonly sentPrompt?: string;
  readonly effort?: string;
  readonly interactionMode?: "plan" | "default";
  readonly turnPolicy?: Pick<
    typeof CodexClient.V2TurnStartParams.Type,
    "approvalPolicy" | "sandboxPolicy"
  >;
}): Array<CodexReplay.CodexAppServerReplayEntry> {
  return [
    {
      type: "expect_outbound",
      label: "initialize",
      frame: {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "X Code", title: "X Code", version: packageJson.version },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "initialize",
      frame: {
        id: 1,
        result: {
          userAgent: "X Code/0.156.1",
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        },
      },
    },
    { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
    {
      type: "expect_outbound",
      label: "thread/start",
      frame: {
        id: 2,
        method: "thread/start",
        params: { config: CodexAdapter.CODEX_THREAD_CONFIG },
      },
    },
    {
      type: "emit_inbound",
      label: "thread/start",
      frame: {
        id: 2,
        result: {
          thread: {
            id: input.nativeThreadId,
            sessionId: input.nativeThreadId,
            projectId: null,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            createdAt: 1782622440,
            updatedAt: 1782622440,
            status: { type: "idle" },
            path: `/tmp/${input.nativeThreadId}.jsonl`,
            cwd: "/workspace",
            cliVersion: "0.144.0",
            source: "vscode",
            threadSource: null,
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          serviceTier: null,
          cwd: "/workspace",
          instructionSources: [],
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          reasoningEffort: "medium",
        },
      },
    },
    {
      type: "expect_outbound",
      label: "turn/start",
      frame: {
        id: 3,
        method: "turn/start",
        params: {
          threadId: input.nativeThreadId,
          input: [{ type: "text", text: input.sentPrompt ?? input.prompt }],
          cwd: "/workspace",
          model: "gpt-5.4",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          ...input.turnPolicy,
          summary: "auto",
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          collaborationMode: {
            mode: input.interactionMode ?? "default",
            settings: {
              model: "gpt-5.4",
              ...(input.effort === undefined ? {} : { reasoning_effort: input.effort }),
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/start",
      frame: {
        id: 3,
        result: { turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }) },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/started",
      frame: {
        method: "turn/started",
        params: {
          threadId: input.nativeThreadId,
          turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }),
        },
      },
    },
  ];
}

/**
 * Every turn/start follows a config/read, and a thread's first turn on a connection names it
 * unless the transcript names it itself. A thread start, resume or fork follows a config/read
 * unless it retries a failed request or the transcript reads config itself. Inserts those
 * exchanges and shifts later client ids.
 */
function withConfigReadBeforeTurnStart(
  entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
  threadName = CODEX_TEST_THREAD_TITLE,
): Array<CodexReplay.CodexAppServerReplayEntry> {
  const result: Array<CodexReplay.CodexAppServerReplayEntry> = [];
  let offset = 0;
  let clientIds = new Map<number, number>();
  let namedThreads = new Set<unknown>();
  let transcriptReads = 0;
  let previousOutbound: { readonly method: string; readonly id: number } | undefined;
  let failedMethod: string | undefined;
  for (const entry of entries) {
    const frame = entry.type === "runtime_exit" ? undefined : entry.frame;
    if (!Predicate.isObject(frame) || typeof frame.id !== "number") {
      result.push(entry);
      continue;
    }
    if (entry.type === "expect_outbound" && typeof frame.method === "string") {
      const params = Predicate.isObject(frame.params) ? frame.params : {};
      if (frame.method === "initialize") {
        offset = 0;
        clientIds = new Map();
        namedThreads = new Set();
      }
      if (frame.method === "thread/name/set") namedThreads.add(params.threadId);
      const exchanges: Array<readonly [string, unknown, unknown]> = [];
      const isThreadRequest =
        frame.method === "thread/start" ||
        frame.method === "thread/resume" ||
        frame.method === "thread/fork";
      if (frame.method === "config/read") transcriptReads += 1;
      else if (isThreadRequest && transcriptReads > 0) transcriptReads -= 1;
      else if (
        isThreadRequest &&
        failedMethod !== frame.method &&
        previousOutbound?.method !== "thread/unarchive"
      ) {
        exchanges.push([
          "config/read",
          { ...(params.cwd === undefined ? {} : { cwd: params.cwd }), includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      if (frame.method === "turn/start") {
        if (!namedThreads.has(params.threadId)) {
          namedThreads.add(params.threadId);
          exchanges.push(["thread/name/set", { threadId: params.threadId, name: threadName }, {}]);
        }
        exchanges.push([
          "config/read",
          { cwd: params.cwd, includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      for (const [method, requestParams, response] of exchanges) {
        const id = frame.id + offset;
        result.push(
          {
            type: "expect_outbound",
            label: method,
            frame: { id, method, params: requestParams },
          },
          { type: "emit_inbound", label: method, frame: { id, result: response } },
        );
        offset += 1;
      }
      previousOutbound = { method: frame.method, id: frame.id };
      failedMethod = undefined;
      clientIds.set(frame.id, frame.id + offset);
      result.push(withReplayRequestId(entry, frame.id + offset));
      continue;
    }
    if (entry.type === "emit_inbound" && frame.id === previousOutbound?.id && "error" in frame) {
      failedMethod = previousOutbound.method;
    }
    const mapped = clientIds.get(frame.id);
    result.push(
      entry.type === "emit_inbound" && frame.method === undefined && mapped !== undefined
        ? withReplayRequestId(entry, mapped)
        : entry,
    );
  }
  return result;
}

function withConfigReads(
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  threadName?: string,
): CodexReplay.CodexAppServerReplayTranscript {
  return { ...transcript, entries: withConfigReadBeforeTurnStart(transcript.entries, threadName) };
}

function makeCodexReplayTranscript(input: {
  readonly scenario: string;
  readonly entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
}): CodexReplay.CodexAppServerReplayTranscript {
  return {
    harness: "codex",
    protocol: "codex.app-server",
    version: "0.144.0",
    scenario: input.scenario,
    entries: input.entries,
  };
}

function withReplayRequestId(
  entry: CodexReplay.CodexAppServerReplayEntry,
  id: number,
): CodexReplay.CodexAppServerReplayEntry {
  return entry.type !== "runtime_exit" && Predicate.isObject(entry.frame)
    ? { ...entry, frame: { ...entry.frame, id } }
    : entry;
}

// The harness notifies after every recorded event or continuation, so a wait
// re-checks exactly when the state it reads changes. Subscribing before the
// first check means a change that lands in between is not lost.
const makeChangeSignal = Effect.gen(function* () {
  const changes = yield* PubSub.unbounded<void>();
  const until = (predicate: () => boolean): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        while (!predicate()) yield* PubSub.take(subscription);
      }),
    );
  return { notify: PubSub.publish(changes, undefined), until };
});

const makeCodexReplayHarness = (
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  onEvent: (event: HarnessAdapter.HarnessAdapterEvent) => Effect.Effect<unknown> = () =>
    Effect.void,
  onRequest: (method: string, params: unknown) => Effect.Effect<void> = () => Effect.void,
  readChildMetadata?: Parameters<typeof withCodexReplayChildMetadata>[2],
  beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
  onUsageLimits?: CodexAdapter.CodexAdapterOptions["onUsageLimits"],
  promptSuggestions: Effect.Effect<boolean> = Effect.succeed(false),
  instructionSnapshot?: HarnessAdapter.HarnessAdapterTurnInput["instructionSnapshot"],
  onNotification: (method: string) => Effect.Effect<void> = () => Effect.void,
  models?: CodexAdapter.CodexAdapterOptions["models"],
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const serverConfig = yield* HarnessReplayHarness.makeReplayServerConfig(
      transcript.scenario,
    ).pipe(Effect.orDie);
    const changes = yield* makeChangeSignal;
    const continuationRequests: Array<HarnessContinuationRequests.HarnessContinuationRequest> = [];
    const commandStopWatchers: Array<PortScanner.AgentCommandStopWatcher> = [];
    const driver = yield* CodexReplay.makeReplayDriver(
      withConfigReads(transcript),
      beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
    );
    const clientFactory: CodexAdapterSupport.CodexAppServerClientFactoryShape = {
      open: (openInput) =>
        Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
          Effect.mapError(
            (cause) =>
              new HarnessAdapter.HarnessAdapterOpenSessionError({
                driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
                harnessSessionId: openInput.harnessSessionId,
                cause,
              }),
          ),
          Effect.flatMap((context) =>
            Effect.service(CodexClient.CodexAppServerClient).pipe(
              Effect.map((client) =>
                withCodexReplayChildMetadata(client, transcript, readChildMetadata),
              ),
              Effect.map(
                (client) =>
                  ({
                    ...client,
                    request: (method, params) =>
                      onRequest(method, params).pipe(
                        Effect.andThen(client.request(method, params)),
                      ),
                    handleServerNotification: (method, handler) =>
                      client.handleServerNotification(method, (payload) =>
                        onNotification(method).pipe(Effect.andThen(handler(payload))),
                      ),
                    raw: {
                      ...client.raw,
                      request: (method, params) =>
                        onRequest(method, params).pipe(
                          Effect.andThen(client.raw.request(method, params)),
                        ),
                    },
                  }) satisfies CodexClient.CodexAppServerClient["Service"],
              ),
              Effect.provide(context),
            ),
          ),
        ),
    };
    const adapter = yield* CodexAdapter.makeCodexAdapter({
      instanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CODEX_SETTINGS,
      environment: {},
      clientFactory,
      sampleUsage: { record: () => Effect.void },
      ...(onUsageLimits ? { onUsageLimits } : {}),
      ...(models ? { models } : {}),
      digest: yield* Digest.Digest,
      fileSystem,
      idAllocator,
      serverConfig,
      continuationRequests: {
        offer: (request) =>
          Effect.sync(() => {
            continuationRequests.push(request);
          }).pipe(Effect.andThen(changes.notify)),
      },
      watchCommandStops: (watcher) =>
        Effect.sync(() => {
          commandStopWatchers.push(watcher);
        }),
    });
    const threadId = ThreadId.make(`thread-${transcript.scenario}`);
    const runtime = yield* adapter.openSession({
      threadId,
      harnessSessionId: HarnessSessionId.make(`harness-session-${transcript.scenario}`),
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      ...(instructionSnapshot === undefined ? {} : { instructionSnapshot }),
      promptSuggestions,
    });
    const harnessThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
    });
    const events: Array<HarnessAdapter.HarnessAdapterEvent> = [];
    const firstTerminal = yield* Deferred.make<void>();
    yield* runtime.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          events.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.terminal"
              ? Deferred.succeed(firstTerminal, undefined)
              : Effect.void,
          ),
          Effect.andThen(changes.notify),
          Effect.andThen(onEvent(event)),
        ),
      ),
      Effect.forkScoped,
    );
    if (runtime.hasPendingBackgroundWork === undefined) {
      return yield* Effect.die("Codex adapter runtime must expose hasPendingBackgroundWork.");
    }
    const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
    const terminalEvents = () =>
      events.filter(
        (event): event is Extract<HarnessAdapter.HarnessAdapterEvent, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      );
    const subagentUpdates = () =>
      events.filter(
        (
          event,
        ): event is Extract<HarnessAdapter.HarnessAdapterEvent, { type: "subagent.updated" }> =>
          event.type === "subagent.updated",
      );
    return {
      runtime,
      harnessThread,
      threadId,
      serverConfig,
      events,
      continuationRequests,
      commandStopWatchers,
      terminalEvents,
      subagentUpdates,
      hasPendingBackgroundWork,
      firstTerminal: Deferred.await(firstTerminal),
      until: changes.until,
      awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
    };
  });

const INTERRUPT_NATIVE_THREAD = "native-codex-interrupt-thread";

const INTERRUPT_NATIVE_TURN = "native-codex-interrupt-turn";

const INTERRUPT_COMMAND_ITEM = "exec-codex-interrupt-command";

const INTERRUPT_COMMAND = "bash -c 'sleep 30; echo SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE'";

const INTERRUPT_PROMPT = "Run a long foreground command and wait until interrupted.";

const interruptCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
  type: "commandExecution",
  id: INTERRUPT_COMMAND_ITEM,
  command: INTERRUPT_COMMAND,
  cwd: "/workspace",
  processId: "57680",
  source: "unifiedExecStartup",
  status,
  commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND }],
  aggregatedOutput: status === "completed" ? "SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE\n" : null,
  exitCode: status === "completed" ? 0 : null,
  durationMs: status === "completed" ? 30_000 : null,
});

const stopOneCommandTranscript = makeCodexReplayTranscript({
  scenario: "codex-stop-one-background-command",
  entries: [
    ...codexReplayPreamble({
      nativeThreadId: INTERRUPT_NATIVE_THREAD,
      nativeTurnId: INTERRUPT_NATIVE_TURN,
      prompt: INTERRUPT_PROMPT,
    }),
    {
      type: "emit_inbound",
      label: "item/started/command",
      frame: {
        method: "item/started",
        params: {
          item: interruptCommandItem("inProgress"),
          threadId: INTERRUPT_NATIVE_THREAD,
          turnId: INTERRUPT_NATIVE_TURN,
          startedAtMs: 1782622440500,
        },
      },
    },
    {
      type: "expect_outbound",
      label: "thread/backgroundTerminals/terminate",
      frame: {
        id: 4,
        method: "thread/backgroundTerminals/terminate",
        params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57680" },
      },
    },
    {
      type: "emit_inbound",
      label: "thread/backgroundTerminals/terminate",
      frame: { id: 4, result: { terminated: true } },
    },
  ],
});

it.effect("routes subscription-sharing subagents through X Code delegation", () =>
  Effect.gen(function* () {
    const build = (subscriptionSharing: boolean) =>
      CodexAdapter.buildCodexTurnStartParams({
        nativeThreadId: "native-delegation",
        codexInput: [{ type: "text", text: "Ask a subagent to review this change." }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        modelSelection: { instanceId: HarnessInstanceId.make("codex"), model: "gpt-5.4" },
        hasXcodeMcp: true,
        subscriptionSharing,
      });

    const sharing = yield* build(true);
    const sharingInstructions = sharing.additionalContext?.["xcode_orchestration_01"]?.value;
    assert.include(sharingInstructions, "Use `delegate_task` for subagents");
    assert.notInclude(sharingInstructions, "spawn_agent");

    const local = yield* build(false);
    assert.include(local.additionalContext?.["xcode_orchestration_01"]?.value, "spawn_agent");
  }),
);

it.effect("derives concrete Codex turn policies from every X Code runtime mode", () =>
  Effect.gen(function* () {
    const build = (
      runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
    ) =>
      CodexAdapter.buildCodexTurnStartParams({
        nativeThreadId: `native-${runtimeMode}`,
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: {
          runtimeMode,
          interactionMode: "default",
          cwd: null,
        },
        modelSelection: {
          instanceId: HarnessInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      });

    const approvalRequired = yield* build("approval-required");
    const autoAcceptEdits = yield* build("auto-accept-edits");
    const auto = yield* build("auto");
    const fullAccess = yield* build("full-access");

    assert.equal(approvalRequired.approvalPolicy, "untrusted");
    assert.equal(approvalRequired.approvalsReviewer, "user");
    assert.equal(approvalRequired.sandboxPolicy?.type, "readOnly");
    assert.equal(autoAcceptEdits.approvalPolicy, "on-request");
    assert.equal(autoAcceptEdits.approvalsReviewer, "user");
    assert.equal(autoAcceptEdits.sandboxPolicy?.type, "workspaceWrite");
    assert.equal(auto.approvalPolicy, "on-request");
    assert.equal(auto.approvalsReviewer, "auto_review");
    assert.equal(auto.sandboxPolicy?.type, "workspaceWrite");
    assert.deepEqual(fullAccess.approvalPolicy, {
      granular: {
        mcp_elicitations: true,
        request_permissions: false,
        rules: false,
        sandbox_approval: false,
        skill_approval: false,
      },
    });
    assert.equal(fullAccess.approvalsReviewer, "user");
    assert.equal(fullAccess.sandboxPolicy?.type, "dangerFullAccess");
  }),
);

it.effect.each(["success", "failure"] as const)(
  "records managed instructions only after Codex accepts turn/start: %s",
  (outcome) =>
    Effect.gen(function* () {
      const instructionSnapshot = {
        configurationHash: "codex-role-v1",
        resourceRevision: "resources-v1",
        memoryEpoch: 0,
        roleInstructions:
          "Review only the assigned parser. Report findings before proposing edits.",
        toolIds: ["report"],
        skillIds: ["parser-review"],
      };
      const preamble = codexReplayPreamble({
        nativeThreadId: "managed-native",
        nativeTurnId: "managed-turn",
        prompt: "Review parser",
      });
      const entries = preamble.map((entry) => {
        if (
          entry.type === "expect_outbound" &&
          Predicate.isObject(entry.frame) &&
          entry.frame.method === "turn/start"
        ) {
          return {
            ...entry,
            frame: {
              ...entry.frame,
              params: {
                ...(Predicate.isObject(entry.frame.params) ? entry.frame.params : {}),
                collaborationMode: {
                  mode: "default",
                  settings: {
                    model: "gpt-5.4",
                    developer_instructions: instructionSnapshot.roleInstructions,
                  },
                },
              },
            },
          };
        }
        return entry;
      });
      const transcript = makeCodexReplayTranscript({
        scenario: `managed-${outcome}`,
        entries:
          outcome === "success"
            ? [
                ...entries,
                {
                  type: "emit_inbound",
                  label: "old-turn-completed",
                  frame: {
                    method: "turn/completed",
                    params: {
                      threadId: "managed-native",
                      turn: makeCodexReplayTurn({ id: "managed-turn", status: "completed" }),
                    },
                  },
                },
              ]
            : [
                ...entries.slice(0, -2),
                {
                  type: "emit_inbound",
                  label: "rejected-start",
                  frame: { id: 3, error: { code: -32602, message: "Rejected" } },
                },
              ],
      });
      const requests: string[] = [];
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            requests.push(method);
          }),
        undefined,
        undefined,
        undefined,
        undefined,
        instructionSnapshot,
      );
      const readApplied = () =>
        harness.runtime.getAppliedInstructions!({ harnessThread: harness.harnessThread });
      assert.isUndefined(yield* readApplied());
      const receipts: Array<
        NonNullable<HarnessAdapter.HarnessAdapterTurnInput["instructionSnapshot"]>
      > = [];
      const turn = {
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          harnessThread: harness.harnessThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("managed-attempt"),
          text: "Review parser",
        }),
        instructionSnapshot,
        onInstructionsApplied: (
          snapshot: NonNullable<HarnessAdapter.HarnessAdapterTurnInput["instructionSnapshot"]>,
        ) =>
          Effect.sync(() => {
            receipts.push(snapshot);
          }),
      };
      const result = yield* harness.runtime.startTurn(turn).pipe(Effect.result);
      assert.equal(result._tag, outcome === "success" ? "Success" : "Failure");
      const applied = yield* readApplied();
      assert.deepEqual(applied, outcome === "success" ? instructionSnapshot : undefined);
      if (applied !== undefined) {
        assert.isTrue(Object.isFrozen(applied));
        assert.isTrue(Object.isFrozen(applied.toolIds));
      }
      const changed = yield* harness.runtime
        .startTurn({
          ...turn,
          instructionSnapshot: { ...instructionSnapshot, resourceRevision: "resources-v2" },
        })
        .pipe(Effect.result);
      assert.equal(changed._tag, "Failure");
      assert.equal(requests.filter((method) => method === "turn/start").length, 1);
      if (outcome === "success") yield* harness.firstTerminal;
      assert.deepEqual(receipts, outcome === "success" ? [instructionSnapshot] : []);
      assert.deepEqual(yield* readApplied(), applied);
      assert.deepEqual(CodexAdapterSupport.CodexHarnessCapabilities.instructionDelivery, {
        mode: "session",
        supportsSessionReplacement: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          McpHarnessSessions.layer,
          ServerSettings.layerTest(),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
);

it.effect.each([
  { serverName: "xcode", asked: true, expected: { own: true } },
  { serverName: "xcode-direct", asked: true, expected: { own: true } },
  // A server X Code did not register, or a request X Code did not make: named as ever.
  { serverName: "deploys", asked: true, expected: { own: false } },
  { serverName: "xcode", asked: false, expected: { own: false } },
] as const)(
  "shows an approval from $serverName (asked by X Code: $asked) as X Code's own: $expected.own",
  ({ serverName, asked, expected }) =>
    Effect.gen(function* () {
      const nativeThreadId = "own-approval-thread";
      const nativeTurnId = "own-approval-turn";
      const prompt = "Open a pull request.";
      const message = "Push tools and run this repository's hook file .husky/pre-push?";
      const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
      const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `own-approval-${serverName}-${asked}`,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt,
              turnPolicy: {
                approvalPolicy: "on-request",
                sandboxPolicy: { type: "workspaceWrite" },
              },
            }),
            {
              type: "emit_inbound",
              frame: {
                id: 0,
                method: "mcpServer/elicitation/request",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  serverName,
                  mode: "form",
                  message,
                  requestedSchema: { type: "object", properties: {} },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { id: 0, result: { action: "accept", content: {} } },
            },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? Queue.offer(pending, event.runtimeRequest)
            : Effect.void,
      );
      const sessions = yield* McpHarnessSessions.McpHarnessSessions;
      const ownAsked = asked
        ? yield* sessions.recordApprovalRequest(harness.threadId, { message, pushHooks })
        : undefined;
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        harnessThread: harness.harnessThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("own-approval-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "auto-accept-edits" },
      });
      const request = yield* Queue.take(pending);
      const card = harness.events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
      );
      const item = card?.type === "turn_item.updated" ? card.turnItem : undefined;
      assert.deepInclude(item, { prompt: message });
      if (expected.own) {
        assert.deepInclude(item, { pushHooks });
        assert.notProperty(item, "appName");
      } else {
        assert.deepInclude(item, { appName: serverName });
        assert.notProperty(item, "pushHooks");
      }
      if (ownAsked !== undefined) {
        assert.notProperty(
          yield* sessions.findApprovalRequest(harness.threadId, message),
          "approved",
        );
      }
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.id,
        decision: "accept",
      });
      yield* harness.firstTerminal;
      // What the person answered in the app stays with the request X Code made, and with
      // no other: a request under X Code's server name that X Code did not make gets none.
      if (ownAsked !== undefined) {
        const kept = yield* sessions.takeApprovalRequest(harness.threadId, ownAsked);
        if (expected.own) assert.deepInclude(kept, { approved: true });
        else assert.notProperty(kept, "approved");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          McpHarnessSessions.layer,
          ServerSettings.layerTest(),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
);

it.effect.each(["current", "stale", "rejected"] as const)(
  "adds both session MCP servers, gives stdio servers the thread id, and acknowledges only successful current config (%s)",
  (delivery) =>
    Effect.gen(function* () {
      const scenario = "launch-mcp-servers";
      const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
      const config = {
        catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/codex",
        nativeRuntimeId: "native-codex-runtime",
        environmentId: EnvironmentId.make("environment-codex-mcp"),
        threadId: ThreadId.make(`thread-${scenario}`),
        harnessSessionId: `harness-session-${scenario}`,
        harnessInstanceId: HarnessInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-codex-token",
        browserToolsAvailable: true,
      };
      yield* mcpSessions.set(config);
      const requests: Array<unknown> = [];
      const preamble = codexReplayPreamble({
        nativeThreadId: "launch-mcp-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      });
      const result = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: (
            [
              ...preamble.slice(0, 3),
              {
                type: "expect_outbound",
                label: "config/read",
                frame: { id: 2, method: "config/read", params: { includeLayers: false } },
              },
              {
                type: "emit_inbound",
                label: "config/read",
                frame: {
                  id: 2,
                  result: {
                    config: {
                      mcp_servers: {
                        envprobe: { command: "python3", env: { FOO: "bar" } },
                        remote: { url: "https://example.com/mcp" },
                        "dotted.name": { command: "node" },
                      },
                    },
                    origins: {},
                  },
                },
              },
              ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
            ] satisfies ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>
          ).map((entry): CodexReplay.CodexAppServerReplayEntry =>
            delivery === "rejected" &&
            entry.type === "emit_inbound" &&
            entry.label === "thread/start"
              ? {
                  ...entry,
                  frame: { id: 3, error: { code: -32602, message: "native config rejected" } },
                }
              : entry,
          ),
        }),
        () => Effect.void,
        (method, params) =>
          Effect.gen(function* () {
            if (method !== "thread/start") return;
            requests.push(params);
            assert.isUndefined(yield* mcpSessions.readCatalogEndpointReceipt(config.threadId));
            if (delivery === "stale") {
              yield* mcpSessions.set({ ...config, nativeRuntimeId: "replacement-runtime" });
            }
          }),
      ).pipe(Effect.exit);
      assert.equal(Exit.isSuccess(result), delivery !== "rejected");
      assert.deepEqual(
        yield* mcpSessions.readCatalogEndpointReceipt(config.threadId),
        delivery === "current" ? config : undefined,
      );
      assert.deepEqual(requests, [
        {
          cwd: "/workspace",
          model: "gpt-5.4",
          threadSource: "user",
          config: {
            "tools.update_plan.enabled": true,
            mcp_optional_startup_grace_ms: 10_000,
            "features.concurrent_reasoning_summaries": true,
            "shell_environment_policy.set.XCODEAPP_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.envprobe.env.XCODEAPP_MCP_SERVER": "1",
            "mcp_servers.envprobe.env.XCODEAPP_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.xcode_catalog": {
              url: config.catalogEndpoint,
              tool_timeout_sec: 3_900,
              http_headers: { Authorization: "Bearer secret-codex-token" },
            },
            "mcp_servers.xcode": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: { Authorization: "Bearer secret-codex-token" },
              disabled_tools: ["xcode_thread_wait", "delegate_task"],
            },
            "mcp_servers.xcode-direct": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: {
                Authorization: "Bearer secret-codex-token",
                "xcode-direct-tools": "1",
              },
              enabled_tools: ["xcode_thread_wait", "delegate_task"],
              omit_tools_from: ["code_mode", "deferred"],
            },
          },
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          McpHarnessSessions.layer,
          ServerSettings.layerTest(),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
);

it.effect("names the native thread after the X Code title and retries a failed rename", () =>
  Effect.gen(function* () {
    const nativeThreadId = "thread-name-thread";
    const nameSet = (
      id: number,
      name: string,
      response: "result" | "error",
    ): Array<CodexReplay.CodexAppServerReplayEntry> => [
      {
        type: "expect_outbound",
        label: "thread/name/set",
        frame: { id, method: "thread/name/set", params: { threadId: nativeThreadId, name } },
      },
      {
        type: "emit_inbound",
        label: "thread/name/set",
        frame:
          response === "result"
            ? { id, result: {} }
            : { id, error: { code: -32601, message: "Method not found" } },
      },
    ];
    const turn = (
      id: number,
      nativeTurnId: string,
    ): Array<CodexReplay.CodexAppServerReplayEntry> => {
      const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
      return [
        withReplayRequestId(entries[5]!, id),
        withReplayRequestId(entries[6]!, id),
        {
          type: "emit_inbound",
          label: "turn/completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        },
      ];
    };
    const names: Array<unknown> = [];
    const harness = yield* makeCodexReplayHarness(
      makeCodexReplayTranscript({
        scenario: "codex-thread-name",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "unused",
            prompt: "work",
          }).slice(0, 5),
          ...nameSet(3, CODEX_TEST_THREAD_TITLE, "error"),
          ...turn(4, "thread-name-turn-1"),
          ...nameSet(5, CODEX_TEST_THREAD_TITLE, "result"),
          ...turn(6, "thread-name-turn-2"),
          ...turn(7, "thread-name-turn-3"),
          ...nameSet(8, "Renamed", "result"),
        ],
      }),
      () => Effect.void,
      (method, params) =>
        Effect.sync(() => {
          if (method === "thread/name/set") names.push(params);
        }),
    );
    const now = yield* DateTime.now;
    for (const ordinal of [1, 2, 3]) {
      yield* harness.runtime.startTurn({
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          harnessThread: harness.harnessThread,
          now,
          attemptId: RunAttemptId.make(`thread-name-${ordinal}`),
          text: "work",
        }),
        runOrdinal: ordinal,
        harnessTurnOrdinal: ordinal,
      });
      yield* harness.awaitTerminal(ordinal);
    }
    const applyThreadTitle = harness.runtime.applyThreadTitle;
    assert.isDefined(applyThreadTitle);
    for (const title of ["Renamed", "Renamed"]) {
      yield* applyThreadTitle({ harnessThread: harness.harnessThread, title });
    }

    assert.deepEqual(names, [
      { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
      { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
      { threadId: nativeThreadId, name: "Renamed" },
    ]);
    assert.deepEqual(
      harness.terminalEvents().map((event) => event.status),
      ["completed", "completed", "completed"],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        McpHarnessSessions.layer,
        ServerSettings.layerTest(),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect(
  "resumes a provider thread with catalog MCP config without requesting or decoding its history",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-resume-metadata";
        const nativeThreadId = `native-${scenario}-thread`;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused-turn",
          prompt: "unused-prompt",
        }).slice(0, 5);
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...preamble,
            {
              type: "expect_outbound",
              label: "thread/resume",
              frame: {
                id: 3,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CodexAdapter.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/resume",
              frame: { id: 3, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const sessions = yield* McpHarnessSessions.McpHarnessSessions;
        const config = {
          environmentId: EnvironmentId.make("environment-codex-resume-catalog"),
          threadId: harness.threadId,
          harnessSessionId: "mcp-codex-resume-catalog",
          harnessInstanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
          nativeRuntimeId: "native-codex-resume-runtime",
          endpoint: "http://127.0.0.1:43123/mcp",
          catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/resume",
          authorizationHeader: "Bearer resume-secret",
          browserToolsAvailable: false,
        };
        yield* sessions.set(config);
        assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(config.threadId));
        const resumed = yield* harness.runtime.resumeThread({
          harnessThread: harness.harnessThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });

        assert.strictEqual(yield* sessions.readCatalogEndpointReceipt(config.threadId), config);
        assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
        assert.equal(resumed.status, "idle");
        assert.equal(DateTime.toEpochMillis(resumed.updatedAt), 1782622450000);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
            McpHarnessSessions.layer,
            ServerSettings.layerTest(),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
);

it.effect("stops one background command by its item id without interrupting the turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(stopOneCommandTranscript);
      const now = yield* DateTime.now;
      const stopBackgroundTask = harness.runtime.stopBackgroundTask;
      if (stopBackgroundTask === undefined) {
        throw new Error("Codex adapter runtime must expose stopBackgroundTask.");
      }
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          harnessThread: harness.harnessThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-stop-one-command"),
          text: INTERRUPT_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "running",
        ),
      );

      assert.isFalse(
        yield* stopBackgroundTask({
          harnessThread: harness.harnessThread,
          taskId: "exec-not-running",
        }),
      );
      assert.isTrue(
        yield* stopBackgroundTask({
          harnessThread: harness.harnessThread,
          taskId: INTERRUPT_COMMAND_ITEM,
        }),
      );
      assert.lengthOf(harness.terminalEvents(), 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          McpHarnessSessions.layer,
          ServerSettings.layerTest(),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  ),
);
