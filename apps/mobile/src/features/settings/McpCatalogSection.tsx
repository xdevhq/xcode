import { useAtomValue } from "@effect/atom-react";
import {
  createMcpCatalogEditor,
  mcpEditorConflict,
  mcpEditorKey,
  reloadMcpEditor,
  replaceableAgentServer,
  type McpEditorResult,
  type McpEditorTarget,
  type McpWriteBaseline,
} from "@xcode/client-runtime/mcp-catalog-editor";
import {
  changesInheritedMcpServers,
  mcpApplicationSummary,
  mcpCatalogLock,
  mcpCatalogRowLock,
  type McpCatalogRow,
} from "@xcode/client-runtime/mcp-catalog-forms";
import {
  MCP_CATALOG_SIGN_IN_LABELS,
  mcpCatalogSignInState,
} from "@xcode/client-runtime/mcp-catalog-sign-in";
import { resolveHarnessInstanceDisplayName } from "@xcode/client-runtime/state/harness-instance-display";
import {
  AuthHarnessesManageScope,
  type AgentMcpServer,
  type EnvironmentId,
  type McpCatalogOAuthTarget,
  type McpCatalogSnapshot,
} from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { McpServerIcon } from "../../components/McpServerIcon";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { mcpCatalogEnvironment } from "../../state/resources";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpCatalogSignInSheet } from "../threads/McpCatalogSignInSheet";
import { useMcpServerIcons } from "../threads/McpServerIconsContext";
import { WorkBlock, WorkText } from "../work/WorkParts";
import { QueryFailure, RowMenu } from "./components/ResourceParts";
import { AgentMcpServers } from "./AgentMcpServers";
import type { MobileResourceTarget } from "./managedResourceActions";
import { McpCatalogImportSheet } from "./McpCatalogImportSheet";
import { McpCatalogOverrideSheet, McpCatalogServerSheet } from "./McpCatalogSheets";
import { McpServersNotMoved } from "./McpServersNotMoved";
import { useMcpCatalogView, useMcpCommand } from "./useMcpCatalog";

const SESSION_RESET = "session-reset";

