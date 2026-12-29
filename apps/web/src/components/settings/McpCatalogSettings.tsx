import { useAtomValue } from "@effect/atom-react";
import { resolveHarnessInstanceDisplayName } from "@xcode/client-runtime/state/harness-instance-display";
import {
  AuthHarnessesManageScope,
  type McpServerId,
  type AgentMcpServer,
  type McpCatalogDefinition,
  type McpCatalogReadResult,
  type McpCatalogSnapshot,
  type McpCatalogTestConnectionResult,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@xcode/contracts";
import { useMessages } from "gt-react";
import { MoreHorizontalIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { mcpCatalogEnvironment } from "../../state/resources";
import { serverEnvironment } from "../../state/server";
import { useMcpServerIcons } from "../chat/McpServerIconsContext";
import { McpServerIcon } from "../McpServerIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  ResourceEmpty,
  ResourceFailure,
  ResourceHint,
  ResourceQueryNotice,
  ResourceRow,
} from "./ResourceSettingsParts";
import {
  createMcpCatalogEditor,
  mcpEditorConflict,
  mcpEditorKey,
  mcpOverrideFormFor,
  mcpServerFormFor,
  reloadMcpEditor,
  replaceableAgentServer,
  type McpEditorResult,
  type McpEditorTarget,
  type McpOverrideForm,
  type McpOverrideTarget,
  type McpServerTarget,
  type McpWriteBaseline,
} from "@xcode/client-runtime/mcp-catalog-editor";
import { MCP_CATALOG_SIGN_IN_LABELS } from "@xcode/client-runtime/mcp-catalog-sign-in";
import {
  changesInheritedMcpServers,
  mcpApplicationSummary,
  mcpCatalogDestinationView,
  mcpCatalogLock,
  mcpCatalogRowLock,
  mcpCredentialText,
  newRegisteredClient,
  withMcpCredentialSource,
  withMcpCredentialText,
  type McpCatalogRow,
  type McpCredentialField,
  type McpNamedCredential,
  type McpOverrideFields,
  type McpServerForm,
} from "@xcode/client-runtime/mcp-catalog-forms";
import { STARTUP_HINT, STARTUP_LABEL } from "@xcode/client-runtime/mcp-server-form";
import { McpImportDialog, McpImportNote } from "./McpImportDialog";
import { matchesResourceQuery, type ResourceSettingsTarget } from "./resourceInventory";
import { SettingsSection } from "./settingsLayout";
import { SecretSourceSelect } from "./SecretSourceInput";
import {
  configuredSecretSources,
  supportsSecretReferences,
} from "@xcode/client-runtime/secret-request";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useResourceCommand, type ResourceCommandRunner } from "./useResourceCommand";

type HarnessOption = { id: HarnessInstanceId; label: string; enabled: boolean };

const MCP_TEST_KEY = "editor-test";

function useHarnessOptions(target: ResourceSettingsTarget): ReadonlyArray<HarnessOption> {
  const config = useAtomValue(serverEnvironment.configValueAtom(target.environmentId));
  return (config?.harnesses ?? []).map((harness) => ({
    id: harness.instanceId,
    label: resolveHarnessInstanceDisplayName(harness),
    enabled: harness.enabled,
  }));
}

/**
 * The MCP servers one destination has: the environment's, a project's with its
 * overrides, or a thread session's on top of the baseline it started from.
 * A thread without a session shows its project's servers and nothing to edit.
 */
export function useMcpCatalogView(target: ResourceSettingsTarget) {
  const environmentId = target.environmentId;
  const globalRead = useEnvironmentQuery(
    mcpCatalogEnvironment.read({
      environmentId,
      input: { scope: "global", scopeId: environmentId },
    }),
  );
  const projectRead = useEnvironmentQuery(
    target.projectId === null
      ? null
      : mcpCatalogEnvironment.read({
          environmentId,
          input: { scope: "project", scopeId: target.projectId },
        }),
  );
  // A live view of the thread's session that never starts a provider; null means it has none yet.
  const threadSession = useEnvironmentQuery(
    target.threadId === null
      ? null
      : mcpCatalogEnvironment.sessionForThread({
          environmentId,
          input: { threadId: target.threadId },
        }),
  );
  const snapshot = threadSession.data?.snapshot ?? null;
  const sessionRead = useEnvironmentQuery(
    snapshot === null
      ? null
      : mcpCatalogEnvironment.read({
          environmentId,
          input: { scope: "session", scopeId: snapshot.catalogSessionId },
        }),
  );
  const destination = mcpCatalogDestinationView({
    environmentId,
    projectId: target.projectId,
    threadId: target.threadId,
    global: globalRead.data,
    project: projectRead.data,
    snapshot,
    session: sessionRead.data,
  });
  const view =
    destination === null
      ? null
      : {
          ...destination,
          own:
            destination.scope === null
              ? null
              : destination.scope.scope === "global"
                ? globalRead
                : destination.scope.scope === "project"
                  ? projectRead
                  : sessionRead,
        };
  return { globalRead, projectRead, threadSession, snapshot, sessionRead, view };
}

/**
 * Global definitions are edited for the environment. A project view inherits
 * them and overrides any field for itself; a thread view does the same for
 * its live MCP session, once the thread has one. Delivered state is shown only
 * where the server reports it.
 */
