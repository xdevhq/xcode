import { useAtomValue } from "@effect/atom-react";
import {
  agentOwnMcpServers,
  switchAgentMcpServer,
  type AgentOwnMcpServer,
} from "@xcode/client-runtime/agent-mcp-servers";
import { scopeThreadRef } from "@xcode/client-runtime/environment";
import {
  mcpFailureKey,
  mcpFailuresInScope,
  projectCheckouts,
  type McpServerFailure,
} from "@xcode/client-runtime/tools-settings";
import {
  AuthHarnessesManageScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
} from "@xcode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { useManagedPolicy } from "../../state/managedPolicy";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { mcpCatalogEnvironment } from "../../state/resources";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { McpSessionSignIn } from "../chat/McpSignInAction";
import { ManagedControl } from "../ManagedPolicy";
import { McpServerIcon } from "../McpServerIcon";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { matchesResourceQuery } from "./resourceInventory";
import { ResourceEmpty, ResourceFailure, ResourceRow } from "./ResourceSettingsParts";
import { SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

/** The MCP servers agents load from their own configs: what failed, and which ones to leave out. */
export function AgentMcpServers({
  environmentId,
  query: filter,
}: {
  readonly environmentId: EnvironmentId;
  readonly query: string;
}) {
  const gt = useGT();
  const canManage = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const query = useEnvironmentQuery(
    canManage ? serverEnvironment.agentMcpServers({ environmentId, input: {} }) : null,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const failures = mcpFailuresInScope(
    useAtomValue(mcpFailuresByEnvironmentAtom),
    environmentId,
    null,
  );
  const policy = useManagedPolicy(environmentId);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  // A link here scrolls once, when this appears, so the list above must have its rows by then.
  const above = useEnvironmentQuery(
    mcpCatalogEnvironment.read({
      environmentId,
      input: { scope: "global", scopeId: environmentId },
    }),
  );
  if (above.data === null && above.error === null) return null;
  if (!canManage || settings === null) return null;
  const servers = agentOwnMcpServers(query.data?.servers ?? [], settings, failures);
  const shown = servers.filter(({ name }) => matchesResourceQuery(filter, name));
  if (filter.trim() !== "" && shown.length === 0) return null;
  const lockedReason =
    policy && isManagedSettingPath(policy, "disabledAgentMcpServers")
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : undefined;
  return (
    <SettingsSection
      id="agent-mcp-servers"
      title={gt`Your agents' own servers`}
      description={
        <T>
          From your agents' own configs, which stay as they are. In X Code you can turn off the ones
          Claude and Codex load.
        </T>
      }
    >
      {query.error !== null ? (
        <ResourceRow
          title={<T>Couldn't read your agents' configs</T>}
          meta={<ResourceFailure message={query.error} />}
          actions={
            <Button size="xs" variant="outline" onClick={() => query.refresh()}>
              <T>Try again</T>
            </Button>
          }
        />
      ) : servers.length === 0 ? (
        <ResourceEmpty>
          {query.data === null ? (
            <T>Reading your agents' configs…</T>
          ) : (
            <T>Your agents have no MCP servers of their own.</T>
          )}
        </ResourceEmpty>
      ) : null}
      {shown.map((server) => (
        <AgentServerRow
          key={server.name}
          environmentId={environmentId}
          server={server}
          disabled={!canWrite}
          lockedReason={lockedReason}
          onSwitch={(on) =>
            void switchAgentMcpServer(
              {
                environmentId,
                settings,
                oneAtATime: config?.environment.capabilities.agentMcpServerUpdates === true,
              },
              server.name,
              on,
              (patch) => updateSettings({ environmentId, input: { patch } }),
            )
          }
        />
      ))}
    </SettingsSection>
  );
}

function AgentServerRow({
  environmentId,
  server,
  disabled,
  lockedReason,
  onSwitch,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: AgentOwnMcpServer;
  readonly disabled: boolean;
  readonly lockedReason: string | undefined;
  readonly onSwitch: (on: boolean) => void;
}) {
  const gt = useGT();
  const { name } = server;
  const control = server.canSwitch ? (
    <Switch
      size="sm"
      checked={server.on}
      disabled={disabled || lockedReason !== undefined}
      aria-label={gt`Load ${{ server: name }} in X Code`}
      onCheckedChange={onSwitch}
    />
  ) : null;
  return (
    <ResourceRow
      title={
        <>
          <McpServerIcon icon={server.icon} command={server.command} />
          <span className="font-medium">{name}</span>
        </>
      }
      meta={
        <>
          {server.addresses.map((address) => (
            <span key={address} className="block truncate font-mono">
              {address}
            </span>
          ))}
          {server.from === "" ? null : (
            <SharedTooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="block w-fit max-w-full cursor-default truncate rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={server.fromDetail}
              className="whitespace-pre-line"
            >
              {server.from}
            </SharedTooltipTrigger>
          )}
          {server.failures.map((failure) => (
            <AgentServerFailure
              key={mcpFailureKey(failure)}
              environmentId={environmentId}
              failure={failure}
            />
          ))}
        </>
      }
      actions={
        control !== null && lockedReason !== undefined ? (
          <ManagedControl reason={lockedReason}>{control}</ManagedControl>
        ) : (
          control
        )
      }
    />
  );
}

function AgentServerFailure({
  environmentId,
  failure: { name, harness, signIn, projectId },
}: {
  readonly environmentId: EnvironmentId;
  readonly failure: McpServerFailure;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { groups } = useSettingsScope();
  const checkout =
    projectId === null
      ? undefined
      : projectCheckouts(
          environmentId,
          groups.map((group) => ({ label: group.displayName, projects: group.memberProjects })),
        ).get(projectId)?.label;
  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-2">
      <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
      <span className="text-foreground">
        {signIn ? gt`${{ harness }} needs a sign-in` : gt`Failed to start in ${{ harness }}`}
      </span>
      {checkout === undefined ? null : <span className="break-all">{checkout}</span>}
      <McpSessionSignIn environmentId={environmentId} server={name} target={signIn} />
      {signIn === undefined ? null : (
        <InlineButton
          onClick={() => {
            const ref = scopeThreadRef(environmentId, signIn.threadId);
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                resolveThreadOpenRoute(ref, readThreadShell(ref), false),
              ),
            });
          }}
        >
          <T>Open thread</T>
        </InlineButton>
      )}
    </span>
  );
}
