import type { EnvironmentId, ToolActivityIcon } from "@xcode/contracts";
import { useMessages } from "gt-react";
import { createContext, type ReactNode, use } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

const McpServerIconsCtx = createContext<ReadonlyMap<string, ToolActivityIcon>>(new Map());

/** The environment's MCP server icons by name in lower case, which one query holds for everyone. */
export function useMcpServerIcons(environmentId: EnvironmentId): ReadonlyMap<string, string> {
  const icons = useEnvironmentQuery(
    serverEnvironment.mcpServerIcons({ environmentId, input: {} }),
    useMessages(),
  ).data?.icons;
  return new Map(Object.entries(icons ?? {}).map(([name, icon]) => [name.toLowerCase(), icon]));
}

/**
 * The environment's MCP server icons, fetched once for a whole transcript. Tool rows carry only
 * their server's name, so no row stores or resends an icon.
 */
export function McpServerIconsHarness({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  const icons = useMcpServerIcons(environmentId);
  const byName = new Map(
    [...icons].map(([name, logoUrl]) => [name, { _tag: "themed-logo" as const, logoUrl }]),
  );
  return <McpServerIconsCtx value={byName}>{children}</McpServerIconsCtx>;
}

/**
 * The icon X found for the MCP server a tool call came from, when X serves that server.
 * `sourceKey` is the call's `toolSource.key`, such as `mcp:axiom`.
 */
export function useMcpServerIcon(sourceKey: string | undefined): ToolActivityIcon | undefined {
  const icons = use(McpServerIconsCtx);
  return sourceKey?.startsWith("mcp:") ? icons.get(sourceKey.slice(4)) : undefined;
}
