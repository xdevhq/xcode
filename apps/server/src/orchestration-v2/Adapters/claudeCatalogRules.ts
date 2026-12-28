import { CATALOG_MCP_SERVER, claudeMcpToolPrefix } from "@xcode/shared/mcpApp";

import type { ClaudePermissionRule } from "./ClaudeAdapterSupport.ts";

/** Claude's name for every tool of a server in Resources; the server's own name follows it. */
export const CLAUDE_CATALOG_TOOL_PREFIX = claudeMcpToolPrefix(CATALOG_MCP_SERVER);

/**
 * Ignores case, as Claude does for `mcp__plugin_*_` rules. Not a regex: a `.*` per `*` backtracks
 * exponentially on a near miss.
 */
export function matchesClaudeWildcard(rulePattern: string, name: string): boolean {
  const value = name.toLowerCase();
  const pattern = rulePattern.toLowerCase();
  const [first = "", ...rest] = pattern.split("*");
  const last = rest.pop();
  if (last === undefined) return pattern === value;
  if (!value.startsWith(first)) return false;
  let from = first.length;
  for (const segment of rest) {
    const at = value.indexOf(segment, from);
    if (at === -1) return false;
    from = at + segment.length;
  }
  return value.length - last.length >= from && value.endsWith(last);
}

/** `mcp__my-server__tool` with its server named as Resources names it to agents: `my_server`. */
const withFoldedServer = (name: string) => {
  const toolAt = name.indexOf("__", "mcp__".length);
  const end = toolAt === -1 ? name.length : toolAt;
  return `${name.slice(0, end).replaceAll("-", "_").toLowerCase()}${name.slice(end)}`;
};

/** The server a Resources tool belongs to, as rules about that server alone would name it. */
export const claudeCatalogServerOf = (toolName: string): string | undefined =>
  toolName.startsWith(CLAUDE_CATALOG_TOOL_PREFIX)
    ? toolName.slice(CLAUDE_CATALOG_TOOL_PREFIX.length).split("__", 1)[0]
    : undefined;

export const isClaudeServerNamed = (name: string, catalogServer: string): boolean =>
  withFoldedServer(claudeMcpToolPrefix(name)) === `mcp__${catalogServer}__`;

/**
 * What the user's rules for a server say about one of its tools in Resources, where Claude knows it
 * as `mcp__xcode_catalog__<server>__<tool>`. Rules stay written as `mcp__<server>__<tool>`: that
 * is the tool's name wherever the server is set up in Claude itself, and was its name while the
 * server was kept in Settings → Tools.
 */
export function claudeCatalogToolDecision(
  toolName: string,
  rules: ReadonlyArray<ClaudePermissionRule>,
): ClaudePermissionRule["behavior"] | undefined {
  const server = claudeCatalogServerOf(toolName);
  if (server === undefined) return undefined;
  const name = `mcp__${toolName.slice(CLAUDE_CATALOG_TOOL_PREFIX.length)}`;
  const covering = new Set(
    rules
      .filter((entry) => {
        if (entry.notInEffect === true) return false;
        const [rule = "", argument] = entry.rule.split("(", 2);
        // A rule for some arguments only isn't permission for the others.
        if (!rule.startsWith("mcp__") || (argument !== undefined && entry.behavior === "allow"))
          return false;
        const folded = withFoldedServer(rule);
        return folded === `mcp__${server}` || matchesClaudeWildcard(folded, name);
      })
      .map(({ behavior }) => behavior),
  );
  return (["deny", "ask", "allow"] as const).find((behavior) => covering.has(behavior));
}