/** The MCP servers of an environment, a project or a thread, and everything that changes them. */
export function McpCatalogSection({ target }: { readonly target: MobileResourceTarget }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId } = target;
  const threadId = target.thread?.threadId ?? null;
  const { rows, baseline, snapshot, session, failed, refresh } = useMcpCatalogView({
    environmentId,
    projectId,
    threadId,
  });
  const config = useEnvironmentServerConfig(environmentId);
  const canWrite = useAtomValue(mcpCatalogEnvironment.write.permissionAtom(environmentId));
  const canTest = useAtomValue(mcpCatalogEnvironment.testConnection.permissionAtom(environmentId));
  const canReset = useAtomValue(mcpCatalogEnvironment.sessionReset.permissionAtom(environmentId));
  const canReadAgents = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const icons = useMcpServerIcons(environmentId);
  const runner = useMcpCommand();
  // Its own, so a test that outlives the sheet never blocks or reports into the list.
  const testRunner = useMcpCommand();
  const [editing, setEditing] = useState<McpEditorTarget | null>(null);
  const [importing, setImporting] = useState(false);

  const harnesses = (config?.harnesses ?? []).map((harness) => ({
    id: harness.instanceId,
    label: resolveHarnessInstanceDisplayName(harness),
    enabled: harness.enabled,
  }));
  const listLock = mcpCatalogLock(config?.managedPolicy);
  const writable = canWrite && baseline !== null && listLock === null;
  const sessionScope = baseline?.scope === "session";
  const editorFor = (key: string, commands = runner) =>
    createMcpCatalogEditor({
      environmentId,
      commands: mcpCatalogEnvironment,
      run: (command, input) => commands.run(key, command, input),
      newId: uuidv4,
      resolve: m,
    });
  /** Shows why a write failed at `key` and reads back what is there now. */
  const settle = async (key: string, write: Promise<McpEditorResult>) => {
    const result = await write;
    if (!result.ok && result.error !== null) runner.fail(key, result.error);
    refresh();
    return result.ok;
  };
  const rowWrite = (
    row: McpCatalogRow,
    write: (
      editor: ReturnType<typeof createMcpCatalogEditor>,
      against: McpWriteBaseline,
    ) => Promise<McpEditorResult>,
  ) => {
    const key = row.definition.definitionId;
    if (baseline !== null) void settle(key, write(editorFor(key), baseline));
  };
  const openNew = (imported?: AgentMcpServer) => {
    if (baseline !== null) setEditing(editorFor("editor").newServer(baseline, imported));
  };
  const act = (row: McpCatalogRow, action: RowAction) => {
    if (baseline === null) return;
    switch (action) {
      case "edit":
        setEditing({ kind: "edit", baseline, definition: row.definition });
        return;
      case "override":
        setEditing({ kind: "override", baseline, row });
        return;
      case "toggle":
        rowWrite(row, (editor, against) => editor.toggle(against, row));
        return;
      case "remove-override":
        rowWrite(row, (editor, against) => editor.removeOverride(against, row));
        return;
      case "remove":
        void Dialog.confirm({
          title: gt`Remove ${{ server: row.name }}?`,
          message: gt`Threads stop using it right away. Its stored secrets and sign-in are deleted.`,
          confirmText: gt`Remove`,
          destructive: true,
          onConfirm: () => rowWrite(row, (editor, against) => editor.remove(against, row)),
        });
    }
  };
  const summary = snapshot === null ? null : mcpApplicationSummary(snapshot, m);

  const sheet = {
    environmentId,
    config,
    harnesses,
    saving: runner.busy,
    problem: runner.failureFor("editor"),
    conflict: editing === null ? null : mcpEditorConflict(editing, baseline, rows ?? []),
    onReload: () => {
      if (editing !== null && baseline !== null)
        setEditing(reloadMcpEditor(editing, baseline, rows ?? []));
    },
    onClose: () => setEditing(null),
  };
  return (
    <View className="gap-5">
      {failed !== null && failed.error !== null ? (
        <QueryFailure message={failed.error} onRetry={failed.refresh} />
      ) : null}
      {summary !== null ? (
        <ListSection
          title={gt`This thread's session`}
          problem={runner.failureFor(SESSION_RESET)}
          {...(summary.detail === undefined ? {} : { footer: summary.detail })}
        >
          <ListRowLayout label={summary.label} />
          {sessionScope && changesInheritedMcpServers(rows ?? []) ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Use project servers again`}
              disabled={!canReset || runner.busy}
              onPress={() => {
                if (snapshot === null || session.data === null || threadId === null) return;
                void runner
                  .run(SESSION_RESET, mcpCatalogEnvironment.sessionReset, {
                    environmentId,
                    input: {
                      threadId,
                      mcpCatalogSessionId: snapshot.catalogSessionId,
                      expectedRevision: session.data.revision,
                    },
                  })
                  .then(session.refresh);
              }}
            />
          ) : null}
        </ListSection>
      ) : threadId !== null && rows !== null ? (
        <WorkText muted>
          <T>
            This thread's agent hasn't run yet, so these are its project's servers. You can change
            them for this thread once it has.
          </T>
        </WorkText>
      ) : null}
      <ListSection
        title={gt`MCP servers`}
        {...(listLock === null ? {} : { footer: m(listLock) })}
        trailing={
          writable ? (
            <Button
              label={gt({ context: "adds a server" })`New`}
              tone="text"
              icon="plus"
              onPress={() => openNew()}
            />
          ) : undefined
        }
      >
        {rows === null || rows.length === 0 ? (
          <WorkBlock>
            <WorkText muted>
              {rows === null ? (
                <T>Loading MCP servers…</T>
              ) : (
                <T>No MCP servers yet. Agents get the ones you add here.</T>
              )}
            </WorkText>
          </WorkBlock>
        ) : null}
        {(rows ?? []).map((row) => (
          <ServerRow
            key={row.definition.definitionId}
            environmentId={environmentId}
            row={row}
            icon={icons.get(row.name.toLowerCase())}
            oauthTarget={oauthTargetFor(target, row, sessionScope ? snapshot : null)}
            harnessLabel={(id) => harnesses.find((harness) => harness.id === id)?.label ?? id}
            lock={mcpCatalogRowLock(row, config?.managedPolicy)}
            writable={writable && !runner.busy}
            saving={runner.pendingKey === row.definition.definitionId}
            problem={runner.failureFor(row.definition.definitionId)}
            sessionScope={sessionScope}
            onAction={(action) => act(row, action)}
          />
        ))}
        {threadId === null && canReadAgents ? (
          <ListActionRow
            icon="tray.and.arrow.down"
            label={gt`Import from your agents`}
            disabled={!writable}
            onPress={() => setImporting(true)}
          />
        ) : null}
      </ListSection>
      {threadId === null ? (
        <McpServersNotMoved environmentId={environmentId} projectId={projectId} />
      ) : null}
      {threadId === null && projectId === null && canReadAgents ? (
        <AgentMcpServers environmentId={environmentId} />
      ) : null}
      {importing ? (
        <McpCatalogImportSheet
          environmentId={environmentId}
          transports={(rows ?? []).map((row) => row.transport)}
          onClose={(picked) => {
            setImporting(false);
            if (picked !== null) openNew(picked);
          }}
        />
      ) : null}
      {editing === null ? null : editing.kind === "override" ? (
        <McpCatalogOverrideSheet
          key={mcpEditorKey(editing)}
          {...sheet}
          row={editing.row}
          scope={editing.baseline.scope === "session" ? "thread" : "project"}
          onSave={(form) => settle("editor", editorFor("editor").saveOverride(editing, form))}
        />
      ) : (
        <McpCatalogServerSheet
          key={mcpEditorKey(editing)}
          {...sheet}
          target={editing}
          replaceable={replaceableAgentServer(editing, config)}
          onSave={async (form, replaced) => {
            const saved = await settle("editor", editorFor("editor").save(editing, form));
            if (saved && replaced !== null)
              void updateSettings({
                environmentId,
                input: { patch: { setAgentMcpServerOff: { name: replaced, off: true } } },
              });
            return saved;
          }}
          test={
            canTest
              ? {
                  busy: testRunner.busy,
                  problem: testRunner.failureFor("test"),
                  run: async (form) => {
                    const result = await editorFor("test", testRunner).test(editing, form);
                    if (result.ok) return result.value;
                    if (result.error !== null) testRunner.fail("test", result.error);
                    return null;
                  },
                }
              : null
          }
        />
      )}
    </View>
  );
}

const usesOAuth = ({ transport }: McpCatalogRow) =>
  transport.type !== "stdio" && transport.authorization.type === "oauth";

/** Whose sign-in a row shows: a project's, or one thread session's. Null where there is none. */
function oauthTargetFor(
  { projectId, thread }: MobileResourceTarget,
  row: McpCatalogRow,
  session: McpCatalogSnapshot | null,
): McpCatalogOAuthTarget | null {
  if (projectId === null || !usesOAuth(row)) return null;
  return {
    projectId,
    logicalServerId: row.definition.logicalServerId,
    transportDefinitionId: row.transportDefinitionId,
    ...(session === null || thread === undefined
      ? {}
      : { threadId: thread.threadId, mcpCatalogSessionId: session.catalogSessionId }),
  };
}

type RowAction = "edit" | "override" | "toggle" | "remove-override" | "remove";

function ServerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly row: McpCatalogRow;
  readonly icon: string | undefined;
  readonly oauthTarget: McpCatalogOAuthTarget | null;
  readonly harnessLabel: (id: McpCatalogRow["harnessInstanceIds"][number]) => string;
  readonly lock: ReturnType<typeof mcpCatalogRowLock>;
  readonly writable: boolean;
  readonly saving: boolean;
  readonly problem: string | undefined;
  readonly sessionScope: boolean;
  readonly onAction: (action: RowAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, row, oauthTarget, sessionScope } = props;
  const { transport } = row;
  const canOAuth = useAtomValue(mcpCatalogEnvironment.oauthBegin.permissionAtom(environmentId));
  const oauth = useEnvironmentQuery(
    oauthTarget === null
      ? null
      : mcpCatalogEnvironment.oauthStatus({ environmentId, input: oauthTarget }),
  );
  const status = oauth.data?.status ?? null;
  const signOut = useMcpCommand();
  const [signingIn, setSigningIn] = useState(false);
  const notes = [
    row.override !== null
      ? sessionScope
        ? gt`Changed for this thread`
        : gt`Changed for this project`
      : !row.inherited
        ? null
        : sessionScope
          ? gt`From the project`
          : gt`From the environment`,
    row.enabled && props.lock?.used !== false
      ? null
      : gt({ context: "a server that is turned off" })`Off`,
    props.saving ? gt`Saving…` : null,
  ].filter((note) => note !== null);
  const description = [
    transport.type === "stdio" ? transport.command : transport.url,
    notes.length === 0 ? null : notes.join(" · "),
    props.lock === null ? null : m(props.lock.text),
    row.allHarnesses
      ? null
      : row.harnessInstanceIds.length === 0
        ? gt`Not assigned to a harness, so no agent gets it.`
        : gt`For ${{ harnesses: row.harnessInstanceIds.map(props.harnessLabel).join(", ") }}`,
    !usesOAuth(row)
      ? null
      : oauthTarget === null
        ? gt`Signs in with OAuth, in each project.`
        : status !== null
          ? m(MCP_CATALOG_SIGN_IN_LABELS[status])
          : (oauth.error ?? gt`Checking sign-in…`),
  ].filter((line) => line !== null);
  const canSignIn = canOAuth && status !== null && status !== "not-required";
  const actions = [
    ...(canSignIn
      ? [
          {
            id: "sign-in" as const,
            title: status === "connected" || status === "error" ? gt`Sign in again` : gt`Sign in`,
          },
        ]
      : []),
    ...(canSignIn && (status === "connected" || status === "authorization-pending")
      ? [{ id: "sign-out" as const, title: gt`Sign out` }]
      : []),
    ...(props.writable && props.lock === null
      ? [
          ...(row.inherited
            ? [
                {
                  id: "override" as const,
                  title: sessionScope ? gt`Change for this thread` : gt`Change for this project`,
                },
                ...(row.override === null
                  ? []
                  : [{ id: "remove-override" as const, title: gt`Undo changes here` }]),
              ]
            : [{ id: "edit" as const, title: gt`Edit` }]),
          { id: "toggle" as const, title: row.enabled ? gt`Turn off` : gt`Turn on` },
          ...(row.inherited
            ? []
            : [{ id: "remove" as const, title: gt`Remove`, destructive: true }]),
        ]
      : []),
  ];
  return (
    <>
      <ListRowLayout
        leading={<McpServerIcon icon={props.icon} command={transport.type === "stdio"} />}
        label={row.name}
        description={description.join("\n")}
        problem={props.problem ?? signOut.failureFor("oauth")}
        accessory={
          <RowMenu
            label={row.name}
            actions={actions}
            onSelect={(action) => {
              if (action === "sign-in") setSigningIn(true);
              else if (action !== "sign-out") props.onAction(action);
              else if (oauthTarget !== null)
                void signOut.run("oauth", mcpCatalogEnvironment.oauthDisconnect, {
                  environmentId,
                  input: oauthTarget,
                });
            }}
          />
        }
      />
      {signingIn && oauthTarget !== null ? (
        <McpCatalogSignInSheet
          environmentId={environmentId}
          server={row.name}
          target={oauthTarget}
          state={mcpCatalogSignInState(oauth)}
          asked={false}
          onClose={() => setSigningIn(false)}
        />
      ) : null}
    </>
  );
}