export function McpCatalogSettings({
  target,
  query = "",
}: {
  target: ResourceSettingsTarget;
  query?: string;
}) {
  const environmentId = target.environmentId;
  const { globalRead, projectRead, threadSession, snapshot, sessionRead, view } =
    useMcpCatalogView(target);
  const canWrite = useAtomValue(mcpCatalogEnvironment.write.permissionAtom(environmentId));
  const canOAuth = useAtomValue(mcpCatalogEnvironment.oauthBegin.permissionAtom(environmentId));
  const canReset = useAtomValue(mcpCatalogEnvironment.sessionReset.permissionAtom(environmentId));
  const canTest = useAtomValue(mcpCatalogEnvironment.testConnection.permissionAtom(environmentId));
  const harnesses = useHarnessOptions(target);
  const harnessLabel = (id: HarnessInstanceId) =>
    harnesses.find((harness) => harness.id === id)?.label ?? id;
  const icons = useMcpServerIcons(environmentId);
  const runner = useResourceCommand();
  const [dialog, setDialog] = useState<McpEditorTarget | null>(null);
  const [importing, setImporting] = useState(false);
  const canReadAgents = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const m = useMessages();

  const baseline: McpWriteBaseline | null =
    view?.own?.data && view.scope ? { ...view.scope, revision: view.own.data.revision } : null;
  const policy = config?.managedPolicy;
  const listLock = mcpCatalogLock(policy);
  const writable = canWrite && baseline !== null && listLock === null;
  const rows = view?.rows ?? [];
  const visibleRows = rows.filter((row) => matchesResourceQuery(query, row.name));
  const sessionScope = baseline?.scope === "session";
  const inheritedFrom = sessionScope ? "From the project" : "From environment";

  const editorFor = (key: string) =>
    createMcpCatalogEditor({
      environmentId,
      commands: mcpCatalogEnvironment,
      run: (command, input) => runner.run(key, command, input),
      newId: randomUUID,
      resolve: m,
    });
  /** Shows why a write failed at `key` and reads back what is there now. */
  const settle = async (key: string, write: Promise<McpEditorResult>) => {
    const result = await write;
    if (!result.ok && result.error !== null) runner.reportFailure(key, result.error);
    view?.own?.refresh();
    return result.ok;
  };
  const saveServer = async (
    current: McpServerTarget,
    form: McpServerForm,
    /** The agent's own copy to stop loading beside this one. */
    replaced: string | null,
  ) => {
    if (!(await settle("editor", editorFor("editor").save(current, form)))) return;
    setDialog(null);
    if (replaced !== null)
      void updateSettings({
        environmentId,
        input: { patch: { setAgentMcpServerOff: { name: replaced, off: true } } },
      });
  };
  const saveOverride = async (current: McpOverrideTarget, form: McpOverrideForm) => {
    const key = current.row.definition.definitionId;
    if (await settle(key, editorFor(key).saveOverride(current, form))) setDialog(null);
  };
  const dialogConflict = dialog === null ? null : mcpEditorConflict(dialog, baseline, rows);
  const reloadDialog = () => {
    if (dialog !== null && baseline !== null) setDialog(reloadMcpEditor(dialog, baseline, rows));
  };

  const openCreate = (imported?: AgentMcpServer) => {
    if (baseline !== null) setDialog(editorFor("editor").newServer(baseline, imported));
  };
  const rowWrite = (
    row: McpCatalogRow,
    write: (
      editor: ReturnType<typeof createMcpCatalogEditor>,
      baseline: McpWriteBaseline,
    ) => Promise<McpEditorResult>,
  ) => {
    const key = row.definition.definitionId;
    if (baseline !== null) void settle(key, write(editorFor(key), baseline));
  };

  return (
    <SettingsSection
      id="mcp-servers"
      title="MCP servers"
      headerAction={
        target.threadId === null || sessionScope ? (
          <div className="flex items-center gap-1.5">
            {canReadAgents && !sessionScope ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={!writable}
                onClick={() => setImporting(true)}
              >
                Import…
              </Button>
            ) : null}
            <Button size="xs" variant="outline" disabled={!writable} onClick={() => openCreate()}>
              <PlusIcon className="size-3.5" />
              {sessionScope
                ? "Add for this thread"
                : target.projectId !== null
                  ? "Add project server"
                  : "Add server"}
            </Button>
          </div>
        ) : null
      }
    >
      {listLock === null ? null : (
        <div className="px-3 py-2 sm:px-4">
          <ResourceHint>{m(listLock)}</ResourceHint>
        </div>
      )}
      <ResourceQueryNotice query={globalRead} subject="environment MCP servers" />
      {target.projectId !== null && projectRead.data === null && projectRead.error !== null ? (
        <ResourceQueryNotice query={projectRead} subject="project MCP servers" />
      ) : null}
      {target.threadId !== null ? (
        <McpSessionStatus
          threadSession={threadSession}
          sessionRead={sessionRead}
          snapshot={snapshot}
          customized={sessionScope && changesInheritedMcpServers(rows)}
          runner={runner}
          canReset={canReset && target.threadId !== null}
          onReset={async () => {
            if (snapshot === null || sessionRead.data === null || target.threadId === null) return;
            const result = await runner.run("session-reset", mcpCatalogEnvironment.sessionReset, {
              environmentId,
              input: {
                threadId: target.threadId,
                mcpCatalogSessionId: snapshot.catalogSessionId,
                expectedRevision: sessionRead.data.revision,
              },
            });
            // The thread's session is a live stream and updates itself; only the read is a query.
            if (result.ok) sessionRead.refresh();
          }}
        />
      ) : null}
      {view !== null && visibleRows.length === 0 ? (
        <ResourceEmpty>
          {query.trim()
            ? "No MCP servers match this filter."
            : "No MCP servers. Servers added here reach only the providers you assign them to."}
        </ResourceEmpty>
      ) : null}
      {visibleRows.map((row) => (
        <McpServerRow
          key={row.definition.definitionId}
          row={row}
          icon={icons.get(row.name.toLowerCase())}
          inheritedLabel={inheritedFrom}
          overrideLabel={sessionScope ? "Thread override" : "Project override"}
          scopeLabel={sessionScope ? "this thread" : "this project"}
          target={target}
          oauthSession={
            sessionScope && snapshot !== null && target.threadId !== null
              ? { threadId: target.threadId, mcpCatalogSessionId: snapshot.catalogSessionId }
              : null
          }
          runner={runner}
          writable={writable}
          lock={mcpCatalogRowLock(row, policy)}
          canOAuth={canOAuth}
          harnessLabel={harnessLabel}
          onEdit={() =>
            baseline && setDialog({ kind: "edit", baseline, definition: row.definition })
          }
          onOverride={() => baseline && setDialog({ kind: "override", baseline, row })}
          onToggle={() => rowWrite(row, (editor, against) => editor.toggle(against, row))}
          onResetOverride={() =>
            rowWrite(row, (editor, against) => editor.removeOverride(against, row))
          }
          onRemove={() => rowWrite(row, (editor, against) => editor.remove(against, row))}
        />
      ))}
      {dialog !== null ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
        >
          <DialogPopup className="max-w-2xl">
            {dialog.kind === "override" ? (
              <McpOverrideEditor
                key={mcpEditorKey(dialog)}
                environmentId={environmentId}
                row={dialog.row}
                scopeLabel={dialog.baseline.scope === "session" ? "this thread" : "this project"}
                harnesses={harnesses}
                runner={runner}
                conflict={dialogConflict}
                onReload={reloadDialog}
                onSave={(form) => void saveOverride(dialog, form)}
                onClose={() => setDialog(null)}
              />
            ) : (
              <McpServerEditor
                key={mcpEditorKey(dialog)}
                environmentId={environmentId}
                initial={mcpServerFormFor(dialog, config)}
                imported={dialog.kind === "create" ? dialog.imported : undefined}
                replaceable={replaceableAgentServer(dialog, config)}
                isNew={dialog.kind === "create"}
                harnesses={harnesses}
                runner={runner}
                conflict={dialogConflict}
                onReload={reloadDialog}
                onSave={(form, replaced) => void saveServer(dialog, form, replaced)}
                onTest={
                  canTest
                    ? async (form, testRunner) => {
                        const result = await createMcpCatalogEditor({
                          environmentId,
                          commands: mcpCatalogEnvironment,
                          run: (command, input) => testRunner.run(MCP_TEST_KEY, command, input),
                          newId: randomUUID,
                          resolve: m,
                        }).test(dialog, form);
                        if (result.ok) return result.value;
                        if (result.error !== null)
                          testRunner.reportFailure(MCP_TEST_KEY, result.error);
                        return null;
                      }
                    : null
                }
                onClose={() => setDialog(null)}
              />
            )}
          </DialogPopup>
        </Dialog>
      ) : null}
      {importing ? (
        <McpImportDialog
          environmentId={environmentId}
          transports={rows.map((row) => row.transport)}
          onPick={(server) => {
            setImporting(false);
            openCreate(server);
          }}
          onClose={() => setImporting(false)}
        />
      ) : null}
    </SettingsSection>
  );
}

