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
import { useGT, useMessages } from "gt-react-native";

import { McpServerIcon } from "../../components/McpServerIcon";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { useEnvironmentQuery } from "../../state/query";
import { mcpCatalogEnvironment } from "../../state/resources";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { RowMenu } from "./components/ResourceParts";

/** Servers of settings.json that couldn't move to Resources, each with what is in the way. */
export function McpServersNotMoved(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const reasons = useEnvironmentQuery(
    mcpCatalogEnvironment.notMoved({ environmentId, input: null }),
  ).data?.reasons;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const rows = mcpServersNotMoved(settings, reasons, props.projectId);
  if (rows.length === 0) return null;
  const save = (patch: ServerSettingsPatch) =>
    void updateSettings({ environmentId, input: { patch } });
  const changeAddress = (row: McpServerNotMoved) =>
    void Dialog.prompt({
      title: gt`New address for ${{ server: row.name }}`,
      initialValue: row.address.replace(/^http:/, "https:"),
      confirmText: gt`Save`,
      onConfirm: (text) => {
        const patch = mcpServerAddressPatch(row, text);
        if (patch === null) Dialog.alert(gt`Enter an https:// address.`);
        else save(patch);
      },
    });
  const remove = (row: McpServerNotMoved) =>
    void Dialog.confirm({
      title: gt`Remove ${{ server: row.name }}?`,
      message: gt`Its stored secrets are deleted too.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => save(removeNotMovedMcpServerPatch(row)),
    });
  return (
    <ListSection
      title={gt`Couldn't be moved here`}
      footer={gt`These MCP servers are still in settings.json, so agents don't get them. X Code moves each one once you fix it.`}
    >
      {rows.map((row) => (
        <ListRowLayout
          key={row.key}
          leading={
            <McpServerIcon icon={undefined} command={row.config.transport.type === "stdio"} />
          }
          label={row.name}
          description={[
            row.address,
            ...(row.projectId === undefined ? [] : [gt`Only in one project.`]),
            m(row.reason),
          ].join("\n")}
          accessory={
            <RowMenu
              label={row.name}
              actions={
                canWrite
                  ? [
                      ...(row.needsAddress
                        ? [{ id: "address" as const, title: gt`Change address` }]
                        : []),
                      { id: "remove" as const, title: gt`Remove`, destructive: true },
                    ]
                  : []
              }
              onSelect={(action) => (action === "address" ? changeAddress(row) : remove(row))}
            />
          }
        />
      ))}
    </ListSection>
  );
}
