import type {
  McpCatalogOAuthTarget,
  OrchestrationV2McpCatalogSignIn,
  ProjectMcpOAuthStatus,
  ThreadId,
} from "@xcode/contracts";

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