/**
 * What the thread's MCP session wants and what its provider confirmed. A
 * thread without a session has nothing applied yet, and reading this never
 * starts one.
 */
function McpSessionStatus({
  threadSession,
  sessionRead,
  snapshot,
  customized,
  runner,
  canReset,
  onReset,
}: {
  threadSession: Parameters<typeof ResourceQueryNotice>[0]["query"];
  sessionRead: Parameters<typeof ResourceQueryNotice>[0]["query"] & {
    data: McpCatalogReadResult | null;
  };
  snapshot: McpCatalogSnapshot | null;
  /** Whether the thread has servers or changes of its own. */
  customized: boolean;
  runner: ResourceCommandRunner;
  canReset: boolean;
  onReset: () => void;
}) {
  const m = useMessages();
  if (threadSession.data === null)
    return <ResourceQueryNotice query={threadSession} subject="this thread's MCP session" />;
  if (snapshot === null)
    return (
      <div className="px-3 py-2 sm:px-4">
        <ResourceHint>
          This thread has no MCP session yet, so nothing is applied to it. It starts from the
          project's servers below when its agent next runs; thread-only changes are available then.
        </ResourceHint>
      </div>
    );
  const summary = mcpApplicationSummary(snapshot, m);
  return (
    <div className="space-y-1.5 px-3 py-2 sm:px-4">
      <ResourceQueryNotice query={sessionRead} subject="this thread's MCP servers" />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge
          size="sm"
          variant={
            summary.tone === "success"
              ? "success"
              : summary.tone === "warning"
                ? "warning"
                : summary.tone === "error"
                  ? "error"
                  : "info"
          }
        >
          {summary.label}
        </Badge>
        {customized ? (
          <Button
            size="xs"
            variant="ghost"
            className="ms-auto"
            disabled={!canReset || runner.busy}
            onClick={onReset}
          >
            Use project servers again
          </Button>
        ) : null}
      </div>
      {summary.detail ? <ResourceHint>{summary.detail}</ResourceHint> : null}
      <ResourceFailure message={runner.failureFor("session-reset")} />
    </div>
  );
}

