import {
  agentServerImportNote,
  agentServersToImport,
} from "@xcode/client-runtime/mcp-catalog-editor";
import type { AgentMcpServer, EnvironmentId, ProjectMcpTransport } from "@xcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { McpServerIcon } from "../McpServerIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { ResourceFailure, ResourceHint } from "./ResourceSettingsParts";

const NO_SERVERS = {};

/** Servers from agents' own configs, to add to Resources one at a time. */
export function McpImportDialog({
  environmentId,
  transports,
  onPick,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  /** What Resources already has where the picked one would go. */
  readonly transports: ReadonlyArray<ProjectMcpTransport>;
  readonly onPick: (server: AgentMcpServer) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
  );
  const configs =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.mcpServers ?? NO_SERVERS;
  const rows = agentServersToImport(query.data?.servers ?? [], transports, configs);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import MCP servers</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Servers from your agents' own configs on this environment. Importing one copies it and
              leaves the agent's config as it is.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {query.data === null && query.error === null ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner className="size-3.5" />
              <T>Reading your agents' configs…</T>
            </p>
          ) : null}
          <ResourceFailure message={query.error} />
          {query.data !== null && rows.length === 0 ? (
            <ResourceHint>
              <T>Your agents have no MCP servers of their own.</T>
            </ResourceHint>
          ) : null}
          <ul className="divide-y divide-border/50">
            {rows.map(({ server, status, address, from }) => (
              <li
                key={JSON.stringify([server.name, server.sources, address])}
                className="flex items-center gap-3 py-2.5"
              >
                <McpServerIcon icon={server.icon} className="size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{server.name}</p>
                  <p className="line-clamp-2 font-mono text-xs break-all text-muted-foreground">
                    {address}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">{from}</p>
                </div>
                {status === null ? (
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={gt`Import ${{ server: server.name }}`}
                    onClick={() => onPick(server)}
                  >
                    <T>Import…</T>
                  </Button>
                ) : (
                  <span className="shrink-0 text-xs text-muted-foreground">{m(status)}</span>
                )}
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Where an imported server came from, and what stays behind. */
export function McpImportNote({ server }: { readonly server: AgentMcpServer }) {
  const m = useMessages();
  return <ResourceHint>{agentServerImportNote(server, m)}</ResourceHint>;
}
