// oxlint-disable effecttsgo/node-builtin-import -- the fake Claude process writes real files and streams.
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import type {
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  OrchestrationV2HarnessThread,
  ProjectId,
  HarnessInstanceId,
  HarnessSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as McpHarnessSession from "@xcode/harness-core/server/mcpSession";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import { type ClaudeModelCatalog } from "../../harness/ClaudeModelCatalog.ts";
import * as HarnessEventLoggers from "@xcode/harness-core/server/HarnessEventLoggers";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import type * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const CLAUDE_TEST_MODEL_SELECTION = {
  instanceId: HarnessInstanceId.make(ClaudeAdapter.CLAUDE_HARNESS),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
} satisfies ModelSelection;

const CLAUDE_TEST_RUNTIME_POLICY = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

function makeClaudeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly now: DateTime.Utc;
  readonly title?: string;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: input.title ?? "Claude attachment test",
    harnessInstanceId: HarnessInstanceId.make(ClaudeAdapter.CLAUDE_HARNESS),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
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

function makeClaudeTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly harnessThread: OrchestrationV2HarnessThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
  readonly attachments: HarnessAdapter.HarnessAdapterTurnInput["message"]["attachments"];
  readonly harnessTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly messageCreatedBy?: HarnessAdapter.HarnessAdapterTurnInput["message"]["createdBy"];
  readonly messageCreationSource?: HarnessAdapter.HarnessAdapterTurnInput["message"]["creationSource"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: HarnessAdapter.HarnessAdapterRuntimePolicy;
}): HarnessAdapter.HarnessAdapterTurnInput {
  return {
    appThread: makeClaudeTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    harnessTurnOrdinal: input.harnessTurnOrdinal ?? 1,
    ...(input.nativeThreadHasTurns === undefined
      ? {}
      : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    harnessThread: input.harnessThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: input.attachments,
    },
    modelSelection: input.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: input.runtimePolicy ?? CLAUDE_TEST_RUNTIME_POLICY,
  };
}

function makeFakeClaudeCli(
  answerSetServers = true,
  registration?: {
    readonly added: string[];
    readonly removed: string[];
    readonly errors: Record<string, string>;
  },
) {
  const spawns: Array<SpawnOptions> = [];
  const controlRequests: Array<object> = [];
  const stdins: Array<NodeStream.PassThrough> = [];
  const outputs: Array<NodeStream.PassThrough> = [];
  const exits: Array<() => void> = [];
  const spawn = (options: SpawnOptions): SpawnedProcess => {
    spawns.push(options);
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    stdins.push(stdin);
    outputs.push(stdout);
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      stdin,
      stdout,
      killed: false,
      exitCode: null as number | null,
      kill: () => {
        stdout.end();
        child.emit("exit", null, "SIGTERM");
        return true;
      },
    });
    exits.push(() => {
      stdout.end();
      child.emit("exit", 0, null);
    });
    let pending = "";
    stdin.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (frame.type !== "control_request") continue;
        controlRequests.push(frame.request);
        const setServers = frame.request.subtype === "mcp_set_servers";
        if (setServers && !answerSetServers) continue;
        const response = {
          subtype: "success",
          request_id: frame.request_id,
          response: setServers ? (registration ?? { added: [], removed: [], errors: {} }) : {},
        };
        stdout.write(`${JSON.stringify({ type: "control_response", response })}\n`);
      }
    });
    stdin.on("end", () => {
      stdout.end();
      child.emit("exit", 0, null);
    });
    return child;
  };
  const closed = () => stdins.length > 0 && stdins.every((stdin) => stdin.writableEnded);
  return { spawn, spawns, controlRequests, closed, outputs, exits };
}

const XCODEAPP_MCP_SERVERS = {
  xcode: {
    type: "http",
    url: "http://127.0.0.1:43123/mcp",
    headers: {
      Authorization: "Bearer secret-claude-token",
    },
    timeout: ClaudeAdapter.CLAUDE_XCODEAPP_MCP_TOOL_TIMEOUT_MS,
  },
} as const;

