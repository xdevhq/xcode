import type {
  AgentMessage,
  InteractionUpdate,
  McpServerConfig,
  RunResult,
  SDKModel,
  SDKUserMessage,
  SettingSource,
  ToolCall,
} from "@cursor/sdk";
import { splitsSurrogatePair } from "@xcode/shared/assistantCitations";
import { imageMimeTypeFromBytes } from "@xcode/shared/image";
import { formatReadToolLabel, formatSearchToolLabel } from "@xcode/shared/toolActivity";
import * as HostProcess from "@xcode/shared/HostProcess";
import {
  isOrchestrationV2WorkActive,
  defaultInstanceIdForDriver,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2InstructionSnapshot,
  type OrchestrationV2HarnessFailure,
  type OrchestrationV2HarnessSession,
  type OrchestrationV2HarnessThread,
  type OrchestrationV2HarnessTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  mcpServerVariableRecord,
  type HarnessInstanceId,
  type ServerHarnessModel,
  type ThreadId,
} from "@xcode/contracts";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import { backgroundWorkNotification } from "@xcode/harness-core/server/notification";
import { mcpToolPresentation } from "@xcode/harness-core/server/mcpToolPresentation";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as McpHarnessSession from "@xcode/harness-core/server/mcpSession";
import type { CursorEnabledPlugin } from "./enabledPlugins.ts";
import { CursorTransportFailure } from "./transportFailure.ts";
import {
  cursorContextWindowTokens,
  cursorSdkModelSelection,
  cursorSdkReasoningEffort,
} from "./sdkModel.ts";
import {
  appendCursorInvokedSkills,
  cursorSlashSkillNames,
  discoverCursorSkills,
  hasCursorSkillMention,
  rewriteCursorSkillMentions,
} from "./skills.ts";
import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";
import { xcodeOrchestrationPrompt } from "@xcode/harness-core/server/orchestrationInstructions";
import {
  freezeInstructionSnapshot,
  instructionSnapshotText,
  sameInstructionSnapshot,
} from "@xcode/harness-core/server/instructionSnapshot";
import { buildRuntimeInstructions } from "@xcode/harness-core/server/runtimeInstructions";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import { makeHarnessFailure } from "@xcode/harness-core/server/failure";
import { turnScopedSelectionTransition } from "@xcode/harness-core/server/selectionTransition";
import {
  isHarnessNativeImageAttachment,
  harnessMessageTextWithAttachmentPaths,
} from "@xcode/harness-core/server/attachmentPrompt";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@xcode/harness-core/server/subagentProjection";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { isCursorSdkError } from "./sdk.ts";
export { cursorSdkModelSelection } from "./sdkModel.ts";

import { CursorHarnessCapabilities } from "./capabilities.ts";
export { CursorHarnessCapabilities };

const CURSOR_DRIVER_KIND = CursorAgentSdk.CURSOR_HARNESS;
export const CURSOR_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CURSOR_DRIVER_KIND);

export interface CursorRuntimeAgentPolicy {
  readonly autoReview: boolean;
  readonly sandboxEnabled: boolean;
}

export function cursorRuntimeAgentPolicy(
  runtimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy,
  platform: NodeJS.Platform,
): CursorRuntimeAgentPolicy {
  const sandboxPolicyType =
    typeof runtimePolicy.sandboxPolicy === "object" &&
    runtimePolicy.sandboxPolicy !== null &&
    "type" in runtimePolicy.sandboxPolicy &&
    typeof runtimePolicy.sandboxPolicy.type === "string"
      ? runtimePolicy.sandboxPolicy.type
      : undefined;
  const autoReview =
    runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === "approval-required" || runtimePolicy.runtimeMode === "auto"
      : runtimePolicy.approvalPolicy !== "never";
  return {
    autoReview,
    // The Windows SDK has no filesystem sandbox; omit the default only when
    // Auto-review still gates execution. Explicit policies remain authoritative.
    sandboxEnabled:
      runtimePolicy.sandboxPolicy === undefined
        ? runtimePolicy.runtimeMode !== "full-access" && !(platform === "win32" && autoReview)
        : sandboxPolicyType !== "dangerFullAccess",
  };
}

const XCODEAPP_MCP_SERVER = "xcode";
const XCODEAPP_CATALOG_MCP_SERVER = "xcode_catalog";

export function cursorMcpServers(
  session: McpHarnessSession.McpHarnessSessionConfig | undefined,
): Record<string, McpServerConfig> | undefined {
  if (session === undefined) {
    return undefined;
  }
  const servers = session.tools?.servers ?? [];
  return {
    ...Object.fromEntries(
      servers.map((server): [string, McpServerConfig] => [
        server.name,
        server.transport.type === "stdio"
          ? {
              type: "stdio",
              command: server.transport.command,
              args: [...server.transport.args],
              env: mcpServerVariableRecord(server.transport.env),
            }
          : {
              type: "http",
              url: server.transport.url,
              headers: mcpServerVariableRecord(server.transport.headers),
            },
      ]),
    ),
    [XCODEAPP_MCP_SERVER]: {
      type: "http",
      url: session.endpoint,
      headers: {
        Authorization: session.authorizationHeader,
      },
    },
    ...(session.catalogEndpoint
      ? {
          [XCODEAPP_CATALOG_MCP_SERVER]: {
            type: "http" as const,
            url: session.catalogEndpoint,
            headers: { Authorization: session.authorizationHeader },
          },
        }
      : {}),
  };
}

