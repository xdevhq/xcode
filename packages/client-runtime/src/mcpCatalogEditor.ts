import {
  isManagedSettingPath,
  McpCatalogOverrideId,
  McpServerId,
  type AgentMcpServer,
  type EnvironmentId,
  type McpCatalogDefinition,
  type McpCatalogTestConnectionResult,
  type McpCatalogTransportInput,
  type McpCatalogWriteInput,
  type McpServerConfig,
  type ProjectMcpTransport,
  type ServerConfig,
} from "@xcode/contracts";
import * as Redacted from "effect/Redacted";
import { mSource, msg, type M } from "gt-i18n";

import {
  agentServerLeftOut,
  canImportAgentServer,
  EMPTY_MCP_SERVER_FORM,
  isAgentServerInResources,
  mcpDefinitionInputFromForm,
  mcpFormFromAgentServer,
  mcpFormFromDefinition,
  mcpOverrideFieldsFromRow,
  mcpOverrideInput,
  mcpOverridePatchFromFields,
  mcpTestTransportInputFromForm,
  mcpToggleOperation,
  mcpTransportInputFromForm,
  prepareMcpFormSecrets,
  withNewCredentialValues,
  type McpCatalogRow,
  type McpOverrideFields,
  type McpServerForm,
} from "./mcpCatalogForms.ts";
import type { createMcpCatalogEnvironmentAtoms } from "./state/mcpCatalog.ts";
import type { AtomCommand } from "./state/runtime.ts";
import { formatAgentSourcesCompact, isAgentMcpServerInXcode } from "./toolsSettings.ts";

/** The scope and revision an editor opened against; its save never uses a newer one. */
export interface McpWriteBaseline {
  readonly scope: "global" | "project" | "session";
  readonly scopeId: string;
  readonly revision: number;
}

/** What an open editor is for. */
export type McpEditorTarget =
  | {
      readonly kind: "create";
      readonly baseline: McpWriteBaseline;
      /** Chosen up front so prepared secrets are bound to the server they are saved with. */
      readonly logicalServerId: McpServerId;
      readonly imported?: AgentMcpServer;
    }
  | {
      readonly kind: "edit";
      readonly baseline: McpWriteBaseline;
      readonly definition: McpCatalogDefinition;
    }
  | { readonly kind: "override"; readonly baseline: McpWriteBaseline; readonly row: McpCatalogRow };

export type McpServerTarget = Exclude<McpEditorTarget, { readonly kind: "override" }>;
export type McpOverrideTarget = Extract<McpEditorTarget, { readonly kind: "override" }>;

export interface McpOverrideForm {
  readonly fields: McpOverrideFields;
  /** The replacement connection, used only when `replaceTransport` is on. */
  readonly server: McpServerForm;
  readonly replaceTransport: boolean;
}

/** `error` is null when the command that failed was already reported by `run`. */
export type McpEditorResult<A = void> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: string | null };

const done: McpEditorResult = { ok: true, value: undefined };
const reported = { ok: false, error: null } as const;

type McpCatalogCommands = Pick<
  ReturnType<typeof createMcpCatalogEnvironmentAtoms>,
  "write" | "secretPrepare" | "testConnection"
>;