function McpServerRow({
  row,
  icon,
  inheritedLabel,
  overrideLabel,
  scopeLabel,
  target,
  oauthSession,
  runner,
  writable,
  lock,
  canOAuth,
  harnessLabel,
  onEdit,
  onOverride,
  onToggle,
  onResetOverride,
  onRemove,
}: {
  row: McpCatalogRow;
  icon: string | undefined;
  inheritedLabel: string;
  overrideLabel: string;
  scopeLabel: string;
  target: ResourceSettingsTarget;
  oauthSession: McpOAuthSession | null;
  runner: ResourceCommandRunner;
  writable: boolean;
  lock: ReturnType<typeof mcpCatalogRowLock>;
  canOAuth: boolean;
  harnessLabel: (id: HarnessInstanceId) => string;
  onEdit: () => void;
  onOverride: () => void;
  onToggle: () => void;
  onResetOverride: () => void;
  onRemove: () => void;
}) {
  const m = useMessages();
  const key = row.definition.definitionId;
  const transport = row.transport;
  const oauth = transport.type !== "stdio" && transport.authorization.type === "oauth";
  const location = transport.type === "stdio" ? transport.command : transport.url;
  return (
    <ResourceRow
      title={
        <>
          <McpServerIcon icon={icon} command={transport.type === "stdio"} />
          <span className="font-medium">{row.name}</span>
        </>
      }
      badges={
        <>
          <Badge size="sm" variant="secondary">
            {transport.type === "stdio"
              ? "Local command"
              : transport.type === "legacy-sse"
                ? "SSE"
                : "HTTP"}
          </Badge>
          {row.inherited ? (
            <Badge size="sm" variant="outline">
              {inheritedLabel}
            </Badge>
          ) : null}
          {row.override !== null ? (
            <Badge size="sm" variant="info">
              {overrideLabel}
              {row.override.transport !== undefined ? " · own connection" : ""}
            </Badge>
          ) : null}
          {!row.enabled || lock?.used === false ? (
            <Badge size="sm" variant="outline">
              Off
            </Badge>
          ) : null}
        </>
      }
      meta={
        <>
          <span className="block truncate">{location}</span>
          {lock === null ? null : <span className="block">{m(lock.text)}</span>}
          <span className="block">
            {row.allHarnesses
              ? "For all providers, including ones added later"
              : row.harnessInstanceIds.length === 0
                ? "Not assigned to any provider, so no session receives it."
                : `For ${row.harnessInstanceIds.map(harnessLabel).join(", ")}`}
          </span>
          {runner.pendingKey === key ? (
            <span className="inline-flex items-center gap-1.5">
              <Spinner className="size-3" /> Saving…
            </span>
          ) : null}
          <ResourceFailure message={runner.failureFor(key)} />
          {oauth ? (
            <McpOAuthControls
              target={target}
              logicalServerId={row.definition.logicalServerId}
              transportDefinitionId={row.transportDefinitionId}
              session={oauthSession}
              enabled={canOAuth}
            />
          ) : null}
        </>
      }
      actions={
        writable && lock === null ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Actions for ${row.name}`}
                  disabled={runner.busy}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              {row.inherited ? (
                <>
                  <MenuItem onClick={onOverride}>Override for {scopeLabel}…</MenuItem>
                  {row.override !== null ? (
                    <MenuItem onClick={onResetOverride}>Remove override</MenuItem>
                  ) : null}
                </>
              ) : (
                <MenuItem onClick={onEdit}>Edit…</MenuItem>
              )}
              <MenuItem onClick={onToggle}>
                {row.enabled
                  ? row.inherited
                    ? `Turn off for ${scopeLabel}`
                    : "Turn off"
                  : row.inherited
                    ? `Turn on for ${scopeLabel}`
                    : "Turn on"}
              </MenuItem>
              {row.inherited ? null : (
                <>
                  <MenuSeparator />
                  <MenuItem variant="destructive" onClick={onRemove}>
                    Remove
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        ) : null
      }
    />
  );
}

interface McpOAuthSession {
  readonly threadId: NonNullable<ResourceSettingsTarget["threadId"]>;
  readonly mcpCatalogSessionId: McpCatalogSnapshot["catalogSessionId"];
}

/**
 * OAuth grants belong to a project and the exact connection in use, or to one
 * thread's session. The status is what the server has stored, never a claim
 * about the live connection.
 */
function McpOAuthControls({
  target,
  logicalServerId,
  transportDefinitionId,
  session,
  enabled,
}: {
  target: ResourceSettingsTarget;
  logicalServerId: McpServerId;
  transportDefinitionId: McpCatalogDefinition["definitionId"];
  session: McpOAuthSession | null;
  enabled: boolean;
}) {
  const runner = useResourceCommand();
  const m = useMessages();
  const environmentId = target.environmentId;
  const oauthTarget =
    target.projectId === null
      ? null
      : {
          projectId: target.projectId,
          logicalServerId,
          transportDefinitionId,
          ...(session === null ? {} : session),
        };
  const status = useEnvironmentQuery(
    oauthTarget === null
      ? null
      : mcpCatalogEnvironment.oauthStatus({ environmentId, input: oauthTarget }),
  );
  if (oauthTarget === null)
    return (
      <span className="mt-1 block">
        Uses OAuth. Choose a project to sign in; sign-ins are kept per project.
      </span>
    );
  const current = status.data?.status ?? null;
  const begin = async () => {
    const result = await runner.run("oauth", mcpCatalogEnvironment.oauthBegin, {
      environmentId,
      input: oauthTarget,
    });
    if (result.ok) void readLocalApi()?.shell.openExternal(result.value.authorizationUrl);
  };
  const disconnect = () =>
    runner.run("oauth", mcpCatalogEnvironment.oauthDisconnect, {
      environmentId,
      input: oauthTarget,
    });
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <span>
        {current === null
          ? status.error !== null
            ? `Sign-in state unavailable: ${status.error}`
            : "Checking sign-in…"
          : m(MCP_CATALOG_SIGN_IN_LABELS[current])}
      </span>
      {current !== "not-required" ? (
        <Button
          size="xs"
          variant="outline"
          disabled={!enabled || runner.busy || current === null}
          onClick={() => void begin()}
        >
          {current === "connected" || current === "error" ? "Sign in again" : "Sign in"}
        </Button>
      ) : null}
      {current === "connected" || current === "authorization-pending" ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={!enabled || runner.busy}
          onClick={() => void disconnect()}
        >
          Sign out
        </Button>
      ) : null}
      <ResourceFailure message={runner.failureFor("oauth")} />
    </span>
  );
}

interface HarnessSelection {
  /**
   * Every provider, including ones added later. Turning it on also selects every current
   * provider in `ids`, so a client or server that predates `all` delivers to those instead of none.
   * The checklist restores the earlier subset if it is turned off in the same dialog.
   */
  readonly all: boolean;
  readonly ids: ReadonlyArray<HarnessInstanceId>;
}

function HarnessChecklist({
  harnesses,
  selection,
  onChange,
}: {
  harnesses: ReadonlyArray<{ id: HarnessInstanceId; label: string; enabled: boolean }>;
  selection: HarnessSelection;
  onChange: (next: HarnessSelection) => void;
}) {
  const { all, ids: selected } = selection;
  // Turning "All harnesses" on checks every row; this brings back the subset it replaced.
  const [subsetBeforeAll, setSubsetBeforeAll] = useState<ReadonlyArray<HarnessInstanceId> | null>(
    null,
  );
  const known = new Set(harnesses.map((harness) => harness.id));
  const unknown = selected.filter((id) => !known.has(id));
  const allSelected = all || harnesses.every((harness) => selected.includes(harness.id));
  return (
    <fieldset className="space-y-1.5 text-sm">
      <legend className="mb-1.5 flex w-full items-center justify-between gap-2">
        Providers
        {harnesses.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            onClick={() =>
              onChange(
                allSelected
                  ? { all: false, ids: [] }
                  : { all, ids: [...unknown, ...harnesses.map((harness) => harness.id)] },
              )
            }
          >
            {allSelected ? "Deselect all" : "Select all"}
          </Button>
        ) : null}
      </legend>
      <div className="divide-y divide-border/60 rounded-lg border border-input">
        <label className="flex cursor-pointer items-center gap-3 px-3 py-2">
          <Checkbox
            checked={all}
            onCheckedChange={(checked) => {
              if (checked === true) {
                setSubsetBeforeAll(selected);
                onChange({ all: true, ids: harnesses.map((harness) => harness.id) });
              } else {
                onChange({ all: false, ids: subsetBeforeAll ?? selected });
              }
            }}
          />
          <span className="min-w-0 flex-1 truncate text-xs">All harnesses</span>
          <span className="text-xs text-muted-foreground">Includes harnesses added later</span>
        </label>
        {[...harnesses, ...unknown.map((id) => ({ id, label: id, enabled: false }))].map(
          (harness) => (
            <label
              key={harness.id}
              className={`flex items-center gap-3 px-3 py-2 ${all ? "" : "cursor-pointer"}`}
            >
              <Checkbox
                checked={all || selected.includes(harness.id)}
                disabled={all}
                onCheckedChange={(checked) =>
                  onChange({
                    all,
                    ids:
                      checked === true
                        ? [...selected.filter((id) => id !== harness.id), harness.id]
                        : selected.filter((id) => id !== harness.id),
                  })
                }
              />
              <span className="min-w-0 flex-1 truncate text-xs">{harness.label}</span>
              {!harness.enabled ? (
                <span className="text-xs text-muted-foreground">
                  {known.has(harness.id) ? "Disabled" : "Not on this environment"}
                </span>
              ) : null}
            </label>
          ),
        )}
      </div>
      {!all && selected.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          With no provider selected, no session receives it.
        </p>
      ) : null}
    </fieldset>
  );
}

/** Says whether a field follows the definition, with the way back when it doesn't. */
function McpInheritedFieldHint({
  overridden,
  inherited,
  subject,
  onFollow,
}: {
  overridden: boolean;
  inherited: string;
  subject: string;
  onFollow: () => void;
}) {
  if (!overridden)
    return <ResourceHint>{subject} follows the definition until you change it.</ResourceHint>;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ResourceHint>{subject} is set here.</ResourceHint>
      <Button type="button" size="xs" variant="ghost" onClick={onFollow}>
        Follow definition ({inherited})
      </Button>
    </div>
  );
}

function McpEditorConflict({
  conflict,
  onReload,
}: {
  conflict: string | null;
  onReload: () => void;
}) {
  const m = useMessages();
  if (conflict === null) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ResourceFailure message={m(conflict)} />
      <Button size="xs" variant="outline" onClick={onReload}>
        Reload current version
      </Button>
    </div>
  );
}

/**
 * Overrides one inherited server for a project or a thread. Every field can
 * be overridden; leaving one as inherited keeps following the definition.
 */
function McpOverrideEditor({
  environmentId,
  row,
  scopeLabel,
  harnesses,
  runner,
  conflict,
  onReload,
  onSave,
  onClose,
}: {
  environmentId: EnvironmentId;
  row: McpCatalogRow;
  scopeLabel: string;
  harnesses: ReadonlyArray<HarnessOption>;
  runner: ResourceCommandRunner;
  conflict: string | null;
  onReload: () => void;
  onSave: (form: McpOverrideForm) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState(() => mcpOverrideFormFor(row));
  const update = (patch: Partial<McpOverrideFields>) =>
    setForm((current) => ({ ...current, fields: { ...current.fields, ...patch } }));
  const { fields } = form;
  const key = row.definition.definitionId;
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(form);
      }}
    >
      <DialogHeader>
        <DialogTitle>
          Override {row.definition.name} for {scopeLabel}
        </DialogTitle>
        <DialogDescription>
          The definition stays the same everywhere else. Remove the override to follow it again.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <McpEditorConflict conflict={conflict} onReload={onReload} />
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <label className="block space-y-1.5 text-sm">
            <span>Name in {scopeLabel}</span>
            <Input
              value={fields.name}
              placeholder={row.definition.name}
              onChange={(event) => update({ name: event.target.value })}
            />
          </label>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <Switch
              checked={fields.enabled ?? row.definition.enabled}
              onCheckedChange={(enabled) => update({ enabled })}
            />
            On
          </label>
        </div>
        <McpInheritedFieldHint
          overridden={fields.enabled !== null}
          inherited={row.definition.enabled ? "on" : "off"}
          subject="On or off"
          onFollow={() => update({ enabled: null })}
        />
        <HarnessChecklist
          harnesses={harnesses}
          selection={
            fields.harnessInstanceIds === null && fields.allHarnesses === null
              ? {
                  all: row.definition.allHarnesses === true,
                  ids: row.definition.harnessInstanceIds,
                }
              : { all: fields.allHarnesses === true, ids: fields.harnessInstanceIds ?? [] }
          }
          onChange={({ all, ids }) => update({ harnessInstanceIds: ids, allHarnesses: all })}
        />
        <McpInheritedFieldHint
          overridden={fields.harnessInstanceIds !== null || fields.allHarnesses !== null}
          inherited="the definition's harnesses"
          subject="Harnesses"
          onFollow={() => update({ harnessInstanceIds: null, allHarnesses: null })}
        />
        <label className="flex items-center justify-between gap-3 text-sm">
          <span>Use a different connection in {scopeLabel}</span>
          <Switch
            checked={form.replaceTransport}
            onCheckedChange={(replaceTransport) =>
              setForm((current) => ({ ...current, replaceTransport }))
            }
          />
        </label>
        {form.replaceTransport ? (
          <>
            <McpTransportFields
              environmentId={environmentId}
              form={form.server}
              onChange={(server) => setForm((current) => ({ ...current, server }))}
            />
            {row.override?.transport === undefined ? (
              <ResourceHint>
                Stored secrets don't carry over from the inherited connection. Enter each one again
                for this override.
              </ResourceHint>
            ) : null}
          </>
        ) : null}
        <ResourceFailure message={runner.failureFor(key)} />
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={runner.busy || conflict !== null}>
          {runner.busy ? <Spinner className="size-3.5" /> : null}
          Save override
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * A stored secret shows only that it exists. A new value is typed into a
 * masked field and leaves this client only through the protected secret
 * request when saving.
 */
interface CredentialSourceOptions {
  readonly variables: boolean;
  readonly providers: ReturnType<typeof configuredSecretSources>;
}

/** What a secret can be read from here, instead of being typed in. */
function useCredentialSourceOptions(environmentId: EnvironmentId): CredentialSourceOptions {
  const messages = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  // The server reads a secret provider only for sessions that manage harnesses.
  const canReference = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const variables = config?.environment.capabilities.mcpCredentialSources === true;
  return {
    variables,
    providers:
      variables && canReference && supportsSecretReferences(config)
        ? configuredSecretSources(config?.settings.secretProviders ?? {}, messages)
        : [],
  };
}

function CredentialEditor({
  value,
  label,
  options,
  onChange,
}: {
  value: McpCredentialField;
  label: string;
  options: CredentialSourceOptions;
  onChange: (next: McpCredentialField) => void;
}) {
  const { source, text } = mcpCredentialText(value);
  if (value.kind !== "new-secret" && source === null)
    return (
      <div className="flex items-center gap-2">
        <Badge size="sm" variant="secondary">
          Stored secret
        </Badge>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => onChange(withMcpCredentialSource(value, null))}
        >
          Replace
        </Button>
      </div>
    );
  const variables = source === "environment";
  const provider = variables ? null : source;
  const picked = options.providers.find((candidate) => candidate.id === provider);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {options.variables || source !== null ? (
        <SecretSourceSelect
          value={provider}
          sources={options.providers}
          label={label}
          variables={{
            selected: variables,
            onSelect: () => onChange(withMcpCredentialSource(value, "environment")),
          }}
          onValueChange={(next) => onChange(withMcpCredentialSource(value, next))}
        />
      ) : null}
      {source === null ? (
        <Input
          size="sm"
          type="password"
          aria-label={`${label} secret value`}
          placeholder="Secret value"
          autoComplete="new-password"
          spellCheck={false}
          value={text}
          onChange={(event) => onChange(withMcpCredentialText(value, event.target.value))}
        />
      ) : (
        <Input
          size="sm"
          font="mono"
          aria-label={variables ? `${label} variable` : `${label} reference`}
          placeholder={variables ? "${TOKEN}" : picked?.referencePlaceholder}
          autoComplete="off"
          spellCheck={false}
          value={text}
          onChange={(event) => onChange(withMcpCredentialText(value, event.target.value))}
        />
      )}
    </div>
  );
}

function CredentialList({
  title,
  namePlaceholder,
  items,
  options,
  onChange,
}: {
  title: string;
  namePlaceholder: string;
  items: ReadonlyArray<McpNamedCredential>;
  options: CredentialSourceOptions;
  onChange: (next: ReadonlyArray<McpNamedCredential>) => void;
}) {
  return (
    <fieldset className="space-y-1.5 text-sm">
      <legend className="mb-1.5">{title}</legend>
      {items.map((item, index) => (
        <div
          key={item.rowId}
          className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-center gap-2"
        >
          <Input
            size="sm"
            aria-label={`${title} name`}
            placeholder={namePlaceholder}
            value={item.name}
            onChange={(event) => {
              const name = event.target.value;
              onChange(
                items.map((entry, position) =>
                  position === index
                    ? { ...entry, name, credential: { ...entry.credential, name } }
                    : entry,
                ),
              );
            }}
          />
          <CredentialEditor
            value={item.credential}
            label={item.name || title}
            options={options}
            onChange={(credential) =>
              onChange(
                items.map((entry, position) =>
                  position === index ? { ...entry, credential } : entry,
                ),
              )
            }
          />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Remove ${item.name || title}`}
            onClick={() => onChange(items.filter((_, position) => position !== index))}
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        </div>
      ))}
      <Button
        size="xs"
        variant="ghost"
        onClick={() =>
          onChange([
            ...items,
            {
              rowId: randomUUID(),
              name: "",
              credential: { kind: "new-secret", name: "", value: "" },
            },
          ])
        }
      >
        <PlusIcon className="size-3.5" />
        Add
      </Button>
    </fieldset>
  );
}

