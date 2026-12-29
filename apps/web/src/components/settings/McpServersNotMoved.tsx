import { useAtomValue } from "@effect/atom-react";
import {
  mcpServerAddressPatch,
  mcpServersNotMoved,
  removeNotMovedMcpServerPatch,
  type McpServerNotMoved,
} from "@xcode/client-runtime/tools-settings";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProjectId,
  type ServerSettingsPatch,
} from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { mcpCatalogEnvironment } from "../../state/resources";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ResourceFailure, ResourceRow } from "./ResourceSettingsParts";
import { SettingsSection } from "./settingsLayout";

/** Servers of settings.json that couldn't move to Resources, each with what is in the way. */
export function McpServersNotMoved({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const reasons = useEnvironmentQuery(
    mcpCatalogEnvironment.notMoved({ environmentId, input: null }),
  ).data?.reasons;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const rows = mcpServersNotMoved(settings, reasons, projectId);
  if (rows.length === 0) return null;
  return (
    <SettingsSection
      id="mcp-servers-not-moved"
      title={gt`Couldn't be moved here`}
      description={
        <T>
          These MCP servers are still in settings.json, so agents don't get them. X Code moves each
          one once you fix it.
        </T>
      }
    >
      {rows.map((row) => (
        <NotMovedRow
          key={row.key}
          row={row}
          canWrite={canWrite}
          onSave={(patch) => void updateSettings({ environmentId, input: { patch } })}
        />
      ))}
    </SettingsSection>
  );
}

function NotMovedRow({
  row,
  canWrite,
  onSave,
}: {
  readonly row: McpServerNotMoved;
  readonly canWrite: boolean;
  readonly onSave: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [address, setAddress] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const save = () => {
    const patch = mcpServerAddressPatch(row, address ?? "");
    if (patch === null) {
      setProblem(gt`Enter an https:// address.`);
      return;
    }
    setAddress(null);
    onSave(patch);
  };
  return (
    <ResourceRow
      title={<span className="font-medium">{row.name}</span>}
      meta={
        <>
          <span className="block truncate">{row.address}</span>
          {row.projectId === undefined ? null : (
            <span className="block">
              <T>Only in one project.</T>
            </span>
          )}
          <span className="block">{m(row.reason)}</span>
          {address === null ? null : (
            <form
              className="mt-1.5 flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                save();
              }}
            >
              <Input
                size="sm"
                aria-label={gt`New address for ${{ server: row.name }}`}
                placeholder="https://"
                value={address}
                onChange={(event) => {
                  setAddress(event.target.value);
                  setProblem(null);
                }}
              />
              <Button size="sm" type="submit">
                <T>Save</T>
              </Button>
            </form>
          )}
          <ResourceFailure message={problem} />
        </>
      }
      actions={
        canWrite ? (
          <div className="flex items-center gap-1.5">
            {row.needsAddress && address === null ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => setAddress(row.address.replace(/^http:/, "https:"))}
              >
                <T>Change address</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Remove ${{ server: row.name }}`}
              onClick={() => onSave(removeNotMovedMcpServerPatch(row))}
            >
              <T>Remove</T>
            </Button>
          </div>
        ) : null
      }
    />
  );
}