const mcpSessionFor = (
  threadId: ThreadId,
  authorizationHeader = "Bearer secret-claude-token",
): McpHarnessSession.McpHarnessSessionConfig => ({
  environmentId: EnvironmentId.make(`environment-${threadId}`),
  threadId,
  harnessSessionId: `mcp-session-${threadId}`,
  harnessInstanceId: HarnessInstanceId.make("claudeAgent"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader,
  browserToolsAvailable: true,
});

const startTurnWithLaunchArgs = Effect.fnUntraced(function* (
  launchArgs: string,
  cwd: string,
  disabledSkills: ReadonlyArray<string> = [],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const opened: Array<ClaudeAdapter.ClaudeAgentSdkQueryOptions> = [];
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs },
    environment: {},
    attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-claude-append-" }),
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    queryRunner: {
      allocateSessionId: Effect.succeed("native-thread-claude-append-file"),
      open: (input) =>
        Effect.sync(() => {
          opened.push(input.options);
          return {
            messages: Stream.never,
            offer: () => Effect.void,
            setModel: () => Effect.void,
            applyFlagSettings: () => Effect.void,
            setPermissionMode: () => Effect.void,
            renameSession: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            hasListeningServer: Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Effect.void,
            close: Effect.void,
          };
        }),
      forkSession: () => Effect.die("unused"),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
    },
  });
  const runtimePolicy = HarnessAdapter.HarnessAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd,
  });
  const threadId = ThreadId.make("thread-claude-append-file");
  if (disabledSkills.length > 0) {
    yield* (yield* McpHarnessSessions.McpHarnessSessions).set({
      environmentId: EnvironmentId.make("environment-claude-append-file"),
      threadId,
      harnessSessionId: "mcp-session-claude-append-file",
      harnessInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-claude-token",
      browserToolsAvailable: true,
      tools: { servers: [], disabledSkills, fingerprint: "a" },
    });
  }
  const runtime = yield* adapter.openSession({
    threadId,
    harnessSessionId: HarnessSessionId.make("harness-session-claude-append-file"),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy,
  });
  const harnessThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy,
  });
  const exit = yield* runtime
    .startTurn(
      makeClaudeTestTurnInput({
        threadId,
        harnessThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-claude-append-file"),
        text: "What is the sentinel?",
        attachments: [],
        runtimePolicy,
      }),
    )
    .pipe(Effect.exit);
  return { exit, opened };
});

const appendSystemPrompt = (options: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined) =>
  (options?.systemPrompt as { readonly append?: string } | undefined)?.append;

const xcodeMcpServer = {
  type: "http" as const,
  url: "http://127.0.0.1:43123/mcp",
  headers: { Authorization: "Bearer dummy-mcp-credential" },
};