/** The connection part of a server form, shared by definitions and overrides. */
function McpTransportFields({
  environmentId,
  form,
  canDetect = false,
  onChange,
}: {
  environmentId: EnvironmentId;
  form: McpServerForm;
  /** Whether the environment may find out how a new server signs in. */
  canDetect?: boolean;
  onChange: (next: McpServerForm) => void;
}) {
  const options = useCredentialSourceOptions(environmentId);
  const m = useMessages();
  const update = (patch: Partial<McpServerForm>) => onChange({ ...form, ...patch });
  const authorization = form.authorization;
  return (
    <>
      <label className="block space-y-1.5 text-sm">
        <span>Transport</span>
        <Select
          value={form.transport}
          onValueChange={(value) => {
            if (value === "streamable-http" || value === "legacy-sse" || value === "stdio")
              update({ transport: value });
          }}
        >
          <SelectTrigger size="sm" aria-label="Transport">
            <SelectValue>
              {(value: McpServerForm["transport"]) =>
                value === "stdio"
                  ? "Local command"
                  : value === "legacy-sse"
                    ? "HTTP with SSE (legacy)"
                    : "Streamable HTTP"
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="streamable-http">Streamable HTTP</SelectItem>
            <SelectItem value="legacy-sse">HTTP with SSE (legacy)</SelectItem>
            <SelectItem value="stdio">Local command</SelectItem>
          </SelectPopup>
        </Select>
      </label>
      {form.transport !== "stdio" ? (
        <>
          <label className="block space-y-1.5 text-sm">
            <span>URL</span>
            <Input
              value={form.url}
              placeholder="https://mcp.example.com/mcp"
              onChange={(event) => update({ url: event.target.value })}
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            <span>Sign-in</span>
            <Select
              value={authorization.type}
              onValueChange={(value) => {
                if (value === "none" || value === "detect" || value === "oauth-automatic")
                  update({ authorization: { type: value } });
                if (value === "oauth-pre-registered")
                  update({ authorization: newRegisteredClient });
              }}
            >
              <SelectTrigger size="sm" aria-label="Sign-in">
                <SelectValue>
                  {(value: McpServerForm["authorization"]["type"]) =>
                    value === "none"
                      ? "None or headers"
                      : value === "detect"
                        ? "Detect when saving"
                        : value === "oauth-automatic"
                          ? "OAuth"
                          : "OAuth with a registered client"
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {canDetect ? <SelectItem value="detect">Detect when saving</SelectItem> : null}
                <SelectItem value="none">None or headers</SelectItem>
                <SelectItem value="oauth-automatic">OAuth</SelectItem>
                <SelectItem value="oauth-pre-registered">OAuth with a registered client</SelectItem>
              </SelectPopup>
            </Select>
          </label>
          {authorization.type === "oauth-pre-registered" ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 text-sm">
                <span>Client ID</span>
                <Input
                  value={authorization.clientId}
                  onChange={(event) =>
                    update({ authorization: { ...authorization, clientId: event.target.value } })
                  }
                />
              </label>
              <div className="space-y-1.5 text-sm">
                <span className="block">Client secret (optional)</span>
                {authorization.clientSecret === null ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      update({
                        authorization: {
                          ...authorization,
                          clientSecret: { kind: "new-secret", name: "client-secret", value: "" },
                        },
                      })
                    }
                  >
                    <PlusIcon className="size-3.5" /> Add
                  </Button>
                ) : (
                  <CredentialEditor
                    value={authorization.clientSecret}
                    label="Client secret"
                    options={options}
                    onChange={(clientSecret) =>
                      update({ authorization: { ...authorization, clientSecret } })
                    }
                  />
                )}
              </div>
              <label className="block space-y-1.5 text-sm">
                <span>Issuer, if not the server's own</span>
                <Input
                  value={authorization.issuer}
                  inputMode="url"
                  placeholder="https://"
                  onChange={(event) =>
                    update({ authorization: { ...authorization, issuer: event.target.value } })
                  }
                />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span>Token endpoint, if not on the issuer's address</span>
                <Input
                  value={authorization.tokenEndpoint}
                  inputMode="url"
                  placeholder="https://"
                  onChange={(event) =>
                    update({
                      authorization: { ...authorization, tokenEndpoint: event.target.value },
                    })
                  }
                />
              </label>
            </div>
          ) : null}
          <CredentialList
            title="Secret headers"
            namePlaceholder="X-Api-Key"
            items={form.headers}
            options={options}
            onChange={(headers) => update({ headers })}
          />
        </>
      ) : (
        <>
          <label className="block space-y-1.5 text-sm">
            <span>Command</span>
            <Input
              value={form.command}
              placeholder="npx"
              onChange={(event) => update({ command: event.target.value })}
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            <span>Arguments, one per line</span>
            <Textarea
              size="sm"
              value={form.args}
              onChange={(event) => update({ args: event.target.value })}
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            <span>Working directory (optional)</span>
            <Input value={form.cwd} onChange={(event) => update({ cwd: event.target.value })} />
          </label>
          <label className="flex items-start justify-between gap-6 text-sm">
            <span className="grid gap-0.5">
              <span>{m(STARTUP_LABEL)}</span>
              <span className="text-xs text-muted-foreground">{m(STARTUP_HINT)}</span>
            </span>
            <Switch
              checked={form.startWithSession}
              onCheckedChange={(startWithSession) => update({ startWithSession })}
            />
          </label>
          <CredentialList
            title="Secret environment variables"
            namePlaceholder="API_TOKEN"
            items={form.env}
            options={options}
            onChange={(env) => update({ env })}
          />
        </>
      )}
      <ResourceHint>
        Secret values are sent privately when you test or save, and are never shown again. Stored
        secrets stay as they are unless replaced.
      </ResourceHint>
    </>
  );
}

