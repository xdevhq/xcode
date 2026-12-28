import {
  agentServerLeftOut,
  canImportAgentServer,
  isAgentServerInResources,
} from "@xcode/client-runtime/mcp-catalog-forms";
import {
  formatAgentSourcesCompact,
  isAgentMcpServerInXcode,
} from "@xcode/client-runtime/tools-settings";
import type { AgentMcpServer, EnvironmentId, ProjectMcpTransport } from "@xcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";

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
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
  );
  const configs =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.mcpServers ?? NO_SERVERS;
  const rows = (query.data?.servers ?? [])
    .map((server) => ({
      server,
      status: isAgentServerInResources(server, transports)
        ? gt`Added`
        : isAgentMcpServerInXcode(server, configs)
          ? gt`In Settings → Tools`
          : canImportAgentServer(server)
            ? null
            : gt`Needs an https:// address`,
    }))
    .sort(
      (left, right) =>
        Number(left.status !== null) - Number(right.status !== null) ||
        left.server.name.localeCompare(right.server.name),
    );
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
            {rows.map(({ server, status }) => {
              const { transport, legacySse } = server;
              const address =
                transport?.type === "stdio"
                  ? [transport.command, ...transport.args].join(" ")
                  : (legacySse?.url ?? transport?.url ?? "");
              return (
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
                    <p className="truncate text-xs text-muted-foreground">
                      {formatAgentSourcesCompact(server.sources)}
                    </p>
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
                    <span className="shrink-0 text-xs text-muted-foreground">{status}</span>
                  )}
                </li>
              );
            })}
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
  const gt = useGT();
  const leftOut = agentServerLeftOut(server).join(", ");
  const toEnter = server.valuesToEnter.join(", ");
  const source = formatAgentSourcesCompact(server.sources);
  return (
    <ResourceHint>
      {[
        gt`From ${{ source }}.`,
        ...(toEnter === ""
          ? []
          : [
              gt`Enter again: ${{ names: toEnter }}. X Code doesn't read secrets from an agent's config.`,
            ]),
        ...(leftOut === "" ? [] : [gt`Not imported: ${{ settings: leftOut }}.`]),
      ].join(" ")}
    </ResourceHint>
  );
}
