import { useAtomValue } from "@effect/atom-react";
import {
  agentOwnMcpServers,
  switchAgentMcpServer,
  type AgentOwnMcpServer,
} from "@xcode/client-runtime/agent-mcp-servers";
import { mcpFailuresInScope } from "@xcode/client-runtime/tools-settings";
import { AuthSettingsWriteScope, isManagedSettingPath, type EnvironmentId } from "@xcode/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";

import { McpServerIcon } from "../../components/McpServerIcon";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { useEnvironmentServerConfig } from "../../state/entities";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenWorkspaceDetail } from "../layout/useOpenWorkspaceDetail";
import { McpSignInSheet, type McpSignInTarget } from "../threads/McpSignInSheet";
import { WorkBlock, WorkText } from "../work/WorkParts";
import { QueryFailure, RowMenu } from "./components/ResourceParts";

/** The MCP servers agents load from their own configs: what failed, and which ones to leave out. */
export function AgentMcpServers({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
  );
  const config = useEnvironmentServerConfig(environmentId);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const failures = mcpFailuresInScope(
    useAtomValue(mcpFailuresByEnvironmentAtom),
    environmentId,
    null,
  );
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const openDetail = useOpenWorkspaceDetail();
  const [signingIn, setSigningIn] = useState<McpSignInTarget | null>(null);
  if (settings === null) return null;
  const servers = agentOwnMcpServers(query.data?.servers ?? [], settings, failures);
  const policy = config?.managedPolicy;
  const locked = policy !== undefined && isManagedSettingPath(policy, "disabledAgentMcpServers");
  const footer = [
    gt`From your agents' own configs, which stay as they are. In X Code you can turn off the ones Claude and Codex load.`,
    ...(locked ? [gt`Managed by ${{ organization: policy.organization }}.`] : []),
  ].join("\n");
  const act = (server: AgentOwnMcpServer, action: "sign-in" | "open-thread" | "switch") => {
    const signIn = server.failures.find((failure) => failure.signIn !== undefined)?.signIn;
    if (action === "switch")
      void switchAgentMcpServer(
        {
          environmentId,
          settings,
          oneAtATime: config?.environment.capabilities.agentMcpServerUpdates === true,
        },
        server.name,
        !server.on,
        (patch) => updateSettings({ environmentId, input: { patch } }),
      );
    else if (signIn === undefined) return;
    else if (action === "sign-in") setSigningIn({ ...signIn, server: server.name });
    else
      openDetail({
        name: "Thread",
        params: { environmentId: String(environmentId), threadId: String(signIn.threadId) },
      });
  };
  return (
    <>
      {query.error === null ? null : <QueryFailure message={query.error} onRetry={query.refresh} />}
      <ListSection title={gt`Your agents' own servers`} footer={footer}>
        {servers.length === 0 && query.error === null ? (
          <WorkBlock>
            <WorkText muted>
              {query.data === null ? (
                <T>Reading your agents' configs…</T>
              ) : (
                <T>Your agents have no MCP servers of their own.</T>
              )}
            </WorkText>
          </WorkBlock>
        ) : null}
        {servers.map((server) => (
          <ListRowLayout
            key={server.name}
            leading={<McpServerIcon icon={server.icon} command={server.command} />}
            label={server.name}
            description={[
              ...server.addresses,
              ...(server.from === "" ? [] : [server.from]),
              ...(server.on ? [] : [gt({ context: "a server that is turned off" })`Off`]),
              ...server.failures.map(({ harness, signIn }) =>
                signIn === undefined
                  ? gt`Failed to start in ${{ harness }}`
                  : gt`${{ harness }} needs a sign-in`,
              ),
            ].join("\n")}
            accessory={
              <RowMenu
                label={server.name}
                actions={[
                  ...(server.failures.some(({ signIn }) => signIn !== undefined)
                    ? [
                        { id: "sign-in" as const, title: gt`Sign in` },
                        { id: "open-thread" as const, title: gt`Open thread` },
                      ]
                    : []),
                  ...(server.canSwitch && canWrite && !locked
                    ? [
                        {
                          id: "switch" as const,
                          title: server.on ? gt`Turn off` : gt`Turn on`,
                        },
                      ]
                    : []),
                ]}
                onSelect={(action) => act(server, action)}
              />
            }
          />
        ))}
      </ListSection>
      {signingIn === null ? null : (
        <McpSignInSheet
          environmentId={environmentId}
          target={signingIn}
          onClose={() => setSigningIn(null)}
        />
      )}
    </>
  );
}