const openWith = (
  cli: ReturnType<typeof makeFakeClaudeCli>,
  catalog?: { readonly onAcknowledged: Effect.Effect<void> },
  native?: HarnessEventLoggers.EventNdjsonLogger,
) =>
  Effect.gen(function* () {
    const runner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner;
    return yield* runner.open({
      ...(catalog === undefined ? {} : { onCatalogEndpointAcknowledged: catalog.onAcknowledged }),
      threadId: ThreadId.make("thread-claude-mcp-channel"),
      harnessSessionId: HarnessSessionId.make("harness-session-claude-mcp-channel"),
      options: {
        ...ClaudeAdapter.makeClaudeQueryOptions({
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          nativeThreadId: "native-thread-claude-mcp-channel",
          title: "Existing X Code title",
          resume: false,
          cwd: null,
          environment: { PATH: "/usr/bin" },
          mcpServers: {
            xcode: xcodeMcpServer,
            ...(catalog === undefined
              ? {}
              : {
                  xcode_catalog: {
                    ...xcodeMcpServer,
                    url: `${xcodeMcpServer.url}/catalog/claude`,
                  },
                }),
          },
        }),
        pathToClaudeCodeExecutable: "/opt/claude/cli.js",
        spawnClaudeCodeProcess: cli.spawn,
      },
    });
  }).pipe(
    Effect.provide(ClaudeAdapter.layerQueryRunner.pipe(Layer.provide(PortScanner.layerTest))),
    Effect.provideService(HarnessEventLoggers.HarnessEventLoggers, {
      ...HarnessEventLoggers.NoOpHarnessEventLoggers,
      native,
    }),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const WAKE_NATIVE_SESSION = "native-thread-claude-wake";

const WAKE_TASK_ID = "bdqirlcyw";

function claudeSdkFrame(frame: unknown): SDKMessage {
  if (
    typeof frame !== "object" ||
    frame === null ||
    typeof Reflect.get(frame, "type") !== "string"
  ) {
    throw new Error("Frame is not a Claude Agent SDK message.");
  }
  return frame as SDKMessage;
}

const makeResultFrame = (input: {
  readonly uuid: string;
  readonly result: string;
  readonly numTurns?: number;
  readonly origin?: { readonly kind: "task-notification" };
  readonly subtype?: string;
  readonly isError?: boolean;
  readonly errors?: ReadonlyArray<string>;
  readonly apiErrorStatus?: number;
  // null omits the field, as the CLI does on a zero-turn result.
  readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
  readonly usage?: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_creation_input_tokens: number;
    readonly cache_read_input_tokens: number;
  };
  readonly modelUsage?: SDKResultMessage["modelUsage"];
}) =>
  claudeSdkFrame({
    type: "result",
    subtype: input.subtype ?? "success",
    duration_ms: 10,
    duration_api_ms: 10,
    is_error: input.isError ?? false,
    num_turns: input.numTurns ?? 1,
    result: input.result,
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage: input.usage ?? {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: input.modelUsage ?? {},
    permission_denials: [],
    uuid: input.uuid,
    session_id: WAKE_NATIVE_SESSION,
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    ...(input.errors === undefined ? {} : { errors: input.errors }),
    ...(input.apiErrorStatus === undefined ? {} : { api_error_status: input.apiErrorStatus }),
    ...(input.terminalReason === null
      ? {}
      : { terminal_reason: input.terminalReason ?? "completed" }),
  });

// Harnesses notify after every recorded event, continuation, or prompt, so a
// wait re-checks exactly when the state it reads changes. Subscribing before
// the first check means a change that lands in between is not lost.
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

const makeWakeHarnessWithOptions = (options?: {
  readonly instructionSnapshot?: HarnessAdapter.HarnessAdapterTurnInput["instructionSnapshot"];
  readonly offerFailure?: boolean;
  readonly close?: (sdkMessages: Queue.Queue<SDKMessage>) => Effect.Effect<void>;
  readonly interrupt?: Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
  readonly setPermissionMode?: ClaudeAdapter.ClaudeAgentSdkQuerySession["setPermissionMode"];
  readonly setModel?: (
    model: string,
    offerAndWait: (message: SDKMessage) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly renameSession?: ClaudeAdapter.ClaudeAgentSdkQuerySession["renameSession"];
  readonly applyFlagSettings?: ClaudeAdapter.ClaudeAgentSdkQuerySession["applyFlagSettings"];
  readonly stopTask?: (
    taskId: string,
  ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
  readonly backgroundTasks?: (
    toolUseId: string,
  ) => Effect.Effect<boolean, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
  readonly mcp?: Pick<
    ClaudeAdapter.ClaudeAgentSdkQuerySession,
    "mcpServerStatus" | "readMcpResource" | "callMcpTool"
  > &
    Partial<Pick<ClaudeAdapter.ClaudeAgentSdkQuerySession, "listPermissionRules">>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
  readonly subagentLaunchToolUseId?: string;
  readonly subagentModel?: string;
  readonly nativeSessionId?: string;
  readonly settings?: ClaudeSettings;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly freshQueueOnReopen?: boolean;
  readonly nativeQueryOpen?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["open"];
  readonly forkSession?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["forkSession"];
  readonly allocateSessionId?: Effect.Effect<string>;
  readonly offer?: (message: SDKUserMessage) => Effect.Effect<void>;
  readonly promptSuggestions?: boolean;
  readonly routeModelCatalog?: ClaudeAdapter.ClaudeAdapterOptions["routeModelCatalog"];
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "xcode-claude-v2-wake-",
    });
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const processQueues: Array<Queue.Queue<SDKMessage>> = [];
    const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
    const offerAndWait = Effect.fnUntraced(function* (
      message: SDKMessage,
      offered?: Deferred.Deferred<void>,
    ) {
      const processed = yield* Deferred.make<void>();
      processedMessages.set(message, processed);
      yield* Queue.offer(processQueues.at(-1) ?? sdkMessages, message);
      if (offered !== undefined) yield* Deferred.succeed(offered, undefined);
      yield* Deferred.await(processed);
    });
    const changes = yield* makeChangeSignal;
    const offeredMessages: Array<SDKUserMessage> = [];
    const permissionModeChanges: Array<string> = [];
    const renameCalls: Array<string> = [];
    const liveSelectionChanges: Array<unknown> = [];
    const continuationRequests: Array<HarnessContinuationRequests.HarnessContinuationRequest> = [];
    const continuationReceipts =
      yield* Queue.unbounded<HarnessContinuationRequests.HarnessContinuationRequest>();
    const terminalReceipts =
      yield* Queue.unbounded<
        Extract<HarnessAdapter.HarnessAdapterEvent, { type: "turn.terminal" }>
      >();
    const subagentReceipts =
      yield* Queue.unbounded<
        Extract<HarnessAdapter.HarnessAdapterEvent, { type: "subagent.updated" }>
      >();
    const systemNoticeReceipts =
      yield* Queue.unbounded<
        Extract<HarnessAdapter.HarnessAdapterEvent, { type: "turn_item.updated" }>
      >();
    const runtimeRequestReceipts =
      yield* Queue.unbounded<
        Extract<HarnessAdapter.HarnessAdapterEvent, { type: "runtime_request.updated" }>
      >();
    const planReceipts =
      yield* Queue.unbounded<
        Extract<HarnessAdapter.HarnessAdapterEvent, { type: "plan.updated" }>
      >();
    const harnessThreadReceipts =
      yield* Queue.unbounded<
        Extract<HarnessAdapter.HarnessAdapterEvent, { type: "harness_thread.updated" }>
      >();
    let openedOptions: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
    let openedQuery: ClaudeAdapter.ClaudeAgentSdkQueryOpenInput | undefined;
    const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
      instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      settings: options?.settings ?? DEFAULT_CLAUDE_SETTINGS,
      ...(options?.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
      environment: options?.environment ?? {},
      attachmentsDir,
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator,
      ...(options?.onSessionInit ? { onSessionInit: options.onSessionInit } : {}),
      ...(options?.routeModelCatalog ? { routeModelCatalog: options.routeModelCatalog } : {}),
      continuationRequests: {
        offer: (request) =>
          Effect.sync(() => {
            continuationRequests.push(request);
          }).pipe(
            Effect.andThen(Queue.offer(continuationReceipts, request)),
            Effect.andThen(changes.notify),
          ),
      },
      queryRunner: {
        allocateSessionId:
          options?.allocateSessionId ??
          Effect.succeed(options?.nativeSessionId ?? WAKE_NATIVE_SESSION),
        open: (input) =>
          Effect.gen(function* () {
            openedOptions = input.options;
            openedQuery = input;
            if (options?.nativeQueryOpen !== undefined)
              return yield* options.nativeQueryOpen(input);
            const processMessages =
              options?.freshQueueOnReopen === true && processQueues.length > 0
                ? yield* Queue.unbounded<SDKMessage>()
                : sdkMessages;
            const messages = Stream.fromQueue(processMessages).pipe(
              Stream.flatMap((message) =>
                Stream.make(message).pipe(
                  Stream.concat(
                    Stream.fromEffect(
                      Effect.suspend(() => {
                        const processed = processedMessages.get(message);
                        return processed === undefined
                          ? Effect.void
                          : Deferred.succeed(processed, undefined);
                      }),
                    ).pipe(Stream.drain),
                  ),
                ),
              ),
            );
            if (options?.freshQueueOnReopen === true && processQueues.length > 0) {
              processQueues.push(processMessages);
              return {
                messages,
                offer: (message: SDKUserMessage) =>
                  Effect.sync(() => {
                    offeredMessages.push(message);
                  }).pipe(Effect.andThen(changes.notify)),
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: (mode) =>
                  Effect.sync(() => {
                    permissionModeChanges.push(mode);
                  }).pipe(Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void)),
                renameSession: (title) =>
                  Effect.sync(() => {
                    renameCalls.push(title);
                  }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                hasListeningServer: Effect.succeed(false),
                mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                stopTask: options?.stopTask ?? (() => Effect.void),
                interrupt: Effect.void,
                close: Queue.shutdown(processMessages),
              };
            }
            processQueues.push(sdkMessages);
            return {
              messages,
              offer: (message) =>
                options?.offerFailure === true
                  ? Effect.fail(
                      new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                        method: "offer",
                        cause: new Error("Rejected prompt"),
                      }),
                    )
                  : Effect.sync(() => {
                      offeredMessages.push(message);
                    }).pipe(
                      Effect.andThen(changes.notify),
                      Effect.andThen(options?.offer?.(message) ?? Effect.void),
                    ),
              setModel: (model) =>
                Effect.sync(() => {
                  liveSelectionChanges.push({ model });
                }).pipe(
                  Effect.andThen(() => options?.setModel?.(model, offerAndWait) ?? Effect.void),
                ),
              applyFlagSettings: (settings) =>
                Effect.sync(() => {
                  liveSelectionChanges.push(settings);
                }).pipe(
                  Effect.andThen(() => options?.applyFlagSettings?.(settings) ?? Effect.void),
                ),
              setPermissionMode: (mode) =>
                Effect.sync(() => {
                  permissionModeChanges.push(mode);
                }).pipe(Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void)),
              renameSession: (title) =>
                Effect.sync(() => {
                  renameCalls.push(title);
                }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
              backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
              hasListeningServer: Effect.succeed(false),
              mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
              readMcpResource:
                options?.mcp?.readMcpResource ?? (() => Effect.die("unexpected MCP resource read")),
              callMcpTool:
                options?.mcp?.callMcpTool ?? (() => Effect.die("unexpected MCP tool call")),
              mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
              mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
              reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
              listPermissionRules: options?.mcp?.listPermissionRules ?? Effect.succeed([]),
              stopTask: options?.stopTask ?? (() => Effect.void),
              interrupt: options?.interrupt ?? Effect.void,
              close: options?.close?.(sdkMessages) ?? Effect.void,
            };
          }),
        forkSession: options?.forkSession ?? (() => Effect.die("unused forkSession")),
        subagentLaunchToolUseId: () => Effect.succeed(options?.subagentLaunchToolUseId ?? null),
        subagentModel: () => Effect.succeed(options?.subagentModel ?? null),
        assertComplete: Effect.void,
      },
    });
    const threadId = ThreadId.make("thread-claude-wake");
    const runtime = yield* adapter.openSession({
      threadId,
      harnessSessionId: HarnessSessionId.make("harness-session-claude-wake"),
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      ...(options?.instructionSnapshot === undefined
        ? {}
        : { instructionSnapshot: options.instructionSnapshot }),
      promptSuggestions: Effect.succeed(options?.promptSuggestions === true),
    });
    const harnessThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
    });
    const events: Array<HarnessAdapter.HarnessAdapterEvent> = [];
    yield* runtime.events.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          events.push(event);
          if (event.type === "subagent.updated") {
            yield* Queue.offer(subagentReceipts, event);
          }
          if (event.type === "turn.terminal") {
            yield* Queue.offer(terminalReceipts, event);
          }
          if (event.type === "runtime_request.updated") {
            yield* Queue.offer(runtimeRequestReceipts, event);
          }
          if (event.type === "plan.updated") {
            yield* Queue.offer(planReceipts, event);
          }
          if (event.type === "harness_thread.updated") {
            yield* Queue.offer(harnessThreadReceipts, event);
          }
          if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
            yield* Queue.offer(systemNoticeReceipts, event);
          }
          yield* changes.notify;
        }),
      ),
      Effect.forkScoped,
    );
    if (runtime.hasPendingBackgroundWork === undefined) {
      throw new Error("Claude adapter runtime must expose hasPendingBackgroundWork.");
    }
    const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
    const terminalEvents = () =>
      events.filter(
        (event): event is Extract<HarnessAdapter.HarnessAdapterEvent, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      );
    return {
      adapter,
      attachmentsDir,
      runtime,
      harnessThread,
      threadId,
      sdkMessages,
      processQueues,
      offerAndWait,
      offeredMessages,
      promptUuid: (index: number) => {
        const uuid = offeredMessages[index]?.uuid;
        if (uuid === undefined) throw new Error(`No prompt offered at index ${index}.`);
        return uuid;
      },
      permissionModeChanges,
      renameCalls,
      liveSelectionChanges,
      continuationRequests,
      continuationReceipts,
      events,
      terminalReceipts,
      subagentReceipts,
      systemNoticeReceipts,
      runtimeRequestReceipts,
      planReceipts,
      harnessThreadReceipts,
      getOpenedOptions: () => openedOptions,
      getOpenedQuery: () => openedQuery,
      terminalEvents,
      hasPendingBackgroundWork,
      until: changes.until,
      awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
      awaitContinuation: (count: number) =>
        changes.until(() => continuationRequests.length >= count),
    };
  });

