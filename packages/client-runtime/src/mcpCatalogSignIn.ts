import type {
  McpCatalogOAuthTarget,
  OrchestrationV2McpCatalogSignIn,
  ProjectMcpOAuthStatus,
  ThreadId,
} from "@xcode/contracts";
import { msg } from "gt-i18n";

/** What Settings says about a server's sign-in, from what the environment has stored. */
export const MCP_CATALOG_SIGN_IN_LABELS: Record<ProjectMcpOAuthStatus, string> = {
  "not-required": msg("This server didn't ask for sign-in."),
  "not-connected": msg("Not signed in."),
  "authorization-pending": msg("Sign-in started. Finish it in your browser."),
  // A stored grant is all the server knows; it doesn't prove the server accepts it right now.
  connected: msg("Sign-in saved."),
  error: msg("The server wants more access than this sign-in gives. Sign in again."),
};

export const mcpCatalogSignInTarget = (
  threadId: ThreadId,
  notice: OrchestrationV2McpCatalogSignIn,
): McpCatalogOAuthTarget => ({
  projectId: notice.projectId,
  logicalServerId: notice.logicalServerId,
  transportDefinitionId: notice.transportDefinitionId,
  ...(notice.mcpCatalogSessionId === undefined
    ? {}
    : { threadId, mcpCatalogSessionId: notice.mcpCatalogSessionId }),
});

/**
 * What a sign-in notice in a chat offers now, whichever device signed in. `gone`: the server was
 * removed, or no longer signs in this way.
 */
export const mcpCatalogSignInState = (query: {
  readonly data: { readonly status: ProjectMcpOAuthStatus } | null;
  readonly error: string | null;
}): "checking" | "needed" | "open" | "signed-in" | "gone" => {
  if (query.error !== null) return "gone";
  switch (query.data?.status) {
    case undefined:
      return "checking";
    case "authorization-pending":
      return "open";
    case "connected":
      return "signed-in";
    case "not-required":
      return "gone";
    case "not-connected":
    case "error":
      return "needed";
  }
};
