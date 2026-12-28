import { useAtomValue } from "@effect/atom-react";
import { agentServersToImport } from "@xcode/client-runtime/mcp-catalog-editor";
import type { AgentMcpServer, EnvironmentId, ProjectMcpTransport } from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { McpServerIcon } from "../../components/McpServerIcon";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { WorkBlock, WorkText } from "../work/WorkParts";
import { QueryFailure } from "./components/ResourceParts";

const NO_SERVERS = {};

/** Servers from agents' own configs, to add to Resources one at a time. */
export function McpCatalogImportSheet(props: {
  readonly environmentId: EnvironmentId;
  /** What Resources already has where the picked one would go. */
  readonly transports: ReadonlyArray<ProjectMcpTransport>;
  readonly onClose: (picked: AgentMcpServer | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props;
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
  );
  const configs =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.mcpServers ?? NO_SERVERS;
  // Its editor is another sheet, which iOS drops until this one is gone.
  const [picked, setPicked] = useState<AgentMcpServer | null>(null);
  const rows = agentServersToImport(query.data?.servers ?? [], props.transports, configs);
  return (
    <Sheet
      title={gt`Import MCP servers`}
      fullHeight
      open={picked === null}
      onClose={() => props.onClose(picked)}
    >
      <SheetFormScrollView>
        {query.error === null ? null : (
          <QueryFailure message={query.error} onRetry={query.refresh} />
        )}
        <ListSection
          separated
          footer={gt`Servers from your agents' own configs on this environment. Importing one copies it and leaves the agent's config as it is.`}
        >
          {rows.length === 0 && query.error === null ? (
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
          {rows.map(({ server, address, from, status }) => {
            const row = {
              leading: (
                <McpServerIcon icon={server.icon} command={server.transport?.type === "stdio"} />
              ),
              label: server.name,
              description: `${address}\n${from}`,
            };
            const key = JSON.stringify([server.name, server.sources, address]);
            return status === null ? (
              <ListRow key={key} {...row} onPress={() => setPicked(server)} />
            ) : (
              <ListRowLayout key={key} {...row} detail={m(status)} disabled />
            );
          })}
        </ListSection>
      </SheetFormScrollView>
    </Sheet>
  );
}