function harnessSession(input: {
  readonly harnessSessionId: OrchestrationV2HarnessSession["id"];
  readonly harnessInstanceId: HarnessInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2HarnessSession {
  return {
    id: input.harnessSessionId,
    driver: CursorAgentSdk.CURSOR_HARNESS,
    harnessInstanceId: input.harnessInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: CursorHarnessCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeHarnessThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly harnessInstanceId: HarnessInstanceId;
  readonly appThreadId: OrchestrationV2HarnessThread["appThreadId"];
  readonly harnessSessionId: OrchestrationV2HarnessThread["harnessSessionId"];
  readonly nativeThreadId: string;
  readonly storeCwd: string;
  readonly ownerNodeId?: OrchestrationV2HarnessThread["ownerNodeId"];
  readonly forkedFrom?: OrchestrationV2HarnessThread["forkedFrom"];
  readonly now: DateTime.Utc;
}): OrchestrationV2HarnessThread {
  return {
    id: input.idAllocator.derive.harnessThread({
      driver: CursorAgentSdk.CURSOR_HARNESS,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: CursorAgentSdk.CURSOR_HARNESS,
    harnessInstanceId: input.harnessInstanceId,
    harnessSessionId: input.harnessSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: CursorAgentSdk.CURSOR_HARNESS,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    nativeMetadata: { cursorStoreCwd: input.storeCwd },
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function nativeThreadId(harnessThread: OrchestrationV2HarnessThread): string {
  const id = harnessThread.nativeThreadRef?.nativeId;
  if (id === null || id === undefined) {
    throw new HarnessAdapter.HarnessAdapterProtocolError({
      driver: CursorAgentSdk.CURSOR_HARNESS,
      detail: `Provider thread ${harnessThread.id} is missing its Grok Build agent id.`,
    });
  }
  return id;
}

/** The SDK loads no CLI settings unless `settingSources` is supplied. */
const CURSOR_AGENT_SETTING_SOURCES = [
  "project",
  "user",
  "team",
  "mdm",
  "plugins",
] as const satisfies ReadonlyArray<SettingSource>;

/** Whether the checkout's own Cursor config (settings, hooks, MCP servers) may load: only unrestricted turns. */
function cursorLoadsProjectConfig(
  runtimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy,
  platform: NodeJS.Platform,
): boolean {
  const policy = cursorRuntimeAgentPolicy(runtimePolicy, platform);
  return (
    runtimePolicy.runtimeMode === "full-access" && !policy.autoReview && !policy.sandboxEnabled
  );
}

export function makeCursorAgentOptions(input: {
  readonly apiKey?: string;
  readonly modelSelection: ModelSelection;
  readonly models?: ReadonlyArray<ServerHarnessModel>;
  readonly sdkModels?: ReadonlyArray<SDKModel>;
  readonly runtimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy;
  readonly threadId: ThreadId;
  readonly platform: NodeJS.Platform;
}): CursorAgentSdk.CursorAgentSdkOpenInput["options"] {
  const policy = cursorRuntimeAgentPolicy(input.runtimePolicy, input.platform);
  return {
    model: cursorSdkModelSelection(input.modelSelection, input.models, input.sdkModels),
    name: `X Code ${input.threadId}`,
    mode: input.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    local: {
      ...(input.runtimePolicy.cwd === null ? {} : { cwd: input.runtimePolicy.cwd }),
      ...(input.runtimePolicy.workspace === undefined
        ? {}
        : { dirs: [...input.runtimePolicy.workspace.extraRoots] }),
      autoReview: policy.autoReview,
      settingSources: cursorLoadsProjectConfig(input.runtimePolicy, input.platform)
        ? [...CURSOR_AGENT_SETTING_SOURCES]
        : CURSOR_AGENT_SETTING_SOURCES.filter((source) => source !== "project"),
      sandboxOptions: {
        enabled: policy.sandboxEnabled,
      },
      enableAgentRetries: true,
    },
  };
}

class CursorModelUnavailableError extends Schema.TaggedError<CursorModelUnavailableError>()(
  "CursorModelUnavailableError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Grok Build cannot run the model "${this.model}". Choose a model available in your Grok Build account, or use OpenCode for OpenRouter and other API-key models.`;
  }
}

function cursorBlockedMcpServersNotice(servers: ReadonlyArray<string>): string {
  const others = servers.filter((server) => server !== XCODEAPP_MCP_SERVER);
  return [
    ...(servers.includes(XCODEAPP_MCP_SERVER)
      ? [
          "Your Grok Build team's MCP policy blocks X Code's MCP server, so Grok Build runs in this thread without X Code tools such as delegation, thread tools, and device control. A Grok Build team admin can allow the xcode server.",
        ]
      : []),
    ...(others.length === 0
      ? []
      : [
          `Your Grok Build team's MCP policy blocks ${others.join(", ")}, so Grok Build runs without ${others.length === 1 ? "that server" : "those servers"}.`,
        ]),
  ].join("\n\n");
}

class CursorSandboxUnavailableError extends Schema.TaggedError<CursorSandboxUnavailableError>()(
  "CursorSandboxUnavailableError",
  {
    platform: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.platform === "win32"
      ? "Grok Build has no command sandbox on Windows, and this thread's access mode needs one. Switch the thread to Supervised, Auto, or Full access."
      : 'Grok Build could not start its command sandbox on this host. On Ubuntu 23.10 and later, AppArmor blocks it until you add a profile: follow "Sandbox blocked on Ubuntu" in https://github.com/xdevhq/xcode/blob/main/docs/user/harnesses-grok.md, then restart X Code. Full access runs without the sandbox.';
  }
}

// Uncoded SDK rejections are identifiable only by message text.
const classifyCursorRejection =
  (modelSelection: ModelSelection, platform: NodeJS.Platform) =>
  (error: CursorAgentSdk.CursorAgentSdkRunnerError) => {
    if (CursorAgentSdk.cursorSandboxUnsupported(error.cause)) {
      return new CursorSandboxUnavailableError({ platform, cause: error.cause });
    }
    return isCursorSdkError(error.cause, "ConfigurationError") &&
      error.cause.message.startsWith("Cannot use this model:")
      ? new CursorModelUnavailableError({ model: modelSelection.model, cause: error.cause })
      : error;
  };

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nestedString(value: unknown, keys: ReadonlyArray<string>): string | undefined {
  let current: unknown = value;
  for (const key of keys) {
    current = unknownRecord(current)?.[key];
  }
  return typeof current === "string" ? current : undefined;
}

function cursorToolFailed(toolCall: ToolCall): boolean {
  if (toolCall.result?.status === "error") {
    return true;
  }
  // The SDK reports a shell command that exits non-zero as a success.
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    return toolCall.result.value.exitCode !== 0;
  }
  return toolCall.type === "mcp" && toolCall.result?.status === "success"
    ? toolCall.result.value.isError
    : false;
}

function cursorToolOutput(toolCall: ToolCall): unknown {
  const result = toolCall.result;
  if (result === undefined) {
    return undefined;
  }
  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    return {
      ...toolCall.result.value,
      content: toolCall.result.value.content.flatMap((part) => [
        ...(part.text === undefined ? [] : [{ type: "text", text: part.text.text }]),
        ...(part.image === undefined
          ? []
          : [{ type: "image", mimeType: part.image.mimeType, data: part.image.data }]),
      ]),
    };
  }
  return result.status === "success" ? result.value : result.error;
}

const CURSOR_ERROR_CONTEXT_KEYS = new Set(["command", "workingDirectory", "isReadonly", "path"]);

/** The SDK sends `message`; the steps saved for a subagent hold `error` or `errorMessage`. */
function cursorErrorReason(error: unknown): string | undefined {
  const [reason, ...others] = Object.entries(unknownRecord(error) ?? {}).filter(
    ([key]) => !CURSOR_ERROR_CONTEXT_KEYS.has(key),
  );
  if (reason === undefined || others.length > 0) return undefined;
  const [key, text] = reason;
  return ["message", "error", "errorMessage"].includes(key) &&
    typeof text === "string" &&
    text.trim().length > 0
    ? text
    : undefined;
}

function cursorToolOutputText(toolCall: ToolCall): string {
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    return [toolCall.result.value.stdout, toolCall.result.value.stderr]
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    return toolCall.result.value.content
      .flatMap((part) => (part.text === undefined ? [] : [part.text.text]))
      .join("\n");
  }
  const output = cursorToolOutput(toolCall);
  if (output === undefined) {
    return "";
  }
  if (typeof output === "string") {
    return output;
  }
  return (
    (toolCall.result?.status === "error" ? cursorErrorReason(output) : undefined) ??
    stableJson(output)
  );
}

function cursorToolName(toolCall: ToolCall): string {
  if (toolCall.type !== "mcp") {
    return toolCall.type;
  }
  const provider = toolCall.args.providerIdentifier ?? "mcp";
  const tool = toolCall.args.toolName ?? "unknown";
  return `mcp__${provider}__${tool}`;
}

function cursorToolFileName(toolCall: ToolCall): string {
  switch (toolCall.type) {
    case "write":
    case "delete":
    case "read":
    case "edit":
    case "ls": {
      // Models sometimes emit these without a path; the wire schema needs a non-blank name.
      const filePath: unknown = toolCall.args.path;
      return typeof filePath === "string" && filePath.trim().length > 0 ? filePath : toolCall.type;
    }
    case "generateImage":
      return toolCall.args.filePath?.trim() || "generated-image";
    default:
      return cursorToolName(toolCall);
  }
}

function cursorToolSearchPattern(toolCall: ToolCall): string | undefined {
  switch (toolCall.type) {
    case "glob":
      return toolCall.args.globPattern;
    case "grep":
      return toolCall.args.pattern;
    case "semSearch":
      return toolCall.args.query;
    case "ls":
      return toolCall.args.path;
    case "readLints":
      return toolCall.args.paths.join(", ");
    default:
      return undefined;
  }
}

type CursorLsDirectoryNode = Extract<
  Extract<ToolCall, { readonly type: "ls" }>["result"],
  { readonly status: "success" }
>["value"]["directoryTreeRoot"];

function cursorLsSearchResults(
  node: CursorLsDirectoryNode,
  path: Path.Path,
): ReadonlyArray<{ readonly fileName: string }> {
  return [
    ...node.childrenFiles.map((file) => ({ fileName: path.join(node.absPath, file.name) })),
    ...node.childrenDirs.flatMap((child) => cursorLsSearchResults(child, path)),
  ];
}

function cursorToolSearchResults(
  toolCall: ToolCall,
  path: Path.Path,
): ReadonlyArray<{
  readonly fileName: string;
  readonly line?: number;
  readonly column?: number;
  readonly preview?: string;
}> {
  if (toolCall.result?.status !== "success") {
    return [];
  }
  switch (toolCall.type) {
    case "glob":
      return toolCall.result.value.files.map((fileName) => ({ fileName }));
    case "grep":
      return Object.values(toolCall.result.value.workspaceResults ?? {}).flatMap((result) => {
        if (result.type === "files") {
          return result.output.files.map((fileName) => ({ fileName }));
        }
        if (result.type === "count") {
          return result.output.counts.map((entry) => ({
            fileName: entry.file,
            preview: `${entry.count} ${entry.count === 1 ? "match" : "matches"}`,
          }));
        }
        return result.output.matches.map((entry) => ({
          fileName: entry.file,
          ...(entry.lineNumber === undefined ? {} : { line: entry.lineNumber }),
          preview: entry.line,
        }));
      });
    case "ls":
      return cursorLsSearchResults(toolCall.result.value.directoryTreeRoot, path);
    case "readLints":
      return toolCall.result.value.fileDiagnostics.flatMap((file) =>
        file.diagnostics.map((diagnostic) => {
          const line = diagnostic.range?.start?.line;
          const character = diagnostic.range?.start?.character;
          const hasLine = typeof line === "number" && Number.isInteger(line) && line >= 0;
          return {
            fileName: file.path,
            ...(hasLine ? { line: line + 1 } : {}),
            ...(hasLine &&
            typeof character === "number" &&
            Number.isInteger(character) &&
            character >= 0
              ? { column: character + 1 }
              : {}),
            preview: diagnostic.message,
          };
        }),
      );
    case "semSearch":
      return [
        {
          fileName: "semantic-search",
          preview: toolCall.result.value.results,
        },
      ];
    default:
      return [];
  }
}

function cursorTodoSteps(
  toolCall: Extract<ToolCall, { readonly type: "updateTodos" }>,
): ReadonlyArray<OrchestrationV2PlanStep> {
  const todos =
    toolCall.result?.status === "success" ? toolCall.result.value.todos : toolCall.args.todos;
  return todos
    .filter((todo) => todo.status !== "cancelled" && todo.content.trim().length > 0)
    .map((todo, index) => ({
      id: `todo-${index + 1}`,
      text: todo.content,
      status:
        todo.status === "inProgress"
          ? "running"
          : todo.status === "completed"
            ? "completed"
            : "pending",
    }));
}

function assistantTextsFromConversationSteps(steps: ReadonlyArray<unknown>): ReadonlyArray<string> {
  return steps.flatMap((step) => {
    const record = unknownRecord(step);
    if (record?.type === "assistantMessage") {
      const text = nestedString(record, ["message", "text"]);
      return text === undefined || text.length === 0 ? [] : [text];
    }
    const text = nestedString(record, ["assistantMessage", "text"]);
    return text === undefined || text.length === 0 ? [] : [text];
  });
}

function nestedToolResult<Value = Record<string, unknown>>(
  rawResult: unknown,
  mapSuccess: (success: Record<string, unknown>) => Value = (success) => success as Value,
):
  | { readonly status: "success"; readonly value: Value }
  | { readonly status: "error"; readonly error: unknown }
  | undefined {
  const result = unknownRecord(rawResult);
  if (result === undefined) {
    return undefined;
  }
  const success = unknownRecord(result.success);
  if (success !== undefined) {
    return {
      status: "success",
      value: mapSuccess(success),
    };
  }
  return {
    status: "error",
    error: result.error ?? result.permissionDenied ?? result,
  };
}

function nestedGrepWorkspaceResults(success: Record<string, unknown>): Record<string, unknown> {
  const workspaces = unknownRecord(success.workspaceResults);
  if (workspaces === undefined) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(workspaces).map(([workspace, rawWorkspaceResult]) => {
      const workspaceResult = unknownRecord(rawWorkspaceResult);
      const content = unknownRecord(workspaceResult?.content);
      const rawMatches = Array.isArray(content?.matches) ? content.matches : [];
      const matches = rawMatches.flatMap((rawFileMatch) => {
        const fileMatch = unknownRecord(rawFileMatch);
        const file = typeof fileMatch?.file === "string" ? fileMatch.file : "";
        const lineMatches = Array.isArray(fileMatch?.matches) ? fileMatch.matches : [];
        return lineMatches.flatMap((rawLineMatch) => {
          const lineMatch = unknownRecord(rawLineMatch);
          if (lineMatch === undefined) {
            return [];
          }
          const line = typeof lineMatch.content === "string" ? lineMatch.content : undefined;
          if (file.length === 0 || line === undefined) {
            return [];
          }
          return [
            {
              file,
              line,
              ...(typeof lineMatch.lineNumber === "number"
                ? { lineNumber: lineMatch.lineNumber }
                : {}),
            },
          ];
        });
      });
      return [
        workspace,
        {
          type: "content",
          output: {
            matches,
            totalMatches:
              typeof content?.totalMatchedLines === "number"
                ? content.totalMatchedLines
                : matches.length,
          },
        },
      ];
    }),
  );
}

function nestedArray(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function nestedLsDirectory(rawNode: unknown): CursorLsDirectoryNode {
  const node = unknownRecord(rawNode);
  return {
    absPath: typeof node?.absPath === "string" ? node.absPath : "",
    childrenDirs: nestedArray(node?.childrenDirs).map(nestedLsDirectory),
    childrenFiles: nestedArray(node?.childrenFiles).flatMap((rawFile) => {
      const name = unknownRecord(rawFile)?.name;
      return typeof name === "string" ? [{ name }] : [];
    }),
    childrenWereProcessed: node?.childrenWereProcessed === true,
    fullSubtreeExtensionCounts: Object.fromEntries(
      Object.entries(unknownRecord(node?.fullSubtreeExtensionCounts) ?? {}).filter(
        (entry): entry is [string, number] => typeof entry[1] === "number",
      ),
    ),
    numFiles: typeof node?.numFiles === "number" ? node.numFiles : 0,
  };
}

function nestedToolCallFromEnvelope(
  envelope: Record<string, unknown>,
): { readonly callId: string | undefined; readonly toolCall: ToolCall } | undefined {
  const callId = typeof envelope.toolCallId === "string" ? envelope.toolCallId : undefined;
  const wrapperEntry = Object.entries(envelope).find(([key]) => key.endsWith("ToolCall"));
  if (wrapperEntry === undefined) {
    return undefined;
  }
  const [wrapperName, rawCall] = wrapperEntry;
  const call = unknownRecord(rawCall);
  if (call === undefined) {
    return undefined;
  }
  const args = unknownRecord(call.args) ?? {};

  switch (wrapperName) {
    case "readToolCall": {
      const success = unknownRecord(unknownRecord(call.result)?.success);
      const path =
        typeof args.path === "string"
          ? args.path
          : typeof success?.path === "string"
            ? success.path
            : "<unknown path>";
      return {
        callId,
        toolCall: {
          type: "read",
          args: { path },
          result: nestedToolResult(call.result, (value) => ({
            content: typeof value.content === "string" ? value.content : "",
            totalLines: typeof value.totalLines === "number" ? value.totalLines : 0,
            fileSize: typeof value.fileSize === "number" ? value.fileSize : 0,
          })),
        } as unknown as ToolCall,
      };
    }
    case "globToolCall":
      return {
        callId,
        toolCall: {
          type: "glob",
          args: {
            globPattern: typeof args.globPattern === "string" ? args.globPattern : "**/*",
            ...(typeof args.targetDirectory === "string"
              ? { targetDirectory: args.targetDirectory }
              : {}),
          },
          result: nestedToolResult(call.result, (value) => ({
            files: Array.isArray(value.files)
              ? value.files.filter((file): file is string => typeof file === "string")
              : [],
            totalFiles: typeof value.totalFiles === "number" ? value.totalFiles : 0,
            clientTruncated: false,
            ripgrepTruncated: false,
          })),
        } as unknown as ToolCall,
      };
    case "grepToolCall":
      return {
        callId,
        toolCall: {
          type: "grep",
          args: {
            pattern: typeof args.pattern === "string" ? args.pattern : "",
            ...(typeof args.path === "string" ? { path: args.path } : {}),
            ...(typeof args.glob === "string" ? { glob: args.glob } : {}),
            ...(typeof args.outputMode === "string" ? { outputMode: args.outputMode } : {}),
            ...(typeof args.caseInsensitive === "boolean"
              ? { caseInsensitive: args.caseInsensitive }
              : {}),
            ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
            ...(typeof args.multiline === "boolean" ? { multiline: args.multiline } : {}),
          },
          result: nestedToolResult(call.result, (value) => ({
            workspaceResults: nestedGrepWorkspaceResults(value),
          })),
        } as unknown as ToolCall,
      };
    case "shellToolCall": {
      const rawResult = unknownRecord(call.result);
      const permissionDenied = unknownRecord(rawResult?.permissionDenied);
      const command =
        typeof args.command === "string"
          ? args.command
          : typeof permissionDenied?.command === "string"
            ? permissionDenied.command
            : "<unknown command>";
      return {
        callId,
        toolCall: {
          type: "shell",
          args: { command },
          result: nestedToolResult(call.result, (value) => ({
            stdout: typeof value.stdout === "string" ? value.stdout : "",
            stderr: typeof value.stderr === "string" ? value.stderr : "",
            exitCode: typeof value.exitCode === "number" ? value.exitCode : 0,
            signal: typeof value.signal === "string" ? value.signal : "",
            executionTime: typeof value.executionTime === "number" ? value.executionTime : 0,
          })),
        } as unknown as ToolCall,
      };
    }
    case "lsToolCall":
      return {
        callId,
        toolCall: {
          type: "ls",
          args: { path: typeof args.path === "string" ? args.path : "" },
          result: nestedToolResult(call.result, (value) => ({
            directoryTreeRoot: nestedLsDirectory(value.directoryTreeRoot),
          })),
        } as unknown as ToolCall,
      };
    case "readLintsToolCall":
      return {
        callId,
        toolCall: {
          type: "readLints",
          args: {
            paths: nestedArray(args.paths).filter(
              (path): path is string => typeof path === "string",
            ),
          },
          result: nestedToolResult(call.result, (value) => ({
            fileDiagnostics: nestedArray(value.fileDiagnostics).map((rawFile) => {
              const file = unknownRecord(rawFile);
              return {
                path: typeof file?.path === "string" ? file.path : "",
                diagnostics: nestedArray(file?.diagnostics).flatMap((rawDiagnostic) => {
                  const diagnostic = unknownRecord(rawDiagnostic);
                  return diagnostic === undefined
                    ? []
                    : [
                        {
                          ...diagnostic,
                          message: typeof diagnostic.message === "string" ? diagnostic.message : "",
                        },
                      ];
                }),
              };
            }),
            totalFiles: typeof value.totalFiles === "number" ? value.totalFiles : 0,
            totalDiagnostics:
              typeof value.totalDiagnostics === "number" ? value.totalDiagnostics : 0,
          })),
        } as unknown as ToolCall,
      };
    case "mcpToolCall":
      return {
        callId,
        toolCall: {
          type: "mcp",
          args,
          result: nestedToolResult(call.result, (value) => ({
            content: nestedArray(value.content).flatMap((rawPart) => {
              const part = unknownRecord(rawPart);
              return part === undefined ? [] : [part];
            }),
            isError: value.isError === true,
          })),
        } as unknown as ToolCall,
      };
    default: {
      const type = wrapperName.slice(0, -"ToolCall".length);
      return {
        callId,
        toolCall: {
          type,
          args,
          result: nestedToolResult(call.result),
        } as unknown as ToolCall,
      };
    }
  }
}

function toolCallsFromConversationSteps(
  steps: ReadonlyArray<unknown>,
): ReadonlyArray<{ readonly callId: string | undefined; readonly toolCall: ToolCall }> {
  return steps.flatMap((step) => {
    const record = unknownRecord(step);
    if (record?.type === "toolCall") {
      const message = unknownRecord(record.message);
      return typeof message?.type === "string"
        ? [
            {
              callId: typeof record.callId === "string" ? record.callId : undefined,
              toolCall: message as ToolCall,
            },
          ]
        : [];
    }
    const envelope = unknownRecord(record?.toolCall);
    const nested = envelope === undefined ? undefined : nestedToolCallFromEnvelope(envelope);
    return nested === undefined ? [] : [nested];
  });
}

function textFromAgentMessage(message: AgentMessage): string {
  const value = message.message;
  if (typeof value === "string") {
    return value;
  }
  const direct =
    nestedString(value, ["text"]) ??
    nestedString(value, ["message", "text"]) ??
    nestedString(value, ["userMessage", "text"]) ??
    nestedString(value, ["assistantMessage", "text"]);
  if (direct !== undefined) {
    return direct;
  }
  const content = unknownRecord(value)?.content;
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((part) => {
      const text = unknownRecord(part)?.text;
      return typeof text === "string" ? [text] : [];
    })
    .join("");
}

interface CursorProjectionTarget {
  readonly threadId: ThreadId;
  readonly runId: HarnessAdapter.HarnessAdapterTurnInput["runId"] | null;
  readonly rootNodeId: OrchestrationV2ExecutionNode["rootNodeId"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly harnessThreadId: OrchestrationV2HarnessThread["id"] | null;
  readonly harnessTurnId: OrchestrationV2HarnessTurn["id"] | null;
}

// Cursor results can omit output; retain more streamed fallback than the persisted tail.
const MAX_CURSOR_STREAMED_OUTPUT_CHARS = 256 * 1024;

function streamedOutputTail(output: string): string {
  const start = Math.max(0, output.length - MAX_CURSOR_STREAMED_OUTPUT_CHARS);
  return output.slice(splitsSurrogatePair(output, start) ? start + 1 : start);
}
// After a turn ends, a retryable stream error can make Cursor's SDK resume from
// an older checkpoint inside the same run. When those resumes save nothing, it
// ends with either retry limit even though the answer was already delivered.
const CURSOR_POST_TURN_RETRY_ERRORS = new Set([
  "Agent turn stopped after repeated resume attempts made no progress",
  "Connection failed repeatedly",
]);

interface ActiveCursorToolCall {
  readonly callId: string;
  toolCall: ToolCall;
  readonly target: CursorProjectionTarget;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  streamedOutput: string;
}

interface ActiveCursorSubagent {
  task: OrchestrationV2Subagent;
  toolCall: Extract<ToolCall, { readonly type: "task" }>;
  readonly callId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  nextChildOrdinal: number;
  resultProjected: boolean;
  // Nested tools and text Cursor streamed live; the completion transcript fills in only the rest.
  readonly liveToolCallIds: Set<string>;
  streamedAssistantText: string;
  readonly tools: Map<string, ActiveCursorToolCall>;
  readonly assistant: ActiveCursorTextStream;
  readonly reasoning: ActiveCursorTextStream;
}

interface ActiveCursorTextSegment {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
  readonly ordinal: number;
  text: string;
  // The running node and first text have been emitted.
  emitted: boolean;
  // Text changed since the last emission; a delayed flush is scheduled.
  dirty: boolean;
}

// A segment's first text and its completion emit at once; later chunks coalesce
// into one full-text snapshot per interval instead of one per token.
const CURSOR_TEXT_FLUSH_INTERVAL = "50 millis";

interface ActiveCursorTextStream {
  current: ActiveCursorTextSegment | null;
  nextSegment: number;
}

interface ActiveCursorTurn {
  readonly input: HarnessAdapter.HarnessAdapterTurnInput;
  readonly run: CursorAgentSdk.CursorAgentSdkRun;
  readonly harnessTurnId: OrchestrationV2HarnessTurn["id"];
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void, never>;
  readonly itemOrdinals: Map<string, number>;
  readonly tools: Map<string, ActiveCursorToolCall>;
  readonly subagents: Map<string, ActiveCursorSubagent>;
  readonly assistant: ActiveCursorTextStream;
  assistantReply: CursorTransportFailure;
  readonly reasoning: ActiveCursorTextStream;
  /** The user text this run sent, before runtime instructions; absent for /compress and resume. */
  readonly prompt: string | undefined;
  readonly message: string | SDKUserMessage;
  readonly runtimeInstructions: string | undefined;
  compacted: boolean;
  interrupted: boolean;
  finalized: boolean;
  /** The agent's latest turn ended and no new work has started since. */
  turnEnded: boolean;
  /** The open step's latest output is answer text, with no tool call after it. */
  stepAnswered: boolean;
  /** Steps completed since the agent finished its answer, that answer included. */
  answerPasses: number;
  /** X Code is cancelling the run because it kept repeating a finished answer. */
  repeatStopped: boolean;
  readonly session: CursorAgentSdk.CursorAgentSdkSession;
  /** What Cursor billed for this run, summed over its turn-ended updates. */
  usage: CursorTurnUsage | undefined;
}

// When the stream drops before turn-ended, Cursor's SDK resumes the finished turn from its
// checkpoint, and each resume that saves one resets the SDK's own retry limit. One resume may
// still deliver turn-ended; a second means the run is looping. Stop hooks and background
// subagents only continue a run after turn-ended, so they never count as passes.
const MAX_CURSOR_ANSWER_PASSES = 2;

/** Tracks passes over a finished answer; true once an update starts one pass too many. */
function startsRepeatedCursorAnswer(context: ActiveCursorTurn, update: InteractionUpdate): boolean {
  switch (update.type) {
    case "step-started":
      context.stepAnswered = false;
      return context.answerPasses >= MAX_CURSOR_ANSWER_PASSES;
    case "text-delta":
      context.stepAnswered = true;
      return false;
    case "step-completed":
      if (context.stepAnswered || context.answerPasses > 0) context.answerPasses += 1;
      return false;
    // The only sign of web searches and fetches that Cursor runs on its own servers.
    case "tool-requests-listed":
      if (update.callCount > 0) {
        context.stepAnswered = false;
        context.answerPasses = 0;
      }
      return false;
    case "turn-ended":
    case "user-message-appended":
    case "partial-tool-call":
    case "tool-call-started":
    case "tool-call-delta":
    case "tool-call-completed":
    case "summary-started":
    case "summary-completed":
      context.stepAnswered = false;
      context.answerPasses = 0;
      return false;
    default:
      return false;
  }
}

type CursorTurnUsage = NonNullable<Extract<InteractionUpdate, { type: "turn-ended" }>["usage"]>;

const CURSOR_BACKGROUND_WAIT_INSTRUCTIONS =
  'To wait for a background shell you started (tests, a build), call `xcode_background_wait` with `taskIds: ["<shellId or pid>"]` (as strings) before you end your turn. It returns at once, and X wakes you when the shell exits. If it ends only after the user acts, such as approving a sign-in link you sent, also pass `needsUserAction: true`. Do not mark work you leave running, or PRs.';

const BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH = 200;

function cursorBackgroundShellDetail(exit: {
  readonly command: string;
  readonly exitCode: number | undefined;
  readonly outputPath: string | undefined;
}): string {
  const codePoints = [...exit.command];
  const command =
    codePoints.length > BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH
      ? `${codePoints.slice(0, BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH).join("")}...`
      : exit.command;
  const exitCode = exit.exitCode === undefined ? "" : ` (exit ${exit.exitCode})`;
  const header = `Background command completed${exitCode}: ${command}`;
  return exit.outputPath === undefined ? header : `${header}\n\nOutput: ${exit.outputPath}`;
}

const addCursorTurnUsage = (
  total: CursorTurnUsage | undefined,
  usage: CursorTurnUsage,
): CursorTurnUsage => {
  if (total === undefined) return usage;
  const reasoningTokens =
    total.reasoningTokens === undefined && usage.reasoningTokens === undefined
      ? undefined
      : (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
};

interface CursorLiveAgent {
  readonly nativeThreadId: string;
  readonly storeCwd: string;
  readonly session: CursorAgentSdk.CursorAgentSdkSession;
  readonly mcpSession: McpHarnessSession.McpHarnessSessionConfig | undefined;
}

export interface CursorAdapterOptions {
  readonly instanceId: HarnessInstanceId;
  readonly environment: NodeJS.ProcessEnv;
  readonly readEnabledPlugins?: Effect.Effect<ReadonlyArray<CursorEnabledPlugin>>;
  readonly getModels?: () => ReadonlyArray<ServerHarnessModel>;
  readonly getSdkModels?: () => ReadonlyArray<SDKModel>;
}

export const makeCursorAdapter = Effect.fn("makeCursorAdapter")(function* (
  options: CursorAdapterOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
  const platform = yield* HostProcess.Platform;
  const host = yield* HarnessHost.HarnessHost;
  const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
  const continuationRequests = yield* HarnessContinuationRequests.HarnessContinuationRequests;
  const adapterOptions = options;
  const apiKey = adapterOptions.environment.CURSOR_API_KEY?.trim() || undefined;

  return HarnessAdapter.HarnessAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: CursorAgentSdk.CURSOR_HARNESS,
    getCapabilities: Effect.fn("CursorAdapter.getCapabilities")(function () {
      return Effect.succeed(CursorHarnessCapabilities);
    }),
    planSelectionTransition: Effect.fn("CursorAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("CursorAdapter.openSession")(
      function* (input: HarnessAdapter.HarnessAdapterOpenSessionInput) {
        const sessionScope = yield* Effect.scope;
        const createdAt = yield* DateTime.now;
        const session = harnessSession({
          harnessSessionId: input.harnessSessionId,
          harnessInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now: createdAt,
        });
        const events = yield* Queue.unbounded<HarnessAdapter.HarnessAdapterEvent>();
        const liveAgent = yield* Ref.make<CursorLiveAgent | null>(null);
        // What the native conversation was told since it started or was last compacted.
        const told = yield* Ref.make<{
          readonly agent: string;
          readonly orchestration: boolean;
          readonly device: boolean;
          readonly browser: boolean;
          readonly backgroundWait: boolean;
          readonly runtime: string | undefined;
        } | null>(null);
        // Servers the team MCP policy rejected, left out of later turns so they skip the failed start.
        const blockedMcpServers = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Cursor drops a run cancelled before its first checkpoint, so the next message carries its prompt.
        const interruptedPrompt = yield* Ref.make<{
          readonly agent: string;
          readonly runId: string;
          readonly text: string;
          readonly message: string | SDKUserMessage;
          readonly runtimeInstructions: string | undefined;
        } | null>(null);
        // A native resume's own run may stop before it checkpoints; the request is still in history.
        const resumedAgent = yield* Ref.make<string | null>(null);
        const warnedUnsupportedSandbox = yield* Ref.make(false);
        const activeTurn = yield* Ref.make<ActiveCursorTurn | null>(null);
        const appliedInstructions = new Map<string, OrchestrationV2InstructionSnapshot>();
        const deliveredInstructions = new Map<
          string,
          { readonly snapshot: OrchestrationV2InstructionSnapshot; readonly nativeThreadId: string }
        >();
        // Background shells the agent left running, by the shell id Cursor gave it.
        const backgroundShells = new Map<
          string,
          {
            readonly harnessThreadId: OrchestrationV2HarnessThread["id"];
            readonly runId: HarnessAdapter.HarnessAdapterTurnInput["runId"];
            readonly pid: number | undefined;
            readonly command: string;
            readonly stop: () => void;
            awaited: boolean;
            needsUserAction: boolean;
          }
        >();
        // Runs a Stop ended; a shell they started that is reported only afterwards is stopped too.
        const stoppedRuns = new Set<HarnessAdapter.HarnessAdapterTurnInput["runId"]>();
        let latestRunId: HarnessAdapter.HarnessAdapterTurnInput["runId"] | undefined;
        // A Stop or rollback bumps this, which drops wakes still queued behind another run.
        let wakeGeneration = 0;
        const publishedHarnessThread = yield* Ref.make<OrchestrationV2HarnessThread | null>(null);
        const planIds = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());

        const emitHarnessEvent = (event: HarnessAdapter.HarnessAdapterEvent) =>
          Queue.offer(events, event).pipe(Effect.asVoid);

        const withBackgroundShells = (
          harnessThread: OrchestrationV2HarnessThread,
        ): OrchestrationV2HarnessThread => ({
          ...harnessThread,
          pendingBackgroundTasks: [...backgroundShells].flatMap(([taskId, shell]) =>
            shell.harnessThreadId === harnessThread.id
              ? [
                  {
                    taskId,
                    kind: "command" as const,
                    command: shell.command,
                    ...(shell.command.trim().length === 0
                      ? {}
                      : { description: shell.command.trim() }),
                    ...(shell.awaited ? { awaited: true as const } : {}),
                    ...(shell.needsUserAction ? { needsUserAction: true as const } : {}),
                  },
                ]
              : [],
          ),
        });

        let startupPhase: string | undefined;
        // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
        const nextTurnLaunches = () => {
          const live = Ref.getUnsafe(liveAgent);
          return (
            Ref.getUnsafe(activeTurn) === null &&
            (live === null || live.session.isAlive?.() === false)
          );
        };
        const emitStartupPhase = Effect.fn("CursorAdapter.emitStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const phase = requested ?? (nextTurnLaunches() ? "launch" : undefined);
          if (phase === startupPhase) return;
          startupPhase = phase;
          yield* emitHarnessEvent({
            type: "harness_session.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            harnessSession: {
              ...session,
              ...(phase === undefined ? {} : { startupPhase: phase }),
              updatedAt: yield* DateTime.now,
            },
          });
        });
        const reportAgentGone = Effect.suspend(() =>
          startupPhase === undefined ? emitStartupPhase(undefined) : Effect.void,
        );

        const emitHarnessThread = Effect.fn("CursorAdapter.emitHarnessThread")(function* (
          harnessThread: OrchestrationV2HarnessThread,
          sessionScoped = false,
        ) {
          const listed = withBackgroundShells(harnessThread);
          yield* Ref.set(publishedHarnessThread, listed);
          yield* emitHarnessEvent({
            type: "harness_thread.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            harnessThread: listed,
            ...(sessionScoped ? { sessionScoped: true } : {}),
          });
        });

        const publishBackgroundShells = Effect.fn("CursorAdapter.publishBackgroundShells")(
          function* (harnessThreadId: OrchestrationV2HarnessThread["id"]) {
            const published = yield* Ref.get(publishedHarnessThread);
            if (published?.id !== harnessThreadId) return;
            const turn = yield* Ref.get(activeTurn);
            // No run reads this stream between turns, so the session stores the snapshot itself.
            yield* emitHarnessThread(
              { ...published, updatedAt: yield* DateTime.now },
              turn === null || turn.finalized,
            );
          },
        );

        const onBackgroundShell = Effect.fn("CursorAdapter.onBackgroundShell")(function* (
          turnInput: HarnessAdapter.HarnessAdapterTurnInput,
          shell: CursorAgentSdk.CursorBackgroundShellEvent,
        ) {
          const harnessThreadId = turnInput.harnessThread.id;
          if (shell.type === "started") {
            if (stoppedRuns.has(turnInput.runId)) return shell.stop();
            backgroundShells.set(shell.id, {
              harnessThreadId,
              runId: turnInput.runId,
              pid: shell.pid,
              command: shell.command,
              stop: shell.stop,
              awaited: false,
              needsUserAction: false,
            });
            return yield* publishBackgroundShells(harnessThreadId);
          }
          const started = backgroundShells.get(shell.id);
          if (started === undefined) return;
          backgroundShells.delete(shell.id);
          yield* publishBackgroundShells(harnessThreadId);
          // Nobody waits to hear about a shell the agent or a Stop killed.
          if (shell.stopped) return;
          // The run that started it is still working, so the agent can read the result itself.
          const turn = yield* Ref.get(activeTurn);
          if (
            turn !== null &&
            !turn.finalized &&
            !turn.turnEnded &&
            turn.input.runId === started.runId
          ) {
            return;
          }
          const generation = wakeGeneration;
          yield* continuationRequests.offer({
            threadId: turnInput.threadId,
            harnessThreadId,
            driver: CursorAgentSdk.CURSOR_HARNESS,
            dispatchIfCurrent: (dispatch) =>
              generation === wakeGeneration ? Effect.asSome(dispatch) : Effect.succeedNone,
            // Cursor starts a new run from this text, so nothing is buffered.
            delivery: "message_text",
            detail: cursorBackgroundShellDetail(shell),
            notification: {
              ...backgroundWorkNotification([
                {
                  kind: "command",
                  label: shell.command,
                  outcome:
                    shell.exitCode === 0
                      ? "completed"
                      : shell.exitCode === undefined
                        ? "unknown"
                        : "failed",
                  exitCode: shell.exitCode,
                },
              ]),
              detail: shell.command,
            },
          });
        });

        const stopBackgroundShells = (harnessThreadId?: OrchestrationV2HarnessThread["id"]) =>
          Effect.sync(() => {
            wakeGeneration += 1;
            for (const shell of backgroundShells.values()) {
              if (harnessThreadId === undefined || shell.harnessThreadId === harnessThreadId) {
                shell.stop();
              }
            }
          });

        const stopBackgroundShell = (input: {
          readonly harnessThread: OrchestrationV2HarnessThread;
          readonly taskId: string;
        }) =>
          Effect.sync(() => {
            const shell = backgroundShells.get(input.taskId);
            if (shell?.harnessThreadId !== input.harnessThread.id) return false;
            shell.stop();
            return true;
          });

        const resolveItemOrdinal = (context: ActiveCursorTurn, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const ordinal = context.input.harnessTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });

        const emitNotice = Effect.fnUntraced(function* (context: ActiveCursorTurn, text: string) {
          const nativeItemId = `notice:${context.run.runId}:${context.itemOrdinals.size}`;
          const now = yield* DateTime.now;
          yield* emitHarnessEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            turnItem: {
              id: idAllocator.derive.turnItemFromHarnessItem({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                nativeItemId,
              }),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              harnessThreadId: context.input.harnessThread.id,
              harnessTurnId: context.harnessTurnId,
              nativeItemRef: {
                driver: CursorAgentSdk.CURSOR_HARNESS,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "warning",
              message: text,
            },
          });
        });

        const resolvePlanId = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          nativeItemId: string,
        ) {
          const existing = (yield* Ref.get(planIds)).get(nativeItemId);
          if (existing !== undefined) {
            return existing;
          }
          const planId = yield* idAllocator.allocate.plan({
            threadId: context.input.threadId,
            runId: context.input.runId,
            driver: CursorAgentSdk.CURSOR_HARNESS,
          });
          yield* Ref.update(planIds, (current) => {
            const updated = new Map(current);
            updated.set(nativeItemId, planId);
            return updated;
          });
          return planId;
        });

        const parentTarget = (context: ActiveCursorTurn): CursorProjectionTarget => ({
          threadId: context.input.threadId,
          runId: context.input.runId,
          rootNodeId: context.input.rootNodeId,
          parentNodeId: context.input.rootNodeId,
          harnessThreadId: context.input.harnessThread.id,
          harnessTurnId: context.harnessTurnId,
        });

        const childProjectionTarget = (subagent: ActiveCursorSubagent): CursorProjectionTarget => ({
          threadId: subagent.childThreadId,
          runId: null,
          rootNodeId: subagent.childRootNodeId,
          parentNodeId: subagent.childRootNodeId,
          harnessThreadId: null,
          harnessTurnId: null,
        });

        const emitAssistant = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          segment: ActiveCursorTextSegment | null,
          completed: boolean,
        ) {
          if (segment === null || segment.text.length === 0) {
            return;
          }
          // The node carries no text, so it changes only when the segment opens and completes.
          const emitsNode = completed || !segment.emitted;
          segment.emitted = true;
          segment.dirty = false;
          // Chunks appended while this yields mark the segment dirty for the next flush or close.
          const text = segment.text;
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.nodeFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId: segment.nativeItemId,
          });
          const messageId = idAllocator.derive.messageFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId: segment.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId: segment.nativeItemId,
          });
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };
          if (emitsNode) {
            yield* emitHarnessEvent({
              type: "node.updated",
              driver: CursorAgentSdk.CURSOR_HARNESS,
              node: {
                id: nodeId,
                threadId: target.threadId,
                runId: target.runId,
                parentNodeId: target.parentNodeId,
                rootNodeId: target.rootNodeId,
                kind: "assistant_message",
                status: completed ? "completed" : "running",
                countsForRun: false,
                harnessThreadId: target.harnessThreadId,
                harnessTurnId: target.harnessTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
              },
            });
          }
          yield* emitHarnessEvent({
            type: "message.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            message: {
              createdBy: "agent",
              creationSource: "harness",
              id: messageId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              role: "assistant",
              text,
              attachments: [],
              streaming: !completed,
              createdAt: segment.startedAt,
              updatedAt: now,
            },
          });
          yield* emitHarnessEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            turnItem: {
              id: turnItemId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              harnessThreadId: target.harnessThreadId,
              harnessTurnId: target.harnessTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: segment.ordinal,
              status: completed ? "completed" : "running",
              title: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "assistant_message",
              messageId,
              text,
              streaming: !completed,
            },
          });
        });

        const emitReasoning = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          segment: ActiveCursorTextSegment | null,
          completed: boolean,
        ) {
          if (segment === null || segment.text.length === 0) {
            return;
          }
          // The node carries no text, so it changes only when the segment opens and completes.
          const emitsNode = completed || !segment.emitted;
          segment.emitted = true;
          segment.dirty = false;
          // Chunks appended while this yields mark the segment dirty for the next flush or close.
          const text = segment.text;
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.nodeFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId: segment.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId: segment.nativeItemId,
          });
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };
          if (emitsNode) {
            yield* emitHarnessEvent({
              type: "node.updated",
              driver: CursorAgentSdk.CURSOR_HARNESS,
              node: {
                id: nodeId,
                threadId: target.threadId,
                runId: target.runId,
                parentNodeId: target.parentNodeId,
                rootNodeId: target.rootNodeId,
                kind: "reasoning",
                status: completed ? "completed" : "running",
                countsForRun: false,
                harnessThreadId: target.harnessThreadId,
                harnessTurnId: target.harnessTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
              },
            });
          }
          yield* emitHarnessEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            turnItem: {
              id: turnItemId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              harnessThreadId: target.harnessThreadId,
              harnessTurnId: target.harnessTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: segment.ordinal,
              status: completed ? "completed" : "running",
              title: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "reasoning",
              text,
              streaming: !completed,
            },
          });
        });

        const textEmissionPermit = yield* Semaphore.make(1);
        const writeTextSegment = (
          target: CursorProjectionTarget,
          kind: "assistant" | "reasoning",
          segment: ActiveCursorTextSegment,
          completed: boolean,
        ) =>
          kind === "assistant"
            ? emitAssistant(target, segment, completed)
            : emitReasoning(target, segment, completed);

        /**
         * Publishes a text change. A pending flush emits only while its segment is
         * still current and dirty; the permit keeps it from landing after the close.
         */
        const publishTextSegment = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          stream: ActiveCursorTextStream,
          kind: "assistant" | "reasoning",
        ) {
          const segment = stream.current;
          if (segment === null || segment.dirty) return;
          if (!segment.emitted) {
            return yield* textEmissionPermit.withPermit(
              writeTextSegment(target, kind, segment, false),
            );
          }
          segment.dirty = true;
          yield* textEmissionPermit
            .withPermit(
              Effect.suspend(() =>
                stream.current === segment && segment.dirty
                  ? writeTextSegment(target, kind, segment, false)
                  : Effect.void,
              ),
            )
            .pipe(Effect.delay(CURSOR_TEXT_FLUSH_INTERVAL), Effect.forkIn(sessionScope));
        });

        const closeTextSegment = (
          target: CursorProjectionTarget,
          stream: ActiveCursorTextStream,
          kind: "assistant" | "reasoning",
        ) =>
          textEmissionPermit.withPermit(
            Effect.suspend(() => {
              const segment = stream.current;
              if (segment === null) return Effect.void;
              stream.current = null;
              return writeTextSegment(target, kind, segment, true);
            }),
          );

        const appendTextSegment = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly stream: ActiveCursorTextStream;
          readonly kind: "assistant" | "reasoning";
          readonly text: string;
        }) {
          if (input.stream.current === null) {
            input.stream.nextSegment += 1;
            const nativeItemId = `${input.kind}:${input.context.run.runId}:${input.stream.nextSegment}`;
            input.stream.current = {
              nativeItemId,
              startedAt: yield* DateTime.now,
              ordinal: yield* resolveItemOrdinal(input.context, nativeItemId),
              text: "",
              emitted: false,
              dirty: false,
            };
          }
          input.stream.current.text += input.text;
        });

        const completeAssistant = (context: ActiveCursorTurn) =>
          closeTextSegment(parentTarget(context), context.assistant, "assistant");

        const completeReasoning = (context: ActiveCursorTurn) =>
          closeTextSegment(parentTarget(context), context.reasoning, "reasoning");

        const emitToolArtifacts = Effect.fnUntraced(function* (input: {
          readonly active: ActiveCursorToolCall;
          readonly completed: boolean;
          readonly unfinishedStatus?: "interrupted" | "failed" | "cancelled";
        }) {
          const { active } = input;
          const toolCall = active.toolCall;
          const now = yield* DateTime.now;
          const failed = input.completed && cursorToolFailed(toolCall);
          const status = !input.completed
            ? "running"
            : (input.unfinishedStatus ?? (failed ? "failed" : "completed"));
          const nodeId = idAllocator.derive.nodeFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId: active.callId,
          });
          const turnItemId = idAllocator.derive.turnItemFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId: active.callId,
          });
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeId: active.callId,
            strength: "strong" as const,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: active.target.threadId,
            runId: active.target.runId,
            parentNodeId: active.target.parentNodeId,
            rootNodeId: active.target.rootNodeId,
            kind: "tool_call",
            status,
            countsForRun: false,
            harnessThreadId: active.target.harnessThreadId,
            harnessTurnId: active.target.harnessTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: active.startedAt,
            completedAt: input.completed ? now : null,
          };
          const base = {
            id: turnItemId,
            threadId: active.target.threadId,
            runId: active.target.runId,
            nodeId,
            harnessThreadId: active.target.harnessThreadId,
            harnessTurnId: active.target.harnessTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal: active.ordinal,
            status,
            title: null,
            startedAt: active.startedAt,
            completedAt: input.completed ? now : null,
            updatedAt: now,
          } satisfies Pick<
            OrchestrationV2TurnItem,
            | "id"
            | "threadId"
            | "runId"
            | "nodeId"
            | "harnessThreadId"
            | "harnessTurnId"
            | "nativeItemRef"
            | "parentItemId"
            | "ordinal"
            | "status"
            | "title"
            | "startedAt"
            | "completedAt"
            | "updatedAt"
          >;
          const outputText =
            cursorToolOutputText(toolCall) || streamedOutputTail(active.streamedOutput);
          let turnItem: OrchestrationV2TurnItem;
          switch (toolCall.type) {
            case "shell":
              turnItem = {
                ...base,
                type: "command_execution",
                input: toolCall.args.command,
                ...(outputText.length === 0 ? {} : { output: outputText }),
                ...(toolCall.result?.status === "success"
                  ? { exitCode: toolCall.result.value.exitCode }
                  : {}),
              };
              break;
            case "write":
            case "delete":
            case "edit":
            case "generateImage":
              turnItem = {
                ...base,
                type: "file_change",
                fileName: cursorToolFileName(toolCall),
                ...(toolCall.type === "edit" || toolCall.type === "delete"
                  ? { operation: toolCall.type }
                  : {}),
                ...(toolCall.type === "edit" &&
                toolCall.result?.status === "success" &&
                toolCall.result.value.linesAdded !== undefined
                  ? { additions: toolCall.result.value.linesAdded }
                  : {}),
                ...(toolCall.type === "edit" &&
                toolCall.result?.status === "success" &&
                toolCall.result.value.linesRemoved !== undefined
                  ? { deletions: toolCall.result.value.linesRemoved }
                  : {}),
                ...(toolCall.type === "edit" &&
                toolCall.result?.status === "success" &&
                toolCall.result.value.diffString !== undefined
                  ? { diffStr: toolCall.result.value.diffString }
                  : toolCall.result?.status === "error" && outputText.trim().length > 0
                    ? { diffStr: outputText }
                    : {}),
                ...(toolCall.type === "write" ? { newStr: toolCall.args.fileText } : {}),
              };
              break;
            case "read":
              turnItem = {
                ...base,
                title: formatReadToolLabel(toolCall.args.path ?? ""),
                type: "dynamic_tool",
                toolName: "Read",
                input: toolCall.args,
                ...(cursorToolOutput(toolCall) === undefined
                  ? {}
                  : { output: cursorToolOutput(toolCall) }),
              };
              break;
            case "glob":
            case "grep":
            case "ls":
            case "readLints":
            case "semSearch": {
              const pattern = cursorToolSearchPattern(toolCall);
              const searchPath =
                toolCall.type === "grep"
                  ? toolCall.args.path
                  : toolCall.type === "glob"
                    ? toolCall.args.targetDirectory
                    : toolCall.type === "semSearch"
                      ? toolCall.args.targetDirectories?.join(", ")
                      : pattern;
              const results =
                toolCall.result?.status === "error" && outputText.trim().length > 0
                  ? [{ fileName: searchPath?.trim() || ".", preview: outputText }]
                  : cursorToolSearchResults(toolCall, path);
              turnItem = {
                ...base,
                title:
                  formatSearchToolLabel({
                    input: toolCall.args,
                    ...(pattern === undefined ? {} : { pattern }),
                  }) ?? null,
                type: "file_search",
                ...(pattern === undefined ? {} : { pattern }),
                ...(results.length === 0 ? {} : { results: [...results] }),
              };
              break;
            }
            default:
              turnItem = {
                ...base,
                type: "dynamic_tool",
                ...(toolCall.type === "mcp"
                  ? mcpToolPresentation({
                      serverName: toolCall.args.providerIdentifier,
                      toolName: toolCall.args.toolName,
                    })
                  : {}),
                toolName: cursorToolName(toolCall),
                input: toolCall.type === "mcp" ? (toolCall.args.args ?? {}) : toolCall.args,
                ...(cursorToolOutput(toolCall) === undefined
                  ? {}
                  : { output: cursorToolOutput(toolCall) }),
              };
          }
          yield* emitHarnessEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            node,
          });
          yield* emitHarnessEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            turnItem,
          });
        });

        const ensureToolStarted = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          callId: string,
          toolCall: ToolCall,
        ) {
          const existing = context.tools.get(callId);
          if (existing !== undefined) {
            existing.toolCall = toolCall;
            return existing;
          }
          const startedAt = yield* DateTime.now;
          const active: ActiveCursorToolCall = {
            callId,
            toolCall,
            target: parentTarget(context),
            ordinal: yield* resolveItemOrdinal(context, callId),
            startedAt,
            streamedOutput: "",
          };
          context.tools.set(callId, active);
          yield* emitToolArtifacts({ active, completed: false });
          return active;
        });

        const emitPlanArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly markdown: string;
          readonly completed: boolean;
          readonly failed: boolean;
        }) {
          const nativeItemId = `plan:${input.callId}`;
          const now = yield* DateTime.now;
          const planId = yield* resolvePlanId(input.context, nativeItemId);
          const ordinal = yield* resolveItemOrdinal(input.context, nativeItemId);
          const nodeId = idAllocator.derive.nodeFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId,
          });
          const status = input.failed ? "failed" : input.completed ? "completed" : "running";
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeId: input.callId,
            strength: "strong" as const,
          };
          const plan: OrchestrationV2PlanArtifact = {
            id: planId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            kind: "proposed_plan",
            status: input.completed ? "active" : "draft",
            markdown: input.markdown,
          };
          yield* emitHarnessEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "plan",
              status,
              countsForRun: false,
              harnessThreadId: input.context.input.harnessThread.id,
              harnessTurnId: input.context.harnessTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
            },
          });
          yield* emitHarnessEvent({
            type: "plan.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            plan,
          });
          yield* emitHarnessEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            turnItem: {
              id: turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              harnessThreadId: input.context.input.harnessThread.id,
              harnessTurnId: input.context.harnessTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
              updatedAt: now,
              type: "proposed_plan",
              planId,
              markdown: input.markdown,
              streaming: !input.completed,
            },
          });
        });

        const emitTodoArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly toolCall: Extract<ToolCall, { readonly type: "updateTodos" }>;
          readonly completed: boolean;
          readonly failed: boolean;
        }) {
          const nativeItemId = `todos:${input.callId}`;
          const now = yield* DateTime.now;
          const planId = yield* resolvePlanId(input.context, nativeItemId);
          const ordinal = yield* resolveItemOrdinal(input.context, nativeItemId);
          const nodeId = idAllocator.derive.nodeFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromHarnessItem({
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeItemId,
          });
          const status = input.failed ? "failed" : input.completed ? "completed" : "running";
          const steps = cursorTodoSteps(input.toolCall);
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeId: input.callId,
            strength: "strong" as const,
          };
          yield* emitHarnessEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "todo_list",
              status,
              countsForRun: false,
              harnessThreadId: input.context.input.harnessThread.id,
              harnessTurnId: input.context.harnessTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
            },
          });
          yield* emitHarnessEvent({
            type: "plan.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            plan: {
              id: planId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              kind: "todo_list",
              status: input.completed ? "active" : "draft",
              steps: [...steps],
            },
          });
          yield* emitHarnessEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            turnItem: {
              id: turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              harnessThreadId: input.context.input.harnessThread.id,
              harnessTurnId: input.context.harnessTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
              updatedAt: now,
              type: "todo_list",
              planId,
              steps: [...steps],
            },
          });
        });

        const emitSubagent = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly toolCall: Extract<ToolCall, { readonly type: "task" }>;
          readonly completed: boolean;
          readonly status?: OrchestrationV2Subagent["status"];
        }) {
          const args = input.toolCall.args;
          const result =
            input.toolCall.result?.status === "success" ? input.toolCall.result.value : undefined;
          const existing = input.context.subagents.get(input.callId);
          if (
            existing !== undefined &&
            !isOrchestrationV2WorkActive(existing.task.status) &&
            !input.completed
          )
            return;
          const now = yield* DateTime.now;
          const status: OrchestrationV2Subagent["status"] =
            input.status ??
            (input.completed
              ? cursorToolFailed(input.toolCall)
                ? "failed"
                : "completed"
              : "running");
          const resultParts = [
            ...assistantTextsFromConversationSteps(result?.conversationSteps ?? []),
            ...(result?.resultSuffix === undefined ? [] : [result.resultSuffix]),
          ].filter((part) => part.trim().length > 0);
          const resultText = resultParts.join("\n");
          const nativeItemId = input.callId;
          const nodeId =
            existing?.task.id ??
            idAllocator.derive.nodeFromHarnessItem({
              driver: CursorAgentSdk.CURSOR_HARNESS,
              nativeItemId,
            });
          const childRootNodeId =
            existing?.childRootNodeId ??
            idAllocator.derive.nodeFromHarnessItem({
              driver: CursorAgentSdk.CURSOR_HARNESS,
              nativeItemId: `${nativeItemId}:child-root`,
            });
          const childThreadId =
            existing?.childThreadId ??
            idAllocator.derive.subagentThread({
              driver: CursorAgentSdk.CURSOR_HARNESS,
              nativeThreadId: `${input.context.run.runId}:task:${input.callId}`,
            });
          const task: OrchestrationV2Subagent = {
            ...(existing?.task ?? {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              origin: "harness_native" as const,
              createdBy: "agent" as const,
              driver: CursorAgentSdk.CURSOR_HARNESS,
              harnessInstanceId: input.context.input.modelSelection.instanceId,
              harnessThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CursorAgentSdk.CURSOR_HARNESS,
                nativeId: input.callId,
                strength: "strong" as const,
              },
              prompt: args.prompt,
              title: args.description,
              result: null,
              startedAt: now,
            }),
            model: args.model?.trim() || existing?.task.model || null,
            nativeTaskRef: {
              driver: CursorAgentSdk.CURSOR_HARNESS,
              nativeId: input.callId,
              strength: "strong" as const,
            },
            status,
            result: resultText.length === 0 ? (existing?.task.result ?? null) : resultText,
            completedAt: input.completed ? (existing?.task.completedAt ?? now) : null,
            updatedAt: now,
          };
          const subagent: ActiveCursorSubagent = {
            task,
            toolCall: input.toolCall,
            callId: input.callId,
            childThreadId,
            childRootNodeId,
            turnItemId:
              existing?.turnItemId ??
              idAllocator.derive.turnItemFromHarnessItem({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                nativeItemId,
              }),
            turnItemOrdinal:
              existing?.turnItemOrdinal ?? (yield* resolveItemOrdinal(input.context, nativeItemId)),
            nextChildOrdinal: existing?.nextChildOrdinal ?? 100,
            resultProjected: existing?.resultProjected ?? false,
            liveToolCallIds: existing?.liveToolCallIds ?? new Set(),
            streamedAssistantText: existing?.streamedAssistantText ?? "",
            tools: existing?.tools ?? new Map(),
            assistant: existing?.assistant ?? { current: null, nextSegment: 0 },
            reasoning: existing?.reasoning ?? { current: null, nextSegment: 0 },
          };
          input.context.subagents.set(input.callId, subagent);

          if (existing === undefined) {
            yield* emitHarnessEvent({
              type: "app_thread.created",
              driver: CursorAgentSdk.CURSOR_HARNESS,
              appThread: makeSubagentChildThread({
                parentThread: input.context.input.appThread,
                childThreadId,
                parentNodeId: nodeId,
                activeHarnessThreadId: null,
                harnessInstanceId: input.context.input.modelSelection.instanceId,
                modelSelection: input.context.input.modelSelection,
                title: subagentThreadTitle({
                  parentTitle: input.context.input.appThread.title,
                  title: args.description,
                  prompt: args.prompt,
                  ordinal: input.context.subagents.size,
                }),
                now,
                createdBy: "agent",
                creationSource: "harness",
              }),
            });
            const promptNativeId = `${nativeItemId}:prompt`;
            const promptArtifacts = makeSubagentConversationArtifacts({
              senderThreadId: input.context.input.threadId,
              messageId: idAllocator.derive.messageFromHarnessItem({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                nativeItemId: promptNativeId,
              }),
              turnItemId: idAllocator.derive.turnItemFromHarnessItem({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                nativeItemId: promptNativeId,
              }),
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              harnessThreadId: null,
              harnessTurnId: null,
              nativeItemRef: {
                driver: CursorAgentSdk.CURSOR_HARNESS,
                nativeId: promptNativeId,
                strength: "weak",
              },
              role: "user",
              text: args.prompt,
              ordinal: 100,
              now,
            });
            yield* emitHarnessEvent({
              type: "message.updated",
              driver: CursorAgentSdk.CURSOR_HARNESS,
              message: promptArtifacts.message,
            });
            yield* emitHarnessEvent({
              type: "turn_item.updated",
              driver: CursorAgentSdk.CURSOR_HARNESS,
              turnItem: promptArtifacts.turnItem,
            });
          }

          yield* emitHarnessEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "subagent",
              status,
              countsForRun: false,
              harnessThreadId: input.context.input.harnessThread.id,
              harnessTurnId: input.context.harnessTurnId,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
            },
          });
          yield* emitHarnessEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            node: {
              id: childRootNodeId,
              threadId: childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childRootNodeId,
              kind: "root_turn",
              status,
              countsForRun: false,
              harnessThreadId: null,
              harnessTurnId: null,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
            },
          });
          yield* emitHarnessEvent({
            type: "subagent.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            subagent: task,
          });
          yield* emitHarnessEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            turnItem: {
              id: subagent.turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              harnessThreadId: input.context.input.harnessThread.id,
              harnessTurnId: input.context.harnessTurnId,
              nativeItemRef: task.nativeTaskRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status,
              title: task.title,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: task.id,
              origin: task.origin,
              driver: task.driver,
              harnessInstanceId: task.harnessInstanceId,
              childThreadId,
              prompt: task.prompt,
              result: task.result,
            },
          });

          if (input.completed && !subagent.resultProjected) {
            yield* completeSubagentReasoning(subagent);
            yield* completeSubagentAssistant(subagent);
            // A tool with neither a live completion nor a saved step has an unknown outcome.
            const unfinishedStatus =
              status === "interrupted" || status === "failed" || status === "cancelled"
                ? status
                : "interrupted";
            const savedTools = toolCallsFromConversationSteps(result?.conversationSteps ?? []);
            for (const tool of subagent.tools.values()) {
              const saved = savedTools.find(
                (nestedTool) =>
                  nestedTool.callId !== undefined &&
                  `${nativeItemId}:child-tool:${nestedTool.callId}` === tool.callId,
              );
              if (saved !== undefined) {
                tool.toolCall = saved.toolCall;
              }
              yield* emitToolArtifacts({
                active: tool,
                completed: true,
                ...(saved === undefined ? { unfinishedStatus } : {}),
              });
            }
            subagent.tools.clear();
            for (const [index, nestedTool] of savedTools.entries()) {
              if (
                nestedTool.callId !== undefined &&
                subagent.liveToolCallIds.has(nestedTool.callId)
              ) {
                continue;
              }
              // Ordinals get their own path so they cannot collide with a real Cursor call ID like "1".
              const callId = nestedTool.callId
                ? `${nativeItemId}:child-tool:${nestedTool.callId}`
                : `${nativeItemId}:saved-child-tool:${index + 1}`;
              const startedAt = task.startedAt ?? now;
              const active: ActiveCursorToolCall = {
                callId,
                toolCall: nestedTool.toolCall,
                target: childProjectionTarget(subagent),
                ordinal: ++subagent.nextChildOrdinal,
                startedAt,
                streamedOutput: "",
              };
              yield* emitToolArtifacts({ active, completed: true });
            }
            const unstreamedResult = resultParts
              .filter((part) => !subagent.streamedAssistantText.includes(part.trim()))
              .join("\n");
            if (unstreamedResult.length > 0) {
              const resultNativeId = `${nativeItemId}:result`;
              const resultArtifacts = makeSubagentConversationArtifacts({
                messageId: idAllocator.derive.messageFromHarnessItem({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  nativeItemId: resultNativeId,
                }),
                turnItemId: idAllocator.derive.turnItemFromHarnessItem({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  nativeItemId: resultNativeId,
                }),
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                harnessThreadId: null,
                harnessTurnId: null,
                nativeItemRef: {
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  nativeId: resultNativeId,
                  strength: "weak",
                },
                role: "assistant",
                text: unstreamedResult,
                ordinal: ++subagent.nextChildOrdinal,
                now,
              });
              yield* emitHarnessEvent({
                type: "message.updated",
                driver: CursorAgentSdk.CURSOR_HARNESS,
                message: resultArtifacts.message,
              });
              yield* emitHarnessEvent({
                type: "turn_item.updated",
                driver: CursorAgentSdk.CURSOR_HARNESS,
                turnItem: resultArtifacts.turnItem,
              });
            }
            subagent.resultProjected = true;
          }
        });

        const appendSubagentText = Effect.fnUntraced(function* (input: {
          readonly subagent: ActiveCursorSubagent;
          readonly stream: ActiveCursorTextStream;
          readonly kind: "assistant" | "reasoning";
          readonly text: string;
        }) {
          if (input.stream.current === null) {
            input.stream.nextSegment += 1;
            input.stream.current = {
              nativeItemId: `${input.subagent.callId}:${input.kind}:${input.stream.nextSegment}`,
              startedAt: yield* DateTime.now,
              ordinal: ++input.subagent.nextChildOrdinal,
              text: "",
              emitted: false,
              dirty: false,
            };
          }
          input.stream.current.text += input.text;
        });

        const completeSubagentAssistant = (subagent: ActiveCursorSubagent) =>
          closeTextSegment(childProjectionTarget(subagent), subagent.assistant, "assistant");

        const completeSubagentReasoning = (subagent: ActiveCursorSubagent) =>
          closeTextSegment(childProjectionTarget(subagent), subagent.reasoning, "reasoning");

        const handleTaskUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: Extract<InteractionUpdate, { readonly type: "tool-call-delta" }>,
        ) {
          const subagent = context.subagents.get(update.callId);
          if (subagent === undefined || !isOrchestrationV2WorkActive(subagent.task.status)) {
            return;
          }
          const taskUpdate = update.taskUpdate;
          switch (taskUpdate.type) {
            case "text-delta":
              subagent.streamedAssistantText += taskUpdate.text;
              yield* completeSubagentReasoning(subagent);
              yield* appendSubagentText({
                subagent,
                stream: subagent.assistant,
                kind: "assistant",
                text: taskUpdate.text,
              });
              yield* publishTextSegment(
                childProjectionTarget(subagent),
                subagent.assistant,
                "assistant",
              );
              return;
            case "thinking-delta":
              yield* completeSubagentAssistant(subagent);
              yield* appendSubagentText({
                subagent,
                stream: subagent.reasoning,
                kind: "reasoning",
                text: taskUpdate.text,
              });
              yield* publishTextSegment(
                childProjectionTarget(subagent),
                subagent.reasoning,
                "reasoning",
              );
              return;
            case "thinking-completed":
              yield* completeSubagentReasoning(subagent);
              return;
            case "step-completed":
              yield* completeSubagentAssistant(subagent);
              yield* completeSubagentReasoning(subagent);
              return;
            case "tool-call-started":
            case "partial-tool-call":
            case "tool-call-completed": {
              subagent.liveToolCallIds.add(taskUpdate.callId);
              yield* completeSubagentAssistant(subagent);
              yield* completeSubagentReasoning(subagent);
              const nestedCallId = `${subagent.callId}:child-tool:${taskUpdate.callId}`;
              const completed = taskUpdate.type === "tool-call-completed";
              let active = subagent.tools.get(nestedCallId);
              if (active === undefined) {
                active = {
                  callId: nestedCallId,
                  toolCall: taskUpdate.toolCall,
                  target: childProjectionTarget(subagent),
                  ordinal: ++subagent.nextChildOrdinal,
                  startedAt: yield* DateTime.now,
                  streamedOutput: "",
                };
                subagent.tools.set(nestedCallId, active);
                yield* emitToolArtifacts({ active, completed: false });
              }
              active.toolCall = taskUpdate.toolCall;
              if (taskUpdate.type !== "tool-call-started") {
                yield* emitToolArtifacts({ active, completed });
              }
              if (completed) {
                subagent.tools.delete(nestedCallId);
              }
              return;
            }
            default:
              return;
          }
        });

        const handleToolUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: Extract<
            InteractionUpdate,
            {
              readonly type: "tool-call-started" | "partial-tool-call" | "tool-call-completed";
            }
          >,
        ) {
          const completed = update.type === "tool-call-completed";
          const toolCall = update.toolCall;
          switch (toolCall.type) {
            case "createPlan":
              yield* emitPlanArtifacts({
                context,
                callId: update.callId,
                markdown: toolCall.args.plan,
                completed,
                failed: completed && cursorToolFailed(toolCall),
              });
              return;
            case "updateTodos":
              yield* emitTodoArtifacts({
                context,
                callId: update.callId,
                toolCall,
                completed,
                failed: completed && cursorToolFailed(toolCall),
              });
              return;
            case "task":
              if (update.type === "partial-tool-call") {
                return;
              }
              yield* emitSubagent({
                context,
                callId: update.callId,
                toolCall,
                completed,
              });
              return;
            default: {
              const active = yield* ensureToolStarted(context, update.callId, toolCall);
              active.toolCall = toolCall;
              if (update.type !== "tool-call-started") {
                yield* emitToolArtifacts({ active, completed });
              }
              if (completed) {
                context.tools.delete(update.callId);
              }
            }
          }
        });

        const shellOutputText = (event: Record<string, unknown>): string => {
          if (event.case !== "stdout" && event.case !== "stderr") return "";
          const value = event.value;
          if (typeof value !== "object" || value === null || !("data" in value)) return "";
          return typeof value.data === "string" ? value.data : "";
        };

        const stopRepeatingRun = Effect.fnUntraced(function* (context: ActiveCursorTurn) {
          context.repeatStopped = true;
          const details = {
            harnessSessionId: input.harnessSessionId,
            harnessThreadId: context.input.harnessThread.id,
            harnessTurnId: context.harnessTurnId,
          };
          yield* Effect.logWarning("orchestration-v2.cursor-run-repeated-answer", details);
          // Forked because the run's result queues behind the update being handled here.
          yield* context.run.cancel.pipe(
            Effect.andThen(Deferred.await(context.completed)),
            Effect.timeoutOption("10 seconds"),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.cursor-repeated-answer-cancel-failed", {
                ...details,
                cause,
              }),
            ),
            // Does nothing when the cancelled run already settled the turn.
            Effect.andThen(
              Effect.suspend(() =>
                finalizeTurn({
                  context,
                  status: context.interrupted ? "interrupted" : "completed",
                }),
              ),
            ),
            Effect.forkIn(sessionScope, { startImmediately: true }),
          );
        });

        const handleInteractionUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: InteractionUpdate,
        ) {
          if (context.finalized) {
            return;
          }
          if (update.type === "turn-ended") {
            context.turnEnded = true;
            if (update.usage !== undefined) {
              context.usage = addCursorTurnUsage(context.usage, update.usage);
            }
          } else if (
            update.type === "step-started" ||
            update.type === "user-message-appended" ||
            update.type === "text-delta" ||
            update.type === "thinking-delta" ||
            update.type === "partial-tool-call" ||
            update.type === "tool-call-started" ||
            update.type === "tool-call-delta"
          ) {
            context.turnEnded = false;
          }
          if (context.repeatStopped) return;
          if (startsRepeatedCursorAnswer(context, update)) {
            yield* stopRepeatingRun(context);
            return;
          }
          switch (update.type) {
            case "text-delta":
              // Classify each assistant message on its own, so earlier
              // commentary does not hide a later standalone transport dump.
              if (context.assistant.current === null) {
                context.assistantReply = new CursorTransportFailure();
              }
              context.assistantReply.push(update.text);
              yield* completeReasoning(context);
              yield* appendTextSegment({
                context,
                stream: context.assistant,
                kind: "assistant",
                text: update.text,
              });
              yield* publishTextSegment(parentTarget(context), context.assistant, "assistant");
              return;
            case "thinking-delta":
              yield* completeAssistant(context);
              yield* appendTextSegment({
                context,
                stream: context.reasoning,
                kind: "reasoning",
                text: update.text,
              });
              yield* publishTextSegment(parentTarget(context), context.reasoning, "reasoning");
              return;
            case "thinking-completed":
              yield* completeReasoning(context);
              return;
            case "tool-call-started":
            case "partial-tool-call":
            case "tool-call-completed":
              yield* completeAssistant(context);
              yield* completeReasoning(context);
              yield* handleToolUpdate(context, update);
              return;
            case "tool-call-delta":
              yield* handleTaskUpdate(context, update);
              return;
            case "step-completed":
            case "turn-ended":
              yield* completeAssistant(context);
              yield* completeReasoning(context);
              return;
            case "summary-completed":
              if (update.failed !== true) {
                context.compacted = true;
                yield* Ref.set(told, {
                  agent: context.run.agentId,
                  orchestration: false,
                  device: false,
                  browser: false,
                  backgroundWait: false,
                  runtime: undefined,
                });
                yield* Ref.update(interruptedPrompt, (current) =>
                  current?.agent === context.run.agentId
                    ? { ...current, runtimeInstructions: undefined }
                    : current,
                );
              }
              return;
            case "shell-tool-call-delta":
            case "shell-output-delta": {
              const toolCallId =
                update.type === "shell-tool-call-delta" ? update.callId : update.event.toolCallId;
              const shell =
                typeof toolCallId === "string"
                  ? context.tools.get(toolCallId)
                  : Array.from(context.tools.values())
                      .toReversed()
                      .find((candidate) => candidate.toolCall.type === "shell");
              if (shell?.toolCall.type !== "shell") {
                return;
              }
              const chunk =
                update.type === "shell-tool-call-delta"
                  ? update.content
                  : shellOutputText(update.event);
              if (chunk.length === 0) return;
              // Persist output once; live hub deltas avoid quadratic event-store growth.
              shell.streamedOutput += chunk;
              // Trimming on every chunk would flatten and copy the whole tail each time.
              if (shell.streamedOutput.length > 2 * MAX_CURSOR_STREAMED_OUTPUT_CHARS) {
                shell.streamedOutput = streamedOutputTail(shell.streamedOutput);
              }
              yield* emitHarnessEvent({
                type: "command_output.delta",
                driver: CursorAgentSdk.CURSOR_HARNESS,
                threadId: shell.target.threadId,
                itemId: idAllocator.derive.turnItemFromHarnessItem({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  nativeItemId: shell.callId,
                }),
                chunk,
              });
              return;
            }
            default:
              return;
          }
        });

        const harnessTurnPayload = (input: {
          readonly context: ActiveCursorTurn;
          readonly status: OrchestrationV2HarnessTurn["status"];
          readonly completedAt: DateTime.Utc | null;
          readonly tokenUsage?: OrchestrationV2HarnessTurn["tokenUsage"];
          readonly promptDropped?: true;
        }): OrchestrationV2HarnessTurn => ({
          id: input.context.harnessTurnId,
          harnessThreadId: input.context.input.harnessThread.id,
          nodeId: input.context.input.rootNodeId,
          runAttemptId: input.context.input.attemptId,
          nativeTurnRef: {
            driver: CursorAgentSdk.CURSOR_HARNESS,
            nativeId: input.context.run.runId,
            strength: "strong",
          },
          ordinal: input.context.input.harnessTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          ...(input.tokenUsage === undefined ? {} : { tokenUsage: input.tokenUsage }),
          ...(input.promptDropped === true ? { promptDropped: true as const } : {}),
          ...(input.completedAt === null || input.context.usage === undefined
            ? {}
            : {
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: input.status === "completed" ? "complete" : "partial",
                  // Cursor's inputTokens already include cache reads and writes.
                  inputTokens: input.context.usage.inputTokens,
                  cachedInputTokens: input.context.usage.cacheReadTokens,
                  cacheCreationTokens: input.context.usage.cacheWriteTokens,
                  outputTokens: input.context.usage.outputTokens,
                  ...(input.context.usage.reasoningTokens === undefined
                    ? {}
                    : { reasoningTokens: input.context.usage.reasoningTokens }),
                  hasSubagents: input.context.subagents.size > 0,
                },
              }),
        });

        const finalizeTurn = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly status: Extract<
            OrchestrationV2HarnessTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly failure?: OrchestrationV2HarnessFailure;
          readonly threadDisposition?: "reusable" | "broken";
        }) {
          if (input.context.finalized) {
            return;
          }
          input.context.finalized = true;
          const completedAt = yield* DateTime.now;
          for (const tool of input.context.tools.values()) {
            yield* emitToolArtifacts({
              active: tool,
              completed: true,
              // No completion event means the tool outcome is unknown.
              unfinishedStatus: input.status === "completed" ? "interrupted" : input.status,
            });
          }
          input.context.tools.clear();
          for (const subagent of input.context.subagents.values()) {
            if (!isOrchestrationV2WorkActive(subagent.task.status)) continue;
            yield* emitSubagent({
              context: input.context,
              callId: subagent.callId,
              toolCall: subagent.toolCall,
              completed: true,
              status: input.status === "completed" ? "idle" : input.status,
            });
          }
          yield* completeReasoning(input.context);
          yield* completeAssistant(input.context);
          // The turn's billed totals count every step; only the checkpoint knows the context fill.
          const contextUsage = yield* (
            input.context.session.readContextUsage ?? Effect.undefined
          ).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.cursor-context-usage-unavailable", {
                harnessTurnId: input.context.harnessTurnId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          );
          // Cursor only keeps a run in conversation history once it saves its first checkpoint.
          const promptDropped =
            (input.status === "failed" || input.status === "cancelled") &&
            !input.context.compacted &&
            input.context.prompt !== undefined &&
            !(yield* (
              input.context.session.runCheckpointed?.(input.context.run.runId) ??
              Effect.succeed(false)
            ).pipe(Effect.orElseSucceed(() => false)));
          yield* emitHarnessEvent({
            type: "harness_turn.updated",
            driver: CursorAgentSdk.CURSOR_HARNESS,
            harnessTurn: harnessTurnPayload({
              context: input.context,
              status: input.status,
              completedAt,
              ...(promptDropped ? { promptDropped: true as const } : {}),
              ...(contextUsage === undefined
                ? {}
                : {
                    tokenUsage: {
                      usedTokens: contextUsage.usedTokens,
                      maxTokens: contextUsage.maxTokens,
                      updatedAt: DateTime.formatIso(completedAt),
                    },
                  }),
            }),
          });
          yield* emitHarnessThread({
            ...input.context.input.harnessThread,
            harnessSessionId: session.id,
            status: "active",
            firstRunOrdinal:
              input.context.input.harnessThread.firstRunOrdinal ?? input.context.input.runOrdinal,
            lastRunOrdinal: input.context.input.runOrdinal,
            updatedAt: completedAt,
          });
          const threadDisposition = input.threadDisposition ?? "reusable";
          yield* emitHarnessEvent(
            input.status === "failed"
              ? {
                  type: "turn.terminal",
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  harnessThreadId: input.context.input.harnessThread.id,
                  harnessTurnId: input.context.harnessTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  failureItemOrdinal: yield* resolveItemOrdinal(
                    input.context,
                    `terminal-failure:${input.context.harnessTurnId}`,
                  ),
                  status: input.status,
                  failure: input.failure ?? makeHarnessFailure({ class: "harness_error" }),
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                }
              : {
                  type: "turn.terminal",
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  harnessThreadId: input.context.input.harnessThread.id,
                  harnessTurnId: input.context.harnessTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  status: input.status,
                  failure: null,
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                },
          );
          if (input.context.runtimeInstructions !== undefined) {
            const deliveredRuntime =
              input.status === "completed" && !input.context.compacted
                ? input.context.runtimeInstructions
                : undefined;
            yield* Ref.update(told, (current) =>
              current?.agent === input.context.run.agentId
                ? { ...current, runtime: deliveredRuntime }
                : current,
            );
          }
          if (input.status === "interrupted" && input.context.prompt !== undefined) {
            yield* Ref.set(interruptedPrompt, {
              agent: input.context.run.agentId,
              runId: input.context.run.runId,
              text: input.context.prompt,
              message: input.context.message,
              runtimeInstructions: input.context.compacted
                ? undefined
                : input.context.runtimeInstructions,
            });
          }
          yield* Ref.update(activeTurn, (current) =>
            current?.harnessTurnId === input.context.harnessTurnId ? null : current,
          );
          yield* reportAgentGone;
          yield* Deferred.succeed(input.context.completed, undefined);
        });

        const isResumeFailureAfterTurnEnded = (context: ActiveCursorTurn, result: RunResult) =>
          context.turnEnded &&
          result.status === "error" &&
          CURSOR_POST_TURN_RETRY_ERRORS.has(result.error?.message ?? "");

        const terminalStatus = (
          context: ActiveCursorTurn,
          result: RunResult,
        ): Extract<
          OrchestrationV2HarnessTurn["status"],
          "completed" | "interrupted" | "failed" | "cancelled"
        > => {
          if (context.interrupted) {
            return "interrupted";
          }
          if (context.repeatStopped) {
            return "completed";
          }
          switch (result.status) {
            case "finished":
              return "completed";
            case "cancelled":
              return "cancelled";
            case "error":
              return isResumeFailureAfterTurnEnded(context, result) ? "completed" : "failed";
          }
        };

        const resolveWorkspaceMcpServers = (
          runtimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy,
        ) => {
          const { cwd } = runtimePolicy;
          return cwd === null
            ? Effect.succeed({})
            : cursorWorkspaceMcpServers(cwd, adapterOptions.environment, {
                includeProject: cursorLoadsProjectConfig(runtimePolicy, platform),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                // Unreadable Cursor state leaves startup to the SDK rather than failing the turn.
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration-v2.cursor-workspace-mcp-unresolved", {
                    cwd,
                    cause,
                  }).pipe(Effect.as({})),
                ),
              );
        };

        const openAgent = Effect.fnUntraced(function* (openInput: {
          readonly operation: "create" | "resume";
          readonly threadId: ThreadId;
          readonly modelSelection: ModelSelection;
          readonly runtimePolicy: HarnessAdapter.HarnessAdapterRuntimePolicy;
          readonly agentId?: string;
          readonly storeCwd?: string | undefined;
          readonly reportLaunch?: boolean;
        }) {
          const existing = yield* Ref.get(liveAgent);
          const cwd = openInput.runtimePolicy.cwd ?? process.cwd();
          const storeCwd =
            openInput.storeCwd ??
            (openInput.operation === "resume"
              ? existing !== null && existing.nativeThreadId === openInput.agentId
                ? existing.storeCwd
                : input.resumeFromSession?.cwd
              : undefined) ??
            cwd;
          if (
            existing !== null &&
            openInput.operation === "resume" &&
            existing.nativeThreadId === openInput.agentId &&
            existing.session.isAlive?.() !== false
          ) {
            return existing;
          }
          if (existing !== null) {
            yield* existing.session.close.pipe(Effect.ignore);
            yield* Ref.set(liveAgent, null);
          }
          const mcpSession = yield* mcpSessions.read(openInput.threadId);
          const options = makeCursorAgentOptions({
            ...(apiKey === undefined ? {} : { apiKey }),
            modelSelection: openInput.modelSelection,
            models: adapterOptions.getModels?.() ?? [],
            sdkModels: adapterOptions.getSdkModels?.() ?? [],
            runtimePolicy: openInput.runtimePolicy,
            platform,
            threadId: openInput.threadId,
          });
          if (
            platform === "win32" &&
            openInput.runtimePolicy.sandboxPolicy === undefined &&
            openInput.runtimePolicy.runtimeMode !== "full-access" &&
            options.local?.sandboxOptions?.enabled === false &&
            !(yield* Ref.getAndSet(warnedUnsupportedSandbox, true))
          ) {
            yield* Effect.logWarning(
              "Grok Build cannot sandbox the filesystem on Windows; this thread runs without filesystem isolation.",
            );
          }
          if (openInput.reportLaunch === true) {
            yield* emitStartupPhase("launch");
          }
          const sdkSession = yield* runner
            .open({
              operation: openInput.operation,
              ...(openInput.agentId === undefined ? {} : { agentId: openInput.agentId }),
              storeCwd,
              options,
              threadId: openInput.threadId,
              harnessSessionId: input.harnessSessionId,
            })
            .pipe(
              // The SDK session lives until this session closes it, not until the caller's scope ends.
              Scope.provide(sessionScope),
              Effect.mapError(classifyCursorRejection(openInput.modelSelection, platform)),
              Effect.onError(() => emitStartupPhase(undefined)),
            );
          const next = {
            nativeThreadId: sdkSession.agentId,
            storeCwd,
            session: sdkSession,
            mcpSession,
          } satisfies CursorLiveAgent;
          yield* Ref.set(liveAgent, next);
          if (sdkSession.ended !== undefined) {
            yield* sdkSession.ended.pipe(
              Effect.andThen(reportAgentGone),
              Effect.forkIn(sessionScope),
            );
          }
          return next;
        });

        // Coalesce bursts of steers without keeping stale plugin permissions for the whole session.
        const cursorSkills = yield* Cache.make({
          capacity: 1,
          timeToLive: "10 seconds",
          lookup: (cwd: string | undefined) =>
            discoverCursorSkills(
              cwd,
              adapterOptions.environment,
              adapterOptions.readEnabledPlugins,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.map(
                (skills) =>
                  new Map(
                    skills
                      .filter((skill) => skill.enabled && skill.userInvocable !== false)
                      .map((skill) => [skill.name, skill]),
                  ),
              ),
            ),
        });
        const resolveCursorSkillText = Effect.fn("CursorAdapter.resolveCursorSkillText")(function* (
          rawText: string,
          cwd: string | undefined,
          inlineContextLength = 0,
        ) {
          // Mentions in inline handoff history are history, not this turn's skill.
          const ownText = rawText.slice(inlineContextLength);
          if (!hasCursorSkillMention(ownText) && cursorSlashSkillNames(ownText).size === 0)
            return rawText;
          const skillsByName = yield* Cache.get(cursorSkills, cwd);
          const text = rewriteCursorSkillMentions(ownText, new Set(skillsByName.keys()));
          const invoked = yield* Effect.forEach(cursorSlashSkillNames(text), (name) => {
            const skill = skillsByName.get(name);
            return skill?.userInvocationOnly === true
              ? fileSystem.readFileString(skill.path).pipe(
                  Effect.map((contents) => [{ name, contents }]),
                  Effect.orElseSucceed(() => []),
                )
              : Effect.succeed([]);
          });
          return appendCursorInvokedSkills(
            rawText.slice(0, inlineContextLength) + text,
            invoked.flat(),
          );
        });
        const resolveUserMessage = Effect.fnUntraced(function* (
          turnInput: HarnessAdapter.HarnessAdapterTurnInput,
          hasXcodeMcp: boolean,
          hasDeviceTools: boolean,
          hasBrowserTools: boolean,
          delivered: {
            readonly orchestration: boolean;
            readonly device: boolean;
            readonly browser: boolean;
            readonly backgroundWait: boolean;
            readonly runtime: string | undefined;
          },
          interrupted: string | undefined,
        ) {
          const rawText = turnInput.message.text;
          if (rawText.trim() === "/compress" && turnInput.message.attachments.length === 0) {
            return { message: "/compress", prompt: undefined, runtimeInstructions: undefined };
          }
          const newText = xcodeOrchestrationPrompt({
            prompt: yield* harnessMessageTextWithAttachmentPaths({
              text: yield* resolveCursorSkillText(
                rawText,
                turnInput.runtimePolicy.cwd ?? undefined,
                turnInput.inlineContextLength,
              ),
              attachments: turnInput.message.attachments,
              resolveAttachmentPath: host.resolveAttachmentPath,
              resolveExtractedTextPath: host.resolveExtractedTextPath,
            }),
            hasXcodeMcp,
            hasDeviceTools,
            hasBrowserTools,
            orchestrationDelivered: delivered.orchestration,
            deviceInstructionsDelivered: delivered.device,
            browserInstructionsDelivered: delivered.browser,
            harnessInstructions: CURSOR_BACKGROUND_WAIT_INSTRUCTIONS,
            harnessInstructionsDelivered: delivered.backgroundWait,
          });
          const userText =
            interrupted === undefined
              ? newText
              : `Your previous turn was interrupted and is missing from your history. Some of its work may already be done. Its request was:\n\n${interrupted}\n\nThe new message, which may continue or change that request:\n\n${newText}`;
          const images = yield* Effect.forEach(
            turnInput.message.attachments.filter(isHarnessNativeImageAttachment),
            (attachment: ChatAttachment) =>
              Effect.gen(function* () {
                const path = host.resolveAttachmentPath(attachment);
                if (path === null) {
                  return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_HARNESS,
                    detail: `Invalid attachment id '${attachment.id}'.`,
                  });
                }
                const bytes = yield* fileSystem.readFile(path).pipe(
                  Effect.mapError(
                    (cause) =>
                      new HarnessAdapter.HarnessAdapterProtocolError({
                        driver: CursorAgentSdk.CURSOR_HARNESS,
                        detail: `Failed to read attachment '${attachment.id}'.`,
                        reason: "attachment_unreadable",
                        payload: cause,
                      }),
                  ),
                );
                return {
                  data: Buffer.from(bytes).toString("base64"),
                  mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
                };
              }),
            { concurrency: 1 },
          );
          if (userText.length === 0 && images.length === 0) {
            return yield* new HarnessAdapter.HarnessAdapterProtocolError({
              driver: CursorAgentSdk.CURSOR_HARNESS,
              detail: "Grok Build turn requires non-empty text or attachments.",
            });
          }
          const runtimeInstructions = buildRuntimeInstructions({
            agentFeedback: hasXcodeMcp ? (turnInput.agentFeedback ?? "off") : "off",
            harness: "Cursor",
            model: turnInput.modelSelection.model,
            reasoningEffort: cursorSdkReasoningEffort(
              cursorSdkModelSelection(turnInput.modelSelection, adapterOptions.getModels?.() ?? []),
            ),
            runtimePolicy: turnInput.runtimePolicy,
          });
          // Resend only on a new/compacted/rewound conversation or when the instructions change.
          const sendRuntimeInstructions = delivered.runtime !== runtimeInstructions;
          const text = [
            userText,
            sendRuntimeInstructions ? runtimeInstructions : "",
            turnInput.instructionSnapshot
              ? instructionSnapshotText(turnInput.instructionSnapshot)
              : "",
          ]
            .filter((part) => part.length > 0)
            .join("\n\n");
          return {
            message: images.length === 0 ? text : ({ text, images } satisfies SDKUserMessage),
            prompt: userText,
            runtimeInstructions: sendRuntimeInstructions ? runtimeInstructions : undefined,
          };
        });

        const startTurn = Effect.fn("CursorAdapter.startTurn")(
          function* (turnInput: HarnessAdapter.HarnessAdapterTurnInput) {
            const current = yield* Ref.get(activeTurn);
            if (current !== null) {
              return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                detail: `Grok Build provider turn ${current.harnessTurnId} is still active.`,
                reason: "previous_turn_active",
              });
            }
            appliedInstructions.delete(turnInput.harnessThread.id);
            const instructionSnapshot = turnInput.instructionSnapshot
              ? freezeInstructionSnapshot(turnInput.instructionSnapshot)
              : undefined;
            if (instructionSnapshot) turnInput = { ...turnInput, instructionSnapshot };
            const agentId = nativeThreadId(turnInput.harnessThread);
            const agent = yield* openAgent({
              operation: "resume",
              agentId,
              storeCwd: turnInput.harnessThread.nativeMetadata?.cursorStoreCwd,
              threadId: turnInput.threadId,
              modelSelection: turnInput.modelSelection,
              runtimePolicy: turnInput.runtimePolicy,
              reportLaunch: true,
            });
            const mcpSession = yield* McpHarnessSession.withCommandsOnFirstUse(
              yield* mcpSessions.read(turnInput.threadId),
              {
                agent: "cursor",
                cwd: turnInput.runtimePolicy.cwd ?? process.cwd(),
                environment: {
                  ...adapterOptions.environment,
                },
              },
            );
            const known = yield* Ref.get(told);
            // A conversation this process has not sent to was told on its first run.
            const delivered =
              known?.agent === agent.nativeThreadId
                ? known
                : {
                    orchestration: turnInput.nativeThreadHasTurns ?? turnInput.runOrdinal > 1,
                    device: false,
                    browser: false,
                    backgroundWait: false,
                    runtime: undefined,
                  };
            const interrupted = yield* Ref.get(interruptedPrompt);
            const runCheckpointed = (runId?: string, options?: { readonly current?: boolean }) =>
              agent.session.runCheckpointed?.(runId, options) ?? Effect.succeed(false);
            const dropped =
              interrupted?.agent === agent.nativeThreadId &&
              !(yield* runCheckpointed(interrupted.runId))
                ? interrupted
                : undefined;
            // Cursor's ResumeAction continues from the latest checkpoint, which only holds a stopped
            // request once that run checkpointed; an earlier stop replays the request it dropped.
            const resume =
              turnInput.resume !== true
                ? undefined
                : dropped !== undefined
                  ? ("replay" as const)
                  : interrupted?.agent === agent.nativeThreadId ||
                      (yield* Ref.get(resumedAgent)) === agent.nativeThreadId ||
                      (yield* runCheckpointed())
                    ? ("native" as const)
                    : undefined;
            if (turnInput.resume === true && resume === undefined) {
              return yield* new HarnessAdapter.HarnessResumeUnsupportedError({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                harnessThreadId: turnInput.harnessThread.id,
              });
            }
            const deliveredSnapshot = deliveredInstructions.get(turnInput.harnessThread.id);
            let previousSnapshot =
              deliveredSnapshot?.nativeThreadId === agent.nativeThreadId
                ? deliveredSnapshot.snapshot
                : undefined;
            if (
              resume !== undefined &&
              previousSnapshot === undefined &&
              instructionSnapshot !== undefined
            ) {
              const retained = yield* turnInput.previousInstructionDelivery ?? Effect.undefined;
              if (
                retained?.nativeThreadId === agent.nativeThreadId &&
                (yield* runCheckpointed(retained.nativeTurnId, { current: true }))
              ) {
                previousSnapshot = retained.snapshot;
              }
            }
            if (
              resume !== undefined &&
              !sameInstructionSnapshot(instructionSnapshot, previousSnapshot)
            ) {
              return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                detail:
                  previousSnapshot === undefined
                    ? "Cursor instruction delivery could not be verified. Send a fresh prompt before resuming."
                    : "Cursor instruction revisions require a fresh prompt before resuming.",
              });
            }
            const pendingUpdates: Array<InteractionUpdate> = [];
            let context: ActiveCursorTurn | null = null;
            let starting = true;
            // The message depends on which servers run, so a retry without blocked servers rebuilds it.
            const sendWithout = Effect.fnUntraced(function* (blocked: ReadonlySet<string>) {
              const hasXcodeMcp = mcpSession !== undefined && !blocked.has(XCODEAPP_MCP_SERVER);
              const hasDeviceTools = hasXcodeMcp && mcpSession.capabilities?.has("device") === true;
              const hasBrowserTools =
                hasXcodeMcp && mcpSession.capabilities?.has("preview") === true;
              // A replay resends the stopped request as written, X Code instructions included.
              const { message, prompt, runtimeInstructions } =
                resume === "native"
                  ? {
                      message: "",
                      prompt: undefined,
                      runtimeInstructions:
                        interrupted?.agent === agent.nativeThreadId
                          ? interrupted.runtimeInstructions
                          : undefined,
                    }
                  : resume === "replay"
                    ? {
                        message: dropped!.message,
                        prompt: dropped!.text,
                        runtimeInstructions: dropped!.runtimeInstructions,
                      }
                    : yield* resolveUserMessage(
                        turnInput,
                        hasXcodeMcp,
                        hasDeviceTools,
                        hasBrowserTools,
                        delivered,
                        dropped?.text,
                      );
              const compacted = resume === undefined && prompt === undefined;
              // Every inline server goes only here, read again each turn: Cursor checks an agent's own
              // servers against team MCP policy on every run, even when a send replaces them.
              const turnMcpServers: Record<string, McpServerConfig> = {
                ...(yield* resolveWorkspaceMcpServers(turnInput.runtimePolicy)),
                ...cursorMcpServers(mcpSession),
              };
              for (const name of blocked) delete turnMcpServers[name];
              const sdkRun = yield* agent.session
                .send({
                  message,
                  summarize: compacted,
                  resume: resume === "native",
                  options: {
                    model: cursorSdkModelSelection(
                      turnInput.modelSelection,
                      adapterOptions.getModels?.() ?? [],
                      adapterOptions.getSdkModels?.() ?? [],
                    ),
                    mode: turnInput.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
                    ...(Object.keys(turnMcpServers).length === 0
                      ? {}
                      : { mcpServers: turnMcpServers }),
                  },
                  onDelta: (update) => {
                    if (context === null) {
                      return Effect.sync(() => {
                        pendingUpdates.push(update);
                      });
                    }
                    return handleInteractionUpdate(context, update);
                  },
                  onBackgroundShell: (shell) => onBackgroundShell(turnInput, shell),
                  onStartupPhase: (phase) => (starting ? emitStartupPhase(phase) : Effect.void),
                  ...(turnInput.onPromptOffer === undefined
                    ? {}
                    : { onPromptReady: turnInput.onPromptOffer }),
                })
                .pipe(Effect.mapError(classifyCursorRejection(turnInput.modelSelection, platform)));
              return {
                sdkRun,
                hasXcodeMcp,
                sentCatalog:
                  !compacted && Object.hasOwn(turnMcpServers, XCODEAPP_CATALOG_MCP_SERVER),
                hasDeviceTools,
                hasBrowserTools,
                message,
                prompt,
                runtimeInstructions,
                compacted,
              };
            });
            // The SDK names every blocked server at once, so one retry without them is enough.
            let noticeServers: ReadonlyArray<string> = [];
            const skipped = yield* Ref.get(blockedMcpServers);
            const {
              sdkRun,
              hasXcodeMcp,
              sentCatalog,
              hasDeviceTools,
              hasBrowserTools,
              message,
              prompt,
              runtimeInstructions,
              compacted,
            } = yield* sendWithout(skipped).pipe(
              Effect.catch((error) => {
                const servers = CursorAgentSdk.blockedInlineMcpServers(error);
                if (servers.length === 0) return Effect.fail(error);
                const blocked = new Set([...skipped, ...servers]);
                return Effect.logWarning("orchestration-v2.cursor-mcp-servers-blocked", {
                  harnessSessionId: input.harnessSessionId,
                  servers,
                }).pipe(
                  Effect.andThen(sendWithout(blocked)),
                  // Kept only once a turn starts without them, so a failed retry still warns next time.
                  Effect.tap(() =>
                    // Recheck the managed catalog next turn so it can recover from a policy change.
                    Ref.set(
                      blockedMcpServers,
                      new Set([...blocked].filter((name) => name !== XCODEAPP_CATALOG_MCP_SERVER)),
                    ).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          noticeServers = servers;
                        }),
                      ),
                    ),
                  ),
                );
              }),
              Effect.ensuring(
                Effect.suspend(() => {
                  starting = false;
                  return emitStartupPhase(undefined);
                }),
              ),
            );
            // The send can apply a newer revision, but the native agent must still own the catalog.
            if (
              sentCatalog &&
              mcpSession?.catalogEndpoint !== undefined &&
              mcpSession.catalogRevision !== undefined &&
              agent.mcpSession?.harnessSessionId === mcpSession.harnessSessionId &&
              agent.mcpSession.nativeRuntimeId === mcpSession.nativeRuntimeId &&
              agent.mcpSession.catalogEndpoint === mcpSession.catalogEndpoint &&
              agent.mcpSession.authorizationHeader === mcpSession.authorizationHeader
            ) {
              yield* mcpSessions.acknowledgeCatalogEndpoint(mcpSession);
            }
            if (resume === undefined) {
              if (instructionSnapshot && !compacted) {
                deliveredInstructions.set(turnInput.harnessThread.id, {
                  snapshot: instructionSnapshot,
                  nativeThreadId: agent.nativeThreadId,
                });
              } else {
                deliveredInstructions.delete(turnInput.harnessThread.id);
              }
            }
            // Native compaction sends only /compress, so it cannot acknowledge instructions.
            if (instructionSnapshot && !compacted) {
              appliedInstructions.set(turnInput.harnessThread.id, instructionSnapshot);
              yield* turnInput.onInstructionsApplied?.(instructionSnapshot) ?? Effect.void;
            } else {
              appliedInstructions.delete(turnInput.harnessThread.id);
            }
            // A resume sends no new instructions, and a native one still continues the stopped request.
            if (resume === undefined) {
              yield* Ref.set(told, {
                agent: agent.nativeThreadId,
                orchestration: !compacted && (delivered.orchestration || hasXcodeMcp),
                device: !compacted && hasDeviceTools,
                browser: !compacted && hasBrowserTools,
                backgroundWait: !compacted && (delivered.backgroundWait || hasXcodeMcp),
                runtime: compacted ? undefined : delivered.runtime,
              });
            }
            if (!compacted && resume !== "native") {
              yield* Ref.set(interruptedPrompt, null);
            }
            if (!compacted) {
              yield* Ref.set(resumedAgent, resume === "native" ? agent.nativeThreadId : null);
            }
            const startedAt = yield* DateTime.now;
            const completed = yield* Deferred.make<void, never>();
            const harnessTurnId = idAllocator.derive.harnessTurn({
              driver: CursorAgentSdk.CURSOR_HARNESS,
              nativeTurnId: sdkRun.runId,
            });
            context = {
              input: turnInput,
              run: sdkRun,
              harnessTurnId,
              startedAt,
              completed,
              itemOrdinals: new Map(),
              tools: new Map(),
              subagents: new Map(),
              assistant: {
                current: null,
                nextSegment: 0,
              },
              assistantReply: new CursorTransportFailure(),
              reasoning: {
                current: null,
                nextSegment: 0,
              },
              prompt,
              message,
              runtimeInstructions,
              compacted,
              interrupted: false,
              finalized: false,
              turnEnded: false,
              stepAnswered: false,
              answerPasses: 0,
              repeatStopped: false,
              session: agent.session,
              usage: undefined,
            };
            yield* Ref.set(activeTurn, context);
            latestRunId = turnInput.runId;
            yield* emitHarnessEvent({
              type: "harness_turn.updated",
              driver: CursorAgentSdk.CURSOR_HARNESS,
              harnessTurn: harnessTurnPayload({
                context,
                status: "running",
                completedAt: null,
              }),
            });
            yield* emitHarnessThread({
              ...turnInput.harnessThread,
              harnessSessionId: session.id,
              status: "active",
              updatedAt: startedAt,
            });
            if (noticeServers.length > 0) {
              yield* emitNotice(context, cursorBlockedMcpServersNotice(noticeServers));
            }
            for (const update of pendingUpdates) {
              yield* handleInteractionUpdate(context, update);
            }

            yield* sdkRun.wait.pipe(
              Effect.flatMap((result) =>
                Effect.gen(function* () {
                  if (
                    context !== null &&
                    context.assistant.nextSegment === 0 &&
                    // A summarize run's result is the summary, not an answer.
                    !compacted &&
                    // Text from a resume that made no progress is not the turn's answer.
                    !isResumeFailureAfterTurnEnded(context, result) &&
                    result.result !== undefined &&
                    result.result.length > 0
                  ) {
                    context.assistantReply.push(result.result);
                    yield* appendTextSegment({
                      context,
                      stream: context.assistant,
                      kind: "assistant",
                      text: result.result,
                    });
                  }
                  if (context !== null && isResumeFailureAfterTurnEnded(context, result)) {
                    yield* Effect.logWarning(
                      "orchestration-v2.cursor-resume-failed-after-turn-ended",
                      {
                        harnessSessionId: input.harnessSessionId,
                        harnessThreadId: turnInput.harnessThread.id,
                        harnessTurnId,
                      },
                    );
                  }
                  if (context !== null) {
                    const transportFailure = context.assistantReply.failure;
                    const status =
                      transportFailure === undefined ? terminalStatus(context, result) : "failed";
                    yield* finalizeTurn({
                      context,
                      status,
                      ...(status === "failed"
                        ? {
                            failure:
                              transportFailure === undefined
                                ? makeHarnessFailure({
                                    cause: result.error,
                                    // makeHarnessFailure never reads a cause's own text.
                                    message: result.error?.message,
                                    class: CursorAgentSdk.isCursorUsageLimitError(result.error)
                                      ? "usage_limit"
                                      : "harness_error",
                                  })
                                : makeHarnessFailure({
                                    message: transportFailure,
                                    class: "transport_error",
                                  }),
                          }
                        : {}),
                    });
                  }
                }),
              ),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (context !== null) {
                    yield* finalizeTurn({
                      context,
                      status: context.interrupted
                        ? "interrupted"
                        : context.repeatStopped
                          ? "completed"
                          : "failed",
                      ...(context.interrupted || context.repeatStopped
                        ? {}
                        : {
                            failure: makeHarnessFailure({
                              cause,
                              message: CursorAgentSdk.isCursorAgentSdkRunnerError(cause)
                                ? CursorAgentSdk.cursorSdkFailureMessage(cause)
                                : undefined,
                              class: CursorAgentSdk.isCursorUsageLimitError(cause)
                                ? "usage_limit"
                                : "transport_error",
                            }),
                          }),
                    });
                  }
                  yield* Effect.logWarning("orchestration-v2.cursor-run-failed", {
                    harnessSessionId: input.harnessSessionId,
                    harnessThreadId: turnInput.harnessThread.id,
                    harnessTurnId,
                    cause,
                  });
                }),
              ),
              Effect.forkIn(sessionScope),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.ensuring(Effect.suspend(() => emitStartupPhase(undefined))),
              Effect.mapError(
                (cause) =>
                  new HarnessAdapter.HarnessAdapterTurnStartError({
                    driver: CursorAgentSdk.CURSOR_HARNESS,
                    threadId: turnInput.threadId,
                    harnessThreadId: turnInput.harnessThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          yield* stopBackgroundShells();
          const existing = yield* Ref.get(liveAgent);
          if (existing !== null) {
            yield* existing.session.close.pipe(Effect.ignore);
            yield* Ref.set(liveAgent, null);
          }
          yield* runner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.cursor-runner-incomplete", {
                harnessSessionId: input.harnessSessionId,
                cause,
              }),
            ),
          );
        });
        yield* Effect.addFinalizer(() => closeSession());

        const runtime: HarnessAdapter.HarnessAdapterSessionRuntime = {
          getAppliedInstructions: ({ harnessThread }) =>
            Effect.sync(() => appliedInstructions.get(harnessThread.id)),
          instanceId: adapterOptions.instanceId,
          driver: CursorAgentSdk.CURSOR_HARNESS,
          harnessSessionId: input.harnessSessionId,
          get harnessSession() {
            const phase = startupPhase ?? (nextTurnLaunches() ? "launch" : undefined);
            return phase === undefined ? session : { ...session, startupPhase: phase };
          },
          getModelContextWindow: (selection) =>
            selection.instanceId === adapterOptions.instanceId
              ? cursorContextWindowTokens(selection, adapterOptions.getModels?.() ?? [])
              : undefined,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          // closeSession stops every shell, so idle release must wait while any still runs.
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.sync(() => backgroundShells.size > 0),
          hasPendingBackgroundWorkForThread: (harnessThread) =>
            Effect.sync(() =>
              [...backgroundShells.values()].some(
                (shell) => shell.harnessThreadId === harnessThread.id,
              ),
            ),
          ensureThread: Effect.fn("CursorAdapter.ensureThread")(
            function* (threadInput: HarnessAdapter.HarnessAdapterEnsureThreadInput) {
              const opened = yield* openAgent({
                operation: "create",
                threadId: threadInput.threadId,
                modelSelection: threadInput.modelSelection,
                runtimePolicy: threadInput.runtimePolicy,
                reportLaunch: true,
              });
              const now = yield* DateTime.now;
              return makeHarnessThread({
                idAllocator,
                harnessInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                harnessSessionId: input.harnessSessionId,
                nativeThreadId: opened.nativeThreadId,
                storeCwd: opened.storeCwd,
                now,
              });
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterEnsureThreadError({
                      driver: CursorAgentSdk.CURSOR_HARNESS,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("CursorAdapter.resumeThread")(
            function* (threadInput: { readonly harnessThread: OrchestrationV2HarnessThread }) {
              const agentId = nativeThreadId(threadInput.harnessThread);
              const opened = yield* openAgent({
                operation: "resume",
                agentId,
                storeCwd: threadInput.harnessThread.nativeMetadata?.cursorStoreCwd,
                threadId: threadInput.harnessThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
                reportLaunch: true,
              });
              const now = yield* DateTime.now;
              return {
                ...threadInput.harnessThread,
                nativeMetadata: {
                  ...threadInput.harnessThread.nativeMetadata,
                  cursorStoreCwd: opened.storeCwd,
                },
                harnessSessionId: input.harnessSessionId,
                status: "idle" as const,
                updatedAt: now,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterResumeThreadError({
                      driver: CursorAgentSdk.CURSOR_HARNESS,
                      harnessSessionId: input.harnessSessionId,
                      harnessThreadId: threadInput.harnessThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          nativeTurnKept: Effect.fn("CursorAdapter.nativeTurnKept")(
            function* (keptInput: {
              readonly harnessThread: OrchestrationV2HarnessThread;
              readonly nativeTurnId: string;
            }) {
              // This session still holds the stopped request and replays it on the next turn itself.
              const interrupted = yield* Ref.get(interruptedPrompt);
              if (
                interrupted?.runId === keptInput.nativeTurnId &&
                interrupted.agent === nativeThreadId(keptInput.harnessThread)
              )
                return true;
              const agent = yield* openAgent({
                operation: "resume",
                agentId: nativeThreadId(keptInput.harnessThread),
                storeCwd: keptInput.harnessThread.nativeMetadata?.cursorStoreCwd,
                threadId: keptInput.harnessThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });
              if (agent.session.runCheckpointed === undefined) return true;
              return yield* agent.session.runCheckpointed(keptInput.nativeTurnId);
            },
            (effect, keptInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterReadThreadSnapshotError({
                      driver: CursorAgentSdk.CURSOR_HARNESS,
                      harnessThreadId: keptInput.harnessThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn,
          resumeTurn: (input) => startTurn(HarnessAdapter.resumeTurnInput(input)),
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compress" },
            }),
          steerTurn: Effect.fn("CursorAdapter.steerTurn")(
            function* (turnInput: HarnessAdapter.HarnessAdapterSteerInput) {
              const context = yield* Ref.get(activeTurn);
              if (
                context === null ||
                context.finalized ||
                context.harnessTurnId !== turnInput.harnessTurnId
              ) {
                return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  detail: `Grok Build provider turn ${turnInput.harnessTurnId} is not active.`,
                });
              }
              // The live run already has the runtime instructions from startTurn.
              const text = yield* harnessMessageTextWithAttachmentPaths({
                text: yield* resolveCursorSkillText(
                  turnInput.message.text,
                  context.input.runtimePolicy.cwd ?? undefined,
                ),
                attachments: turnInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                resolveExtractedTextPath: host.resolveExtractedTextPath,
              });
              if (text.trim().length === 0) {
                return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  detail: "Grok Build steer requires non-empty text.",
                });
              }
              // The agent answers a steer with new steps in the same run.
              context.answerPasses = 0;
              const outcome =
                context.run.steer === undefined
                  ? "revert_to_followup"
                  : yield* context.run.steer(text);
              if (outcome === "complete_delivered") {
                return;
              }
              if (context.interrupted) {
                return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  detail: "Grok Build steer was interrupted before the run could take it.",
                });
              }
              return yield* new HarnessAdapter.HarnessAdapterSteerDeclinedError({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                harnessThreadId: turnInput.harnessThread.id,
                harnessTurnId: turnInput.harnessTurnId,
              });
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "HarnessAdapterSteerDeclinedError"
                    ? cause
                    : new HarnessAdapter.HarnessAdapterSteerRunError({
                        driver: CursorAgentSdk.CURSOR_HARNESS,
                        harnessThreadId: turnInput.harnessThread.id,
                        harnessTurnId: turnInput.harnessTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          awaitBackgroundTasks: Effect.fn("CursorAdapter.awaitBackgroundTasks")(function* ({
            harnessThread,
            taskIds,
            awaited,
            needsUserAction,
          }) {
            // Cursor shows the agent a shell's id and its pid; either names it.
            const matched = [...new Set(taskIds)].filter((taskId) => {
              const shell =
                backgroundShells.get(taskId) ??
                [...backgroundShells.values()].find(
                  (shell) => shell.pid !== undefined && String(shell.pid) === taskId,
                );
              if (shell?.harnessThreadId !== harnessThread.id) return false;
              shell.awaited = awaited;
              shell.needsUserAction = awaited && needsUserAction === true;
              return true;
            });
            if (matched.length > 0) yield* publishBackgroundShells(harnessThread.id);
            return { matched };
          }),
          stopTask: (input) => Effect.asVoid(stopBackgroundShell(input)),
          stopBackgroundTask: stopBackgroundShell,
          interruptTurn: Effect.fn("CursorAdapter.interruptTurn")(
            function* (turnInput: HarnessAdapter.HarnessAdapterInterruptInput) {
              const context = yield* Ref.get(activeTurn);
              // A user Stop ends what the agent left running too; a steer leaves it alone.
              if (turnInput.requestRuntimeRestart === true) {
                if (latestRunId !== undefined) stoppedRuns.add(latestRunId);
                yield* stopBackgroundShells(turnInput.harnessThread.id);
              }
              if (context === null && turnInput.requestRuntimeRestart === true) return;
              if (context?.harnessTurnId !== turnInput.harnessTurnId) {
                return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  detail: `Grok Build provider turn ${turnInput.harnessTurnId} is not active.`,
                });
              }
              context.interrupted = true;
              yield* context.run.cancel;
              const stopped = yield* Deferred.await(context.completed).pipe(
                Effect.timeoutOption("10 seconds"),
              );
              if (Option.isSome(stopped)) {
                return;
              }
              yield* Effect.logWarning("orchestration-v2.cursor-interrupt-timeout", {
                harnessSessionId: input.harnessSessionId,
                harnessThreadId: turnInput.harnessThread.id,
                harnessTurnId: turnInput.harnessTurnId,
              });
              yield* finalizeTurn({ context, status: "interrupted" });
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterInterruptError({
                      driver: CursorAgentSdk.CURSOR_HARNESS,
                      harnessThreadId: turnInput.harnessThread.id,
                      harnessTurnId: turnInput.harnessTurnId,
                      cause,
                    }),
                ),
              ),
          ),
          respondToRuntimeRequest: (requestInput) =>
            Effect.fail(
              new HarnessAdapter.HarnessAdapterRuntimeRequestResponseError({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                requestId: requestInput.requestId,
                cause: new HarnessAdapter.HarnessAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  detail: "Cursor Agent SDK does not expose interactive approval requests.",
                }),
              }),
            ),
          readThreadSnapshot: Effect.fn("CursorAdapter.readThreadSnapshot")(
            function* (snapshotInput) {
              const requestedAgentId = nativeThreadId(snapshotInput.harnessThread);
              const agent = yield* openAgent({
                operation: "resume",
                agentId: requestedAgentId,
                storeCwd: snapshotInput.harnessThread.nativeMetadata?.cursorStoreCwd,
                threadId: snapshotInput.harnessThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });
              const messages = yield* agent.session.listMessages;
              const now = yield* DateTime.now;
              const threadId = snapshotInput.harnessThread.appThreadId ?? input.threadId;
              const projectedMessages: Array<OrchestrationV2ConversationMessage> = messages.flatMap(
                (message) => {
                  const text = textFromAgentMessage(message);
                  if (text.length === 0) {
                    return [];
                  }
                  return [
                    {
                      createdBy: message.type === "user" ? "user" : "agent",
                      creationSource: "harness",
                      id: idAllocator.derive.messageFromHarnessItem({
                        driver: CursorAgentSdk.CURSOR_HARNESS,
                        nativeItemId: message.uuid,
                      }),
                      threadId,
                      runId: null,
                      nodeId: null,
                      role: message.type,
                      text,
                      attachments: [],
                      streaming: false,
                      createdAt: now,
                      updatedAt: now,
                    },
                  ];
                },
              );
              return {
                harnessThread: {
                  ...snapshotInput.harnessThread,
                  harnessSessionId: input.harnessSessionId,
                  status: "idle" as const,
                  updatedAt: now,
                },
                messages: projectedMessages,
                runtimeRequests: [],
                harnessPayload: {
                  agentId: requestedAgentId,
                  messages,
                },
              };
            },
            (effect, snapshotInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterReadThreadSnapshotError({
                      driver: CursorAgentSdk.CURSOR_HARNESS,
                      harnessThreadId: snapshotInput.harnessThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("CursorAdapter.rollbackThread")(
            function* (rollbackInput: HarnessAdapter.HarnessAdapterRollbackThreadInput) {
              const current = yield* Ref.get(activeTurn);
              if (current !== null) {
                return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_HARNESS,
                  detail: `Cannot roll back Grok Build provider thread ${rollbackInput.harnessThread.id} while turn ${current.harnessTurnId} is active.`,
                });
              }
              const threadId = rollbackInput.harnessThread.appThreadId ?? input.threadId;
              const { target } = rollbackInput;
              // The kept turns may predate a compaction, so the instructions are sent again.
              const forgetConversation = (agent: string) =>
                Effect.all([
                  Ref.set(told, {
                    agent,
                    orchestration: false,
                    device: false,
                    browser: false,
                    backgroundWait: false,
                    runtime: undefined,
                  }),
                  Ref.set(interruptedPrompt, null),
                  Ref.set(resumedAgent, null),
                  // A shell the discarded runs left running must not wake the rewound thread.
                  stopBackgroundShells(rollbackInput.harnessThread.id),
                  // Instructions a discarded run delivered may be gone; the next turn re-sends them.
                  Effect.sync(() => {
                    deliveredInstructions.delete(rollbackInput.harnessThread.id);
                    appliedInstructions.delete(rollbackInput.harnessThread.id);
                  }),
                ]);
              const now = yield* DateTime.now;
              if (target.type === "harness_turn") {
                const keptRunId = target.harnessTurn.nativeTurnRef?.nativeId;
                if (keptRunId == null) {
                  return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_HARNESS,
                    detail: `Provider turn ${target.harnessTurn.id} has no Grok Build run id.`,
                  });
                }
                const agent = yield* openAgent({
                  operation: "resume",
                  agentId: nativeThreadId(rollbackInput.harnessThread),
                  storeCwd: rollbackInput.harnessThread.nativeMetadata?.cursorStoreCwd,
                  threadId,
                  modelSelection: input.modelSelection,
                  runtimePolicy: input.runtimePolicy,
                });
                if (agent.session.rewindAfterRun === undefined) {
                  return yield* new HarnessAdapter.HarnessAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_HARNESS,
                    detail: "This Cursor SDK session cannot rewind its conversation.",
                  });
                }
                yield* agent.session.rewindAfterRun(keptRunId);
                yield* forgetConversation(agent.nativeThreadId);
                yield* agent.session.close.pipe(Effect.ignore);
                yield* Ref.set(liveAgent, null);
                return {
                  harnessThread: {
                    ...rollbackInput.harnessThread,
                    harnessSessionId: input.harnessSessionId,
                    status: "idle" as const,
                    updatedAt: now,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }
              // The first run starts without a checkpoint, so there is nothing to rewind onto.
              const opened = yield* openAgent({
                operation: "create",
                threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });
              yield* forgetConversation(opened.nativeThreadId);
              return {
                harnessThread: {
                  ...rollbackInput.harnessThread,
                  harnessSessionId: input.harnessSessionId,
                  nativeThreadRef: {
                    driver: CursorAgentSdk.CURSOR_HARNESS,
                    nativeId: opened.nativeThreadId,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: null,
                  nativeMetadata: {
                    ...rollbackInput.harnessThread.nativeMetadata,
                    cursorStoreCwd: opened.storeCwd,
                  },
                  status: "idle" as const,
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessAdapter.HarnessAdapterRollbackThreadError({
                      driver: CursorAgentSdk.CURSOR_HARNESS,
                      harnessThreadId: rollbackInput.harnessThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: (forkInput) =>
            Effect.fail(
              new HarnessAdapter.HarnessAdapterForkThreadError({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                harnessThreadId: forkInput.sourceHarnessThread.id,
                cause: "Cursor Agent SDK does not expose native agent forks.",
              }),
            ),
        };
        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new HarnessAdapter.HarnessAdapterOpenSessionError({
                driver: CursorAgentSdk.CURSOR_HARNESS,
                harnessSessionId: input.harnessSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type CursorAdapterDriverEnv =
  | CursorAgentSdk.CursorAgentSdkRunner
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpHarnessSessions.McpHarnessSessions
  | HarnessHost.HarnessHost;