function McpServerEditor({
  environmentId,
  initial,
  isNew,
  imported,
  replaceable,
  harnesses,
  runner,
  conflict,
  onReload,
  onSave,
  onTest,
  onClose,
}: {
  environmentId: EnvironmentId;
  initial: McpServerForm;
  isNew: boolean;
  imported: AgentMcpServer | undefined;
  /** The agent's own copy that this one can stand in for. */
  replaceable: string | null;
  harnesses: ReadonlyArray<HarnessOption>;
  runner: ResourceCommandRunner;
  conflict: string | null;
  onReload: () => void;
  onSave: (form: McpServerForm, replaced: string | null) => void;
  onTest:
    | ((
        form: McpServerForm,
        testRunner: ResourceCommandRunner,
      ) => Promise<McpCatalogTestConnectionResult | null>)
    | null;
  onClose: () => void;
}) {
  const [form, setForm] = useState(initial);
  const [replaceOwn, setReplaceOwn] = useState(true);
  // Owned by this editor so a test outliving it never blocks or reports into the section.
  const testRunner = useResourceCommand();
  const [test, setTest] = useState<{
    readonly form: McpServerForm;
    readonly result: McpCatalogTestConnectionResult | null;
  } | null>(null);
  const testing = testRunner.busy;
  // A result or failure describes the exact form it tested; any edit hides it.
  const testCurrent = test !== null && test.form === form;
  const update = (patch: Partial<McpServerForm>) =>
    setForm((current) => ({ ...current, ...patch }));
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(form, replaceOwn ? replaceable : null);
      }}
    >
      <DialogHeader>
        <DialogTitle>
          {imported ? `Import ${imported.name}` : isNew ? "Add MCP server" : `Edit ${initial.name}`}
        </DialogTitle>
        <DialogDescription>
          Saving updates what new and running sessions should receive. Each session reports when it
          actually applied the change.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <McpEditorConflict conflict={conflict} onReload={onReload} />
        {imported ? <McpImportNote server={imported} /> : null}
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <label className="block space-y-1.5 text-sm">
            <span>Name</span>
            <Input
              autoFocus
              value={form.name}
              onChange={(event) => update({ name: event.target.value })}
            />
          </label>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <Switch checked={form.enabled} onCheckedChange={(enabled) => update({ enabled })} />
            On
          </label>
        </div>
        <HarnessChecklist
          harnesses={harnesses}
          selection={{ all: form.allHarnesses, ids: form.harnessInstanceIds }}
          onChange={({ all, ids }) => update({ harnessInstanceIds: ids, allHarnesses: all })}
        />
        <McpTransportFields
          environmentId={environmentId}
          form={form}
          canDetect={initial.authorization.type === "detect"}
          onChange={setForm}
        />
        {replaceable !== null ? (
          <label className="flex items-start justify-between gap-6 text-sm">
            <span className="grid gap-0.5">
              <span>Use only this copy in X Code</span>
              <span className="text-xs text-muted-foreground">
                Agents here stop loading {replaceable} from their own configs, so its tools don't
                appear twice. Turn it back on under Your agents' own servers.
              </span>
            </span>
            <Switch checked={replaceOwn} onCheckedChange={setReplaceOwn} />
          </label>
        ) : null}
        {testCurrent && test.result !== null ? <McpTestResult result={test.result} /> : null}
        <ResourceFailure message={testCurrent ? testRunner.failureFor(MCP_TEST_KEY) : null} />
        <ResourceFailure message={runner.failureFor("editor")} />
      </DialogPanel>
      <DialogFooter>
        {onTest !== null ? (
          <Button
            type="button"
            variant="outline"
            disabled={testing}
            onClick={async () => {
              const tested = form;
              setTest({ form: tested, result: null });
              const result = await onTest(tested, testRunner);
              setTest((current) => (current?.form === tested ? { form: tested, result } : current));
            }}
          >
            {testing ? <Spinner className="size-3.5" /> : null}
            {testing ? "Testing…" : "Test"}
          </Button>
        ) : null}
        <Button type="button" variant="ghost" onClick={onClose} disabled={runner.busy}>
          Cancel
        </Button>
        <Button type="submit" disabled={runner.busy || conflict !== null}>
          {runner.busy ? <Spinner className="size-3.5" /> : null}
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}