/** The writes Settings makes to an environment's, a project's or a thread's MCP servers. */
export function createMcpCatalogEditor(options: {
  readonly environmentId: EnvironmentId;
  readonly commands: McpCatalogCommands;
  /** Runs a command and shows its failure where the caller wants it. */
  readonly run: <W, A, E>(
    command: AtomCommand<W, A, E>,
    input: W,
  ) => Promise<{ readonly ok: true; readonly value: A } | { readonly ok: false }>;
  readonly newId: () => string;
  readonly resolve?: M;
}) {
  const { environmentId, commands, run, newId, resolve = mSource } = options;

  const write = async (
    { scope, scopeId, revision }: McpWriteBaseline,
    operation: McpCatalogWriteInput["operation"],
  ): Promise<McpEditorResult> => {
    const result = await run(commands.write, {
      environmentId,
      input: { scope, scopeId, expectedRevision: revision, operation },
    });
    return result.ok ? done : reported;
  };

  /** Exchanges typed values for one-use references bound to this exact write. */
  const prepareSecrets = async (
    baseline: McpWriteBaseline,
    logicalServerId: McpServerId,
    form: McpServerForm,
  ): Promise<McpEditorResult<McpServerForm>> => {
    const { scope, scopeId, revision } = baseline;
    const prepared = await prepareMcpFormSecrets(
      form,
      async (value) => {
        const result = await run(commands.secretPrepare, {
          environmentId,
          input: {
            scope,
            scopeId,
            expectedRevision: revision,
            logicalServerId,
            secret: Redacted.make(value),
          },
        });
        return result.ok ? result.value.secretRef : null;
      },
      resolve,
    );
    return prepared.ok ? prepared : { ok: false, error: prepared.error || null };
  };

  return {
    save: async (target: McpServerTarget, form: McpServerForm): Promise<McpEditorResult> => {
      const logicalServerId =
        target.kind === "create" ? target.logicalServerId : target.definition.logicalServerId;
      const prepared = await prepareSecrets(target.baseline, logicalServerId, form);
      if (!prepared.ok) return prepared;
      const input = mcpDefinitionInputFromForm(prepared.value, resolve);
      if (!input.ok) return input;
      return write(target.baseline, {
        type: target.kind === "edit" ? "update" : "create",
        logicalServerId,
        definition: input.value,
      });
    },

    /** Connects with the form's unsaved connection; typed values are used once and not stored. */
    test: async (
      target: McpServerTarget,
      form: McpServerForm,
    ): Promise<McpEditorResult<McpCatalogTestConnectionResult>> => {
      const transport = mcpTestTransportInputFromForm(form, resolve);
      if (!transport.ok) return transport;
      const result = await run(commands.testConnection, {
        environmentId,
        input: {
          scope: target.baseline.scope,
          scopeId: target.baseline.scopeId,
          ...(target.kind === "edit"
            ? {
                existing: {
                  logicalServerId: target.definition.logicalServerId,
                  definitionId: target.definition.definitionId,
                },
              }
            : {}),
          transport: transport.value,
        },
      });
      return result.ok ? result : reported;
    },

    saveOverride: async (
      { baseline, row }: McpOverrideTarget,
      form: McpOverrideForm,
    ): Promise<McpEditorResult> => {
      if (baseline.scope === "global") return reported;
      let transport: McpCatalogTransportInput | null = null;
      if (form.replaceTransport) {
        const prepared = await prepareSecrets(
          baseline,
          row.definition.logicalServerId,
          form.server,
        );
        if (!prepared.ok) return prepared;
        const input = mcpTransportInputFromForm(prepared.value, resolve);
        if (!input.ok) return input;
        transport = input.value;
      }
      const patch = mcpOverridePatchFromFields(form.fields);
      // Nothing pinned is no override: follow the definition entirely.
      if (transport === null && Object.values(patch).every((value) => value === null))
        return row.override === null
          ? done
          : write(baseline, { type: "remove-override", overrideId: row.override.id });
      const override = mcpOverrideInput({
        scope: baseline.scope,
        scopeId: baseline.scopeId,
        row,
        patch: { ...patch, transport },
        newId: McpCatalogOverrideId.make(newId()),
        resolve,
      });
      if (!override.ok) return override;
      return write(baseline, { type: "put-override", override: override.value });
    },

    toggle: async (baseline: McpWriteBaseline, row: McpCatalogRow): Promise<McpEditorResult> => {
      const operation = mcpToggleOperation({
        scope: baseline.scope,
        scopeId: baseline.scopeId,
        row,
        newOverrideId: McpCatalogOverrideId.make(newId()),
      });
      return operation.ok ? write(baseline, operation.value) : operation;
    },

    removeOverride: async (
      baseline: McpWriteBaseline,
      { override }: McpCatalogRow,
    ): Promise<McpEditorResult> =>
      override === null
        ? done
        : write(baseline, { type: "remove-override", overrideId: override.id }),

    remove: (baseline: McpWriteBaseline, { definition }: McpCatalogRow) =>
      write(baseline, { type: "remove", logicalServerId: definition.logicalServerId }),

    newServer: (baseline: McpWriteBaseline, imported?: AgentMcpServer): McpServerTarget => ({
      kind: "create",
      baseline,
      logicalServerId: McpServerId.make(newId()),
      ...(imported === undefined ? {} : { imported }),
    }),
  };
}

const editedServerId = (target: Exclude<McpEditorTarget, { readonly kind: "create" }>) =>
  target.kind === "edit"
    ? target.definition.logicalServerId
    : target.row.definition.logicalServerId;

/**
 * Remounts an editor on the newer version of an existing server. A new server has nothing stored
 * to replace, so its typed form stays.
 */
export const mcpEditorKey = (target: McpEditorTarget): string =>
  target.kind === "create"
    ? JSON.stringify([target.kind, target.logicalServerId])
    : JSON.stringify([target.kind, target.baseline, editedServerId(target)]);

/** Why an open editor can't save over what is there now, or null. */
export function mcpEditorConflict(
  target: McpEditorTarget,
  baseline: McpWriteBaseline | null,
  rows: ReadonlyArray<McpCatalogRow>,
): string | null {
  if (baseline === null || baseline.scope !== target.baseline.scope)
    return msg("This destination isn't editable anymore.");
  if (baseline.scopeId !== target.baseline.scopeId)
    return msg("This thread started a new MCP session since you opened this.");
  if (
    target.kind !== "create" &&
    !rows.some((row) => row.definition.logicalServerId === editedServerId(target))
  )
    return msg(
      "This server was removed elsewhere. Your changes are kept here; close to discard them.",
    );
  if (baseline.revision !== target.baseline.revision)
    return msg(
      "These servers changed elsewhere since you opened this. Saving would be rejected; reload to start from the current version.",
    );
  return null;
}

