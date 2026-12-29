import {
  DEFAULT_SERVER_SETTINGS,
  HarnessDriverKind,
  HarnessInstanceId,
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { agentOwnMcpServers } from "./agentMcpServers.ts";
import { isAgentMcpServerInXcode } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInXcode", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["xcode", new Set(["xcode-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInXcode(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInXcode(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("pairs each variable once, ignoring case only in HTTP header names", () => {
    type Variable = { name: string; value: string; sensitive: boolean };
    const http = (headers: ReadonlyArray<Variable>) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const stdio = (env: ReadonlyArray<Variable>) => ({
      type: "stdio" as const,
      command: "node",
      args: [],
      env,
    });
    const v = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
    const cases = [
      [
        http([v("Authorization", "", true), v("X-Key", "${KEY}")]),
        http([v("authorization", "", true), v("x-key", "${KEY}")]),
        true,
      ],
      [http([v("X-Key", "${KEY}")]), http([v("x-key", "${OTHER}")]), false],
      [http([v("X", "one"), v("x", "one")]), http([v("x", "one"), v("X", "two")]), false],
      [http([v("X", "", true), v("x", "two")]), http([v("X", "one"), v("x", "two")]), true],
      [stdio([v("API_KEY", "${API_KEY}")]), stdio([v("api_key", "${API_KEY}")]), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerInXcode(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
    }
  });
});

describe("agentOwnMcpServers", () => {
  const server = (name: string, driver: string, url: string): AgentMcpServer => ({
    name,
    transport: { type: "http", url, headers: [] },
    valuesToEnter: [],
    dropped: [],
    sources: [{ driver: HarnessDriverKind.make(driver), agent: driver, file: "config" }],
  });

  it("lists each name once, problems first, and switches only what an agent can leave out", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledAgentMcpServers: ["parts", "from-a-plugin"],
    };
    const failure = {
      name: "tickets",
      canDisable: true,
      definedBy: "agent" as const,
      projectId: null,
      instanceId: HarnessInstanceId.make("codex"),
      harness: "Codex",
    };
    const rows = agentOwnMcpServers(
      [
        server("desk", "claudeAgent", "https://desk.example/mcp"),
        server("desk", "codex", "https://other.example/mcp"),
        server("grok.only", "grok", "https://grok.example/mcp"),
        server("dotted.name", "codex", "https://dotted.example/mcp"),
        server("parts", "claudeAgent", "https://parts.example/mcp"),
      ],
      settings,
      [failure],
    );
    expect(rows.map(({ name, on, canSwitch }) => [name, on, canSwitch])).toEqual([
      ["tickets", true, true],
      ["desk", true, true],
      ["dotted.name", true, false],
      ["from-a-plugin", false, true],
      ["grok.only", true, false],
      ["parts", false, true],
    ]);
    expect(rows[1]!.addresses).toEqual(["https://desk.example/mcp", "https://other.example/mcp"]);
  });
});