function McpTestResult({ result }: { result: McpCatalogTestConnectionResult }) {
  const server = result.serverInfo;
  const total = result.tools.length + (result.omittedToolCount ?? 0);
  const plus = result.truncated ? "+" : "";
  const count = `${total}${plus} ${total === 1 && !plus ? "tool" : "tools"}`;
  return (
    <div role="status" className="space-y-1.5 rounded-md border p-2.5 text-sm">
      <p>
        Connected
        {server === undefined ? "" : ` to ${server.title ?? server.name} ${server.version}`}
        <span className="text-muted-foreground"> · {count}</span>
      </p>
      {result.tools.length > 0 ? (
        <ul className="max-h-48 space-y-1 overflow-y-auto text-xs">
          {result.tools.map((tool) => (
            <li key={tool.name} className="min-w-0">
              <span className="font-mono">{tool.name}</span>
              {tool.description ? (
                <span className="block truncate text-muted-foreground">{tool.description}</span>
              ) : null}
            </li>
          ))}
          {result.omittedToolCount === undefined && !result.truncated ? null : (
            <li className="text-muted-foreground">
              and{" "}
              {result.omittedToolCount === undefined ? "" : `${result.omittedToolCount}${plus} `}
              more
            </li>
          )}
        </ul>
      ) : null}
    </div>
  );
}

export type { McpCatalogReadResult };