/** The same editor on what is there now, or null when its server is gone. */
export function reloadMcpEditor(
  target: McpEditorTarget,
  baseline: McpWriteBaseline,
  rows: ReadonlyArray<McpCatalogRow>,
): McpEditorTarget | null {
  if (target.kind === "create") return { ...target, baseline };
  const row = rows.find(
    (candidate) =>
      candidate.inherited === (target.kind === "override") &&
      candidate.definition.logicalServerId === editedServerId(target),
  );
  if (row === undefined) return null;
  return target.kind === "edit"
    ? { kind: "edit", baseline, definition: row.definition }
    : { kind: "override", baseline, row };
}

/**
 * What an editor starts with. A new server goes to every harness, and only an environment that can
 * detect a sign-in is asked to.
 */
export function mcpServerFormFor(
  target: McpServerTarget,
  config: Pick<ServerConfig, "environment" | "harnesses"> | null | undefined,
): McpServerForm {
  if (target.kind === "edit") return mcpFormFromDefinition(target.definition);
  return {
    ...(target.imported === undefined
      ? EMPTY_MCP_SERVER_FORM
      : mcpFormFromAgentServer(target.imported)),
    allHarnesses: true,
    // For an environment that predates "all", which delivers to these.
    harnessInstanceIds: (config?.harnesses ?? []).map(({ instanceId }) => instanceId),
    authorization: {
      type: config?.environment.capabilities.mcpSignInDetection === true ? "detect" : "none",
    },
  };
}

export function mcpOverrideFormFor(row: McpCatalogRow): McpOverrideForm {
  const own = row.override?.transport;
  return {
    fields: mcpOverrideFieldsFromRow(row),
    server:
      own === undefined
        ? withNewCredentialValues(mcpFormFromDefinition(row.definition))
        : mcpFormFromDefinition({ ...row.definition, transport: own }),
    replaceTransport: own !== undefined,
  };
}

/**
 * The agent's own server that importing can turn off, so its tools don't come twice. It is switched
 * for the whole environment, not for one project; and Codex splits its settings' keys at dots, so
 * it can't switch one with a dot in its name.
 */
export function replaceableAgentServer(
  target: McpEditorTarget,
  config: Pick<ServerConfig, "environment" | "managedPolicy"> | null | undefined,
): string | null {
  if (target.kind !== "create" || target.imported === undefined) return null;
  const { name } = target.imported;
  return target.baseline.scope === "global" &&
    !name.includes(".") &&
    config?.environment.capabilities.agentMcpServerUpdates === true &&
    !isManagedSettingPath(config.managedPolicy, "disabledAgentMcpServers")
    ? name
    : null;
}

/** Servers from agents' own configs, those that can be imported first. */
export function agentServersToImport(
  servers: ReadonlyArray<AgentMcpServer>,
  /** What Resources already has where the picked one would go. */
  transports: ReadonlyArray<ProjectMcpTransport>,
  /** The servers settings.json still holds. */
  configs: Readonly<Record<string, McpServerConfig>>,
) {
  const rows = servers.map((server) => ({
    server,
    address:
      server.transport?.type === "stdio"
        ? [server.transport.command, ...server.transport.args].join(" ")
        : (server.legacySse?.url ?? server.transport?.url ?? ""),
    from: formatAgentSourcesCompact(server.sources),
    /** Why it can't be picked, or null. */
    status: isAgentServerInResources(server, transports)
      ? msg("Added")
      : isAgentMcpServerInXcode(server, configs)
        ? msg("Waiting to be moved here")
        : canImportAgentServer(server)
          ? null
          : msg("Needs an https:// address for its headers"),
  }));
  return rows.sort(
    (left, right) =>
      Number(left.status !== null) - Number(right.status !== null) ||
      left.server.name.localeCompare(right.server.name),
  );
}

/** Where an imported server came from, what to enter again and what stays behind. */
export function agentServerImportNote(server: AgentMcpServer, resolve: M = mSource): string {
  const source = formatAgentSourcesCompact(server.sources);
  const names = server.valuesToEnter.join(", ");
  const settings = agentServerLeftOut(server).join(", ");
  return [
    resolve(msg`From ${{ source }}.`),
    ...(names === ""
      ? []
      : [
          resolve(
            msg`Enter again: ${{ names }}. X Code doesn't read secrets from an agent's config.`,
          ),
        ]),
    ...(settings === "" ? [] : [resolve(msg`Not imported: ${{ settings }}.`)]),
  ].join(" ");
}
