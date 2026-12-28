import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ProjectMcpTransport } from "@xcode/contracts";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "@xcode/shared/mcpApp";

import { McpRedirectRefusedError } from "./mcpCredentialFetch.ts";
import {
  ProjectMcpSecretUnavailableError,
  ProjectMcpTransportConfigurationError,
} from "./ProjectMcpTransport.ts";
import * as Schema from "effect/Schema";

export const PROJECT_MCP_HANDSHAKE_TIMEOUT_MS = 15_000;

const isSecretUnavailable = Schema.is(ProjectMcpSecretUnavailableError);
const isRedirectRefused = Schema.is(McpRedirectRefusedError);
const isTransportConfigurationError = Schema.is(ProjectMcpTransportConfigurationError);

export const connectProjectMcp = async (
  transport: Omit<Transport, "sessionId">,
  /** Whether results can be shown in the server's own app. Some leave text out where they can. */
  showsApps = false,
): Promise<Client> => {
  const client = new Client(
    { name: "xcode-catalog-gateway", version: "1" },
    showsApps
      ? {
          capabilities: {
            extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
          },
        }
      : {},
  );
  try {
    await client.connect(transport, { timeout: PROJECT_MCP_HANDSHAKE_TIMEOUT_MS });
    return client;
  } catch (cause) {
    await transport.close().catch(() => undefined);
    throw new Error("MCP upstream handshake failed.", { cause });
  }
};

const httpHint = (status: number, transport: ProjectMcpTransport["type"]): string => {
  if (status === 401 || status === 403) return " Check the server's credentials.";
  if (status === 404) return " Check the server's URL and path.";
  if (status === 405)
    return transport === "legacy-sse"
      ? " The server may need the Streamable HTTP transport."
      : transport === "streamable-http"
        ? " The server may need the legacy SSE transport."
        : "";
  return "";
};

const causesOf = (cause: unknown): ReadonlyArray<unknown> => {
  const errors: Array<unknown> = [];
  for (let current = cause; current !== undefined && errors.length < 8;) {
    errors.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return errors;
};

const httpStatusOf = (error: unknown): number | undefined =>
  (error instanceof StreamableHTTPError || error instanceof SseError) &&
  typeof error.code === "number" &&
  error.code >= 100
    ? error.code
    : undefined;

/** Whether the server refused the request for want of a sign-in, or of one with more access. */
export const needsProjectMcpSignIn = (cause: unknown, transport: ProjectMcpTransport): boolean => {
  if (transport.type === "stdio" || transport.authorization.type !== "oauth") return false;
  const status = causesOf(cause)
    .map(httpStatusOf)
    .find((code) => code !== undefined);
  return status === 401 || status === 403;
};

/**
 * A user-facing account of why a connection failed. Upstream messages can echo
 * request data, so only the known secret values are scrubbed from any text kept.
 */
export const describeProjectMcpFailure = (
  cause: unknown,
  transport: ProjectMcpTransport,
  secretValues: Iterable<string> = [],
  /** Off when a secret could be in the text that is not in `secretValues`, such as an OAuth token. */
  includeDetail = true,
): string => {
  const errors = causesOf(cause);
  for (const error of errors) {
    if (isSecretUnavailable(error))
      return "A stored secret for this server is unavailable. Enter it again.";
    if (isTransportConfigurationError(error) || isRedirectRefused(error)) return error.message;
    const status = httpStatusOf(error);
    if (status !== undefined) {
      if (transport.type !== "stdio" && transport.authorization.type === "oauth") {
        if (status === 401) return "Sign in to this server in Settings → Resources first.";
        if (status === 403)
          return "The server refused this sign-in. Sign in again with an account that has access.";
      }
      return `HTTP ${status} from upstream.${httpHint(status, transport.type)}`;
    }
    if (error instanceof McpError && error.code === ErrorCode.RequestTimeout)
      return `The server didn't answer within ${PROJECT_MCP_HANDSHAKE_TIMEOUT_MS / 1000} seconds.`;
    if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed)
      return transport.type === "stdio"
        ? "The command exited or closed its connection."
        : "The server closed the connection.";
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (transport.type === "stdio" && code === "ENOENT")
      return transport.cwd === undefined
        ? `Command not found: ${transport.command}`
        : `Command or working directory not found: ${transport.command} in ${transport.cwd}`;
    if (transport.type === "stdio" && code === "EACCES")
      return `Command isn't executable: ${transport.command}`;
    if (code === "ECONNREFUSED") return "Connection refused. Check that the server is running.";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "Couldn't resolve the server's host.";
  }
  if (!includeDetail) return "Couldn't connect to the MCP server.";
  const innermost = errors.findLast((error) => error instanceof Error);
  let detail = innermost instanceof Error ? innermost.message : "";
  for (const value of secretValues)
    if (value.length > 0) detail = detail.replaceAll(value, "[redacted]");
  detail = detail.trim().slice(0, 300);
  return detail.length > 0
    ? `Couldn't connect to the MCP server: ${detail}`
    : "Couldn't connect to the MCP server.";
};