const makeWakeHarness = makeWakeHarnessWithOptions();

it("pre-approves only read-only xcode tools in a read-only sandbox", () => {
  const threadId = ThreadId.make("thread-claude-mcp-read-only");
  const mcpSession = mcpSessionFor(threadId);
  const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
    mcpSession,
    readOnlySandbox: true,
    allowedTools: [...ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS],
  });

  assert.deepEqual(overrides, {
    allowedTools: [
      ...ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      ...ClaudeAdapter.CLAUDE_READ_ONLY_XCODEAPP_MCP_ALLOWED_TOOLS,
    ],
    mcpServers: XCODEAPP_MCP_SERVERS,
  });
  assert.isFalse(overrides.allowedTools?.includes(ClaudeAdapter.CLAUDE_XCODEAPP_MCP_TOOL_WILDCARD));
});

it("adds the user's servers and skill switches next to xcode, and reopens when they change", () => {
  const threadId = ThreadId.make("thread-claude-user-tools");
  const mcpSession: McpHarnessSession.McpHarnessSessionConfig = {
    ...mcpSessionFor(threadId),
    tools: {
      servers: [
        {
          name: "supabase",
          transport: {
            type: "stdio",
            command: "npx",
            args: ["-y", "@supabase/mcp-server-supabase"],
            env: [{ name: "SUPABASE_ACCESS_TOKEN", value: "token", sensitive: true }],
          },
        },
        {
          name: "gmail",
          transport: {
            type: "http",
            url: "https://gmailmcp.googleapis.com/mcp/v1",
            headers: [],
            oauth: {
              clientId: "client-id",
              clientSecret: { value: "client-secret", sensitive: true },
            },
          },
        },
      ],
      disabledSkills: ["grill-me"],
      fingerprint: "a",
    },
  };
  const queryPolicy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
    HarnessAdapter.HarnessAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/workspace",
    }),
  );
  const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
    mcpSession,
    readOnlySandbox: false,
  });
  // A client the user registered with Google, which offers no self-registration. The SDK's
  // config type has no `oauth` yet, so the expected server is not checked against it.
  const gmail = {
    type: "http" as const,
    url: "https://gmailmcp.googleapis.com/mcp/v1",
    headers: {},
    oauth: { clientId: "client-id", clientSecret: "client-secret" },
  };
  assert.deepEqual(overrides, {
    // Its tools go through the session's approval like any other tool.
    allowedTools: [ClaudeAdapter.CLAUDE_XCODEAPP_MCP_TOOL_WILDCARD],
    mcpServers: {
      supabase: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@supabase/mcp-server-supabase"],
        env: { SUPABASE_ACCESS_TOKEN: "token" },
      },
      gmail,
      ...XCODEAPP_MCP_SERVERS,
    },
    sdkSettings: { skillOverrides: { "grill-me": "off" } },
  });

  const initialKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(queryPolicy, overrides);
  const clearedKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
    queryPolicy,
    ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: { ...mcpSession, tools: { servers: [], disabledSkills: [], fingerprint: "" } },
      readOnlySandbox: false,
    }),
  );
  assert.notEqual(clearedKey, initialKey);
});

