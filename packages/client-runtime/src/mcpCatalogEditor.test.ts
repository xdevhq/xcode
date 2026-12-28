import {
  EnvironmentId,
  McpCatalogOverrideId,
  McpDefinitionId,
  McpServerId,
  ProjectId,
  type McpCatalogDefinition,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agentServersToImport,
  createMcpCatalogEditor,
  mcpEditorConflict,
  mcpOverrideFormFor,
  mcpServerFormFor,
  reloadMcpEditor,
  type McpWriteBaseline,
} from "./mcpCatalogEditor.ts";
import { mcpCatalogRows } from "./mcpCatalogForms.ts";

const definition: McpCatalogDefinition = {
  definitionId: McpDefinitionId.make("definition"),
  logicalServerId: McpServerId.make("docs"),
  scope: "global",
  scopeId: "environment",
  name: "Docs" as never,
  transport: {
    type: "streamable-http",
    url: "https://docs.example/mcp",
    headers: [],
    authorization: { type: "none" },
  },
  enabled: true,
  harnessInstanceIds: [],
  allHarnesses: true,
  revision: 1,
};
const project: McpWriteBaseline = {
  scope: "project",
  scopeId: ProjectId.make("project"),
  revision: 3,
};
const [inherited] = mcpCatalogRows({ inherited: [definition], own: [], overrides: [] });

/** Answers each command in turn and keeps what it was sent. */
function editor(answers: Readonly<Record<string, unknown>>) {
  const sent: Array<readonly [string, unknown]> = [];
  const commands = {
    write: { label: "write" },
    secretPrepare: { label: "secret" },
    testConnection: { label: "test" },
  };
  return {
    sent,
    ...createMcpCatalogEditor({
      environmentId: EnvironmentId.make("environment"),
      commands: commands as never,
      run: async (command, input) => {
        sent.push([command.label, (input as unknown as { input: unknown }).input]);
        return command.label in answers
          ? { ok: true, value: answers[command.label] as never }
          : { ok: false };
      },
      newId: () => "new-id",
    }),
  };
}

describe("MCP catalog editor", () => {
  it("saves a typed secret as a reference, against the revision the editor opened on", async () => {
    const { newServer, save, sent } = editor({ secret: { secretRef: "ref" }, write: {} });
    const target = newServer(project);
    const form = {
      ...mcpServerFormFor(target, null),
      name: "Desk",
      url: "https://desk.example/mcp",
      headers: [
        {
          rowId: "key",
          name: "X-Key",
          credential: { kind: "new-secret", name: "X-Key", value: "typed" } as const,
        },
      ],
    };
    expect(await save(target, form)).toEqual({ ok: true, value: undefined });
    expect(sent).toMatchObject([
      ["secret", { scopeId: "project", expectedRevision: 3, logicalServerId: "new-id" }],
      [
        "write",
        {
          expectedRevision: 3,
          operation: {
            type: "create",
            logicalServerId: "new-id",
            definition: { transport: { headers: [{ credential: { secretRef: "ref" } }] } },
          },
        },
      ],
    ]);
    // A secret the server didn't take is reported by the command, and nothing is written.
    const refused = editor({ write: {} });
    expect(await refused.save(target, form)).toEqual({ ok: false, error: null });
    expect(refused.sent.map(([command]) => command)).toEqual(["secret"]);
  });

  it("an override that changes nothing is removed, or never written", async () => {
    const { saveOverride, sent } = editor({ write: {} });
    const target = { kind: "override", baseline: project, row: inherited! } as const;
    const form = mcpOverrideFormFor(inherited!);
    expect((await saveOverride(target, form)).ok).toBe(true);
    expect(sent).toEqual([]);
    const id = McpCatalogOverrideId.make("override");
    const row = {
      ...inherited!,
      override: {
        id,
        scope: "project",
        scopeId: "project",
        targetId: definition.logicalServerId,
        enabled: false,
      },
    } as const;
    await saveOverride({ ...target, row: row as never }, form);
    expect(sent).toMatchObject([
      ["write", { operation: { type: "remove-override", overrideId: id } }],
    ]);
  });

  it("notices what changed under an open editor and picks up the newer version", () => {
    const target = { kind: "override", baseline: project, row: inherited! } as const;
    const newer = { ...project, revision: 4 };
    expect(mcpEditorConflict(target, project, [inherited!])).toBeNull();
    expect(mcpEditorConflict(target, newer, [inherited!])).toMatch(/changed elsewhere/);
    expect(mcpEditorConflict(target, newer, [])).toMatch(/removed elsewhere/);
    expect(mcpEditorConflict(target, null, [inherited!])).toMatch(/isn't editable/);
    expect(reloadMcpEditor(target, newer, [inherited!])).toEqual({ ...target, baseline: newer });
    expect(reloadMcpEditor(target, newer, [])).toBeNull();
  });

  it("lists agents' servers that can be imported before those that can't", () => {
    const server = (name: string, url: string, headers: ReadonlyArray<string> = []) => ({
      name,
      transport: {
        type: "http" as const,
        url,
        headers: headers.map((header) => ({ name: header, value: "", sensitive: true })),
      },
      valuesToEnter: [],
      dropped: [],
      sources: [],
    });
    const rows = agentServersToImport(
      [
        server("docs", "https://docs.example/mcp"),
        server("nas", "http://nas.example/mcp", ["X-Key"]),
        server("open-nas", "http://nas.example/open"),
        server("zoo", "https://zoo.example/mcp"),
      ],
      [definition.transport],
      {},
    );
    expect(rows.map(({ server: { name }, status }) => [name, status])).toEqual([
      ["open-nas", null],
      ["zoo", null],
      ["docs", "Added"],
      ["nas", "Needs an https:// address for its headers"],
    ]);
  });
});