it.effect("sends append launch arguments to Claude after the X Code instructions", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-claude-append-cwd-" });
    yield* fileSystem.writeFileString(NodePath.join(cwd, "rules.md"), "File sentinel\n");
    const plain = yield* startTurnWithLaunchArgs("", cwd);
    const { exit, opened } = yield* startTurnWithLaunchArgs(
      '--append-system-prompt "Inline sentinel" --append-system-prompt-file rules.md --system-prompt Replacement',
      cwd,
    );
    assert.isTrue(Exit.isSuccess(exit));
    assert.lengthOf(opened, 1);
    assert.equal(
      appendSystemPrompt(opened[0]),
      `${appendSystemPrompt(plain.opened[0])}\n\nFile sentinel\n\nInline sentinel`,
    );
    assert.isUndefined(opened[0]!.extraArgs?.["append-system-prompt"]);
    assert.isUndefined(opened[0]!.extraArgs?.["append-system-prompt-file"]);
    assert.equal(opened[0]!.extraArgs?.["system-prompt"], "Replacement");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        McpHarnessSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect.each(["accepted", "error", "missing", "stale"] as const)(
  "acknowledges only an explicitly installed current catalog endpoint (%s)",
  (delivery) =>
    Effect.gen(function* () {
      const sessions = yield* McpHarnessSessions.McpHarnessSessions;
      const config = {
        environmentId: EnvironmentId.make("environment-claude-catalog"),
        threadId: ThreadId.make("thread-claude-mcp-channel"),
        harnessSessionId: "mcp-claude-catalog",
        harnessInstanceId: HarnessInstanceId.make("claudeAgent"),
        nativeRuntimeId: "native-claude-runtime",
        endpoint: xcodeMcpServer.url,
        catalogEndpoint: `${xcodeMcpServer.url}/catalog/claude`,
        authorizationHeader: xcodeMcpServer.headers.Authorization,
        browserToolsAvailable: false,
      };
      yield* sessions.set(config);
      const cli = makeFakeClaudeCli(true, {
        added: delivery === "missing" ? [] : ["xcode_catalog"],
        removed: [],
        errors: delivery === "error" ? { xcode_catalog: "secret failure header" } : {},
      });
      let acknowledgements = 0;
      const session = yield* openWith(cli, {
        onAcknowledged: Effect.gen(function* () {
          acknowledgements++;
          assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(config.threadId));
          if (delivery === "stale") {
            yield* sessions.set({ ...config, nativeRuntimeId: "replacement-runtime" });
          }
          yield* sessions.acknowledgeCatalogEndpoint(config);
        }),
      });
      yield* session.close;
      assert.equal(acknowledgements, delivery === "accepted" || delivery === "stale" ? 1 : 0);
      assert.deepEqual(
        yield* sessions.readCatalogEndpointReceipt(config.threadId),
        delivery === "accepted" ? config : undefined,
      );
      assert.deepInclude(cli.controlRequests, {
        subtype: "mcp_set_servers",
        servers: {
          xcode: xcodeMcpServer,
          xcode_catalog: { ...xcodeMcpServer, url: config.catalogEndpoint },
        },
      });
      assert.notInclude(JSON.stringify(cli.spawns), "dummy-mcp-credential");
    }).pipe(Effect.provide(McpHarnessSessions.layer)),
);

it.effect("invalidates MCP catalog receipts across native query replacement and exit", () =>
  Effect.gen(function* () {
    const registration: { added: string[]; removed: string[]; errors: Record<string, string> } = {
      added: ["xcode_catalog"],
      removed: [],
      errors: {},
    };
    const cli = makeFakeClaudeCli(true, registration);
    const harness = yield* makeWakeHarnessWithOptions({
      nativeQueryOpen: (input) =>
        Effect.gen(function* () {
          const runner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner;
          return yield* runner.open({
            ...input,
            options: {
              ...input.options,
              pathToClaudeCodeExecutable: "/opt/claude/cli.js",
              spawnClaudeCodeProcess: cli.spawn,
            },
          });
        }).pipe(
          Effect.provide(ClaudeAdapter.layerQueryRunner.pipe(Layer.provide(PortScanner.layerTest))),
          Effect.provideService(
            HarnessEventLoggers.HarnessEventLoggers,
            HarnessEventLoggers.NoOpHarnessEventLoggers,
          ),
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
    });
    const sessions = yield* McpHarnessSessions.McpHarnessSessions;
    const config = {
      environmentId: EnvironmentId.make("environment-claude-replacement-catalog"),
      threadId: harness.threadId,
      harnessSessionId: "mcp-claude-replacement-catalog",
      harnessInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      nativeRuntimeId: "same-outer-native-runtime",
      endpoint: "http://127.0.0.1:43123/mcp",
      catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/replacement",
      authorizationHeader: "Bearer replacement-secret",
      browserToolsAvailable: false,
    };
    yield* sessions.set(config);
    const now = yield* DateTime.now;
    const start = (ordinal: number) =>
      harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          harnessThread: harness.harnessThread,
          now,
          attemptId: RunAttemptId.make(`attempt-catalog-replacement-${ordinal}`),
          harnessTurnOrdinal: ordinal,
          text: "Read the project",
          attachments: [],
          runtimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy.make({
            runtimeMode: ordinal === 2 ? "approval-required" : "full-access",
            interactionMode: "default",
            cwd: `/workspace-${ordinal}`,
          }),
        }),
      );
    const finish = (ordinal: number) =>
      Effect.sync(() => {
        cli.outputs[ordinal - 1]!.write(
          `${JSON.stringify(makeResultFrame({ uuid: `catalog-result-${ordinal}`, result: "Done." }))}\n`,
        );
      }).pipe(Effect.andThen(Queue.take(harness.terminalReceipts)));
    yield* start(1);
    assert.strictEqual(yield* sessions.readCatalogEndpointReceipt(config.threadId), config);
    const oldAcknowledgement = harness.getOpenedQuery()!.onCatalogEndpointAcknowledged!;
    yield* finish(1);
    registration.added = [];
    registration.errors = { xcode_catalog: "registration rejected" };
    yield* start(2);
    assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(config.threadId));
    yield* oldAcknowledgement;
    assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(config.threadId));
    yield* finish(2);
    registration.added = ["xcode_catalog"];
    registration.errors = {};
    yield* start(3);
    assert.strictEqual(yield* sessions.readCatalogEndpointReceipt(config.threadId), config);
    yield* Effect.sync(() => cli.exits[2]!());
    yield* Queue.take(harness.terminalReceipts);
    assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(config.threadId));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        McpHarnessSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect("captures the exact MCP catalog config for the native acknowledgement callback", () =>
  Effect.gen(function* () {
    const harness = yield* makeWakeHarness;
    const sessions = yield* McpHarnessSessions.McpHarnessSessions;
    const config = {
      environmentId: EnvironmentId.make("environment-claude-captured-catalog"),
      threadId: harness.threadId,
      harnessSessionId: "mcp-claude-captured-catalog",
      harnessInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      nativeRuntimeId: "native-claude-captured-runtime",
      endpoint: "http://127.0.0.1:43123/mcp",
      catalogEndpoint: "http://127.0.0.1:43123/mcp/catalog/captured",
      authorizationHeader: "Bearer captured-secret",
      browserToolsAvailable: false,
    };
    yield* sessions.set(config);
    yield* harness.runtime.startTurn(
      makeClaudeTestTurnInput({
        threadId: harness.threadId,
        harnessThread: harness.harnessThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-captured-catalog"),
        text: "Read the project",
        attachments: [],
      }),
    );
    assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(config.threadId));
    const opened = harness.getOpenedQuery();
    assert.equal(opened?.options.mcpServers?.xcode_catalog?.type, "http");
    assert.deepEqual(opened?.options.mcpServers?.xcode_catalog, {
      type: "http",
      url: config.catalogEndpoint,
      headers: { Authorization: config.authorizationHeader },
      timeout: ClaudeAdapter.CLAUDE_XCODEAPP_MCP_TOOL_TIMEOUT_MS,
    });
    assert.isDefined(opened?.onCatalogEndpointAcknowledged);
    yield* opened!.onCatalogEndpointAcknowledged!;
    assert.strictEqual(yield* sessions.readCatalogEndpointReceipt(config.threadId), config);
    yield* sessions.set({ ...config, nativeRuntimeId: "replacement-runtime" });
    yield* opened!.onCatalogEndpointAcknowledged!;
    assert.isUndefined(yield* sessions.readCatalogEndpointReceipt(config.threadId));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        McpHarnessSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect.each([
  { offerFailure: false, resume: false },
  { offerFailure: true, resume: false },
  { offerFailure: false, resume: true },
  { offerFailure: true, resume: true },
])(
  "delivers session role instructions without MCP and records only successful starts (failure=$offerFailure, resume=$resume)",
  ({ offerFailure, resume }) =>
    Effect.gen(function* () {
      const instructionSnapshot = {
        configurationHash: "claude-role-v1",
        resourceRevision: "resources-v1",
        memoryEpoch: 0,
        roleInstructions:
          "Review only the assigned parser. Report findings before proposing edits.",
        toolIds: ["report"],
        skillIds: ["parser-review"],
      };
      const harness = yield* makeWakeHarnessWithOptions({ instructionSnapshot, offerFailure });
      const readApplied = () =>
        harness.runtime.getAppliedInstructions!({ harnessThread: harness.harnessThread });
      assert.isUndefined(yield* readApplied());
      const receipts: Array<HarnessAdapter.HarnessAdapterTurnInput["instructionSnapshot"]> = [];
      const turn = {
        ...makeClaudeTestTurnInput({
          threadId: harness.threadId,
          harnessThread: harness.harnessThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("managed-attempt"),
          text: "Review parser",
          attachments: [],
        }),
        instructionSnapshot,
        onInstructionsApplied: (
          snapshot: NonNullable<HarnessAdapter.HarnessAdapterTurnInput["instructionSnapshot"]>,
        ) =>
          Effect.sync(() => {
            receipts.push(snapshot);
          }),
      };
      const { message, ...resumeInput } = turn;
      const result = yield* (
        resume
          ? harness.runtime.resumeTurn!({ ...resumeInput, messageId: message.messageId })
          : harness.runtime.startTurn(turn)
      ).pipe(Effect.result);
      assert.equal(result._tag, offerFailure ? "Failure" : "Success");
      const options = harness.getOpenedOptions();
      assert.isUndefined(options?.mcpServers);
      assert.isDefined(options);
      assert.isObject(options!.systemPrompt);
      assert.include(
        (options!.systemPrompt as { append: string }).append,
        instructionSnapshot.roleInstructions,
      );
      assert.notProperty(options, "maxTurns");
      const applied = yield* readApplied();
      assert.deepEqual(applied, offerFailure ? undefined : instructionSnapshot);
      assert.deepEqual(receipts, offerFailure ? [] : [instructionSnapshot]);
      if (applied !== undefined) {
        assert.isTrue(Object.isFrozen(applied));
        assert.isTrue(Object.isFrozen(applied.skillIds));
      }
      const changed = yield* harness.runtime
        .startTurn({
          ...turn,
          instructionSnapshot: {
            ...instructionSnapshot,
            configurationHash: "claude-role-v2",
            roleInstructions: "Changed role",
          },
        })
        .pipe(Effect.result);
      assert.equal(changed._tag, "Failure");
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "stale-managed-result", result: "Old turn finished" }),
      );
      assert.deepEqual(yield* readApplied(), applied);
      assert.deepEqual(receipts, offerFailure ? [] : [instructionSnapshot]);
      assert.deepEqual(ClaudeAdapter.ClaudeHarnessCapabilities.instructionDelivery, {
        mode: "session",
        supportsSessionReplacement: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          McpHarnessSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
);

it.effect("stops one listed background task and reports others as not running", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const stopped: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        stopTask: (taskId) => Effect.sync(() => void stopped.push(taskId)),
      });
      const now = yield* DateTime.now;
      const stopBackgroundTask = harness.runtime.stopBackgroundTask;
      if (stopBackgroundTask === undefined) {
        throw new Error("Claude adapter runtime must expose stopBackgroundTask.");
      }
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          harnessThread: harness.harnessThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-stop-background-task"),
          text: "Run the tests and the dev server in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [WAKE_TASK_ID, "dev-server"].map((taskId) => ({
            task_id: taskId,
            task_type: "local_bash",
            description: taskId,
          })),
          uuid: "00000000-0000-4000-8000-000000000401",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      while (true) {
        const { harnessThread } = yield* Queue.take(harness.harnessThreadReceipts);
        if ((harnessThread.pendingBackgroundTasks?.length ?? 0) === 2) break;
      }

      assert.isTrue(
        yield* stopBackgroundTask({
          harnessThread: harness.harnessThread,
          taskId: "dev-server",
        }),
      );
      assert.isFalse(
        yield* stopBackgroundTask({
          harnessThread: harness.harnessThread,
          taskId: "already-finished",
        }),
      );
      assert.deepStrictEqual(stopped, ["dev-server"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          McpHarnessSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  ),
);
